/**
 * WP-5.1/5.2 grocery service (GL01): the DB side of `draft_grocery_list`.
 *
 * - The list is derived from an ACCEPTED plan only (PRD 5.5 "the approved
 *   week"): drafting groceries for an unapproved week would shop for meals
 *   nobody agreed to.
 * - Every draft is a new version (grocery_list is unique per plan+version);
 *   the previous version stays for audit and for carrying pantry ticks
 *   forward — the user's "we have this" answers survive a reroll of the week.
 * - The draft is an A-level write: one transaction with the agent_run +
 *   agent_action pair and a real undo payload (AG05), so undo deletes exactly
 *   the list it created and nothing older.
 * - Pantry ticks are USER edits (PRD: the agent asks about leftovers, it never
 *   ticks the box itself), so they are plain row updates, not agent actions.
 */
import { and, desc, eq, inArray } from "drizzle-orm";
import {
  agentAction,
  agentRun,
  groceryItem,
  groceryList,
  member,
  plan as planTable,
  planSlot,
  recipe,
  recipeIngredient,
  slotMember,
} from "../../../db/schema";
import type { Db } from "../db";
import {
  aisleFor,
  GROCERY_AISLES,
  formatLine,
  mergeGroceryLines,
  parseIngredient,
  type GroceryAisle,
  type GroceryLine,
  type PlannedRecipeInput,
  type RawIngredientInput,
} from "./merge";

export type GroceryErrorCode =
  | "no_plan"
  | "plan_not_accepted"
  | "empty_list"
  | "not_found"
  | "no_list"
  | "empty_selection";

export class GroceryError extends Error {
  readonly code: GroceryErrorCode;
  constructor(code: GroceryErrorCode, message: string) {
    super(message);
    this.name = "GroceryError";
    this.code = code;
  }
}

export interface GroceryItemView {
  id: string;
  food: string;
  qty: number | null;
  unit: string | null;
  display: string;
  aisle: GroceryAisle;
  pantrySkip: boolean;
  purchasedAt: string | null;
}

export interface GroceryView {
  listId: string;
  planId: string;
  weekStart: string;
  status: string;
  version: number;
  groups: Array<{ aisle: GroceryAisle; items: GroceryItemView[] }>;
  itemCount: number;
  shoppingCount: number;
  /** R4 / IC01: the mock Instacart handoff once approved+sent (never an
   *  order — the User opens the link and checks out themselves). */
  handoff: { url: string; sentAt: string; version: number } | null;
}

async function resolvePlan(
  db: Db,
  householdId: string,
  planId?: string,
): Promise<typeof planTable.$inferSelect> {
  if (planId) {
    const [p] = await db
      .select()
      .from(planTable)
      .where(and(eq(planTable.id, planId), eq(planTable.householdId, householdId)));
    if (!p) throw new GroceryError("no_plan", "no such plan for this household");
    return p;
  }
  const [p] = await db
    .select()
    .from(planTable)
    .where(eq(planTable.householdId, householdId))
    .orderBy(desc(planTable.weekStart));
  if (!p) throw new GroceryError("no_plan", "this household has no plan yet");
  return p;
}

/** Draft (or re-draft) the grocery list for an accepted week. */
export async function draftGroceryList(
  db: Db,
  householdId: string,
  opts: { planId?: string } = {},
): Promise<{ listId: string; version: number; items: number; actionId: string }> {
  const p = await resolvePlan(db, householdId, opts.planId);
  if (p.status !== "accepted") {
    throw new GroceryError(
      "plan_not_accepted",
      "the grocery list merges the APPROVED week — approve the plan first so we shop for meals you actually agreed to",
    );
  }
  const slots = await db.select().from(planSlot).where(eq(planSlot.planId, p.id));
  const recipeIds = [...new Set(slots.map((s) => s.sharedRecipeId).filter(Boolean) as string[])];
  if (!recipeIds.length) throw new GroceryError("empty_list", "this week has no recipes to shop for");

  const [recs, ings, householdMembers, slotMembers] = await Promise.all([
    db
      .select({ id: recipe.id, yieldServings: recipe.yieldServings })
      .from(recipe)
      .where(inArray(recipe.id, recipeIds)),
    db
      .select({
        recipeId: recipeIngredient.recipeId,
        rawText: recipeIngredient.rawText,
        qty: recipeIngredient.qty,
        unit: recipeIngredient.unit,
        food: recipeIngredient.food,
      })
      .from(recipeIngredient)
      .where(inArray(recipeIngredient.recipeId, recipeIds))
      .orderBy(recipeIngredient.recipeId, recipeIngredient.position),
    db.select({ id: member.id }).from(member).where(eq(member.householdId, householdId)),
    slots.length
      ? db.select().from(slotMember).where(inArray(slotMember.slotId, slots.map((s) => s.id)))
      : Promise.resolve([]),
  ]);
  const yieldById = new Map(recs.map((r) => [r.id, r.yieldServings]));
  const ingsByRecipe = new Map<string, RawIngredientInput[]>();
  for (const i of ings) {
    const list = ingsByRecipe.get(i.recipeId) ?? [];
    list.push({ recipeId: i.recipeId, food: i.food, qty: i.qty === null ? null : Number(i.qty), unit: i.unit, rawText: i.rawText });
    ingsByRecipe.set(i.recipeId, list);
  }
  const eatersBySlot = new Map<string, number>();
  for (const sm of slotMembers) eatersBySlot.set(sm.slotId, (eatersBySlot.get(sm.slotId) ?? 0) + 1);

  // Occurrence-based: a recipe planned three times contributes three times,
  // each scaled by who eats it that day (slotMember roster; households with
  // no explicit roster eat everything together — the safe over-shop).
  const planned: PlannedRecipeInput[] = [];
  for (const s of slots) {
    if (!s.sharedRecipeId) continue;
    const ingredients = ingsByRecipe.get(s.sharedRecipeId) ?? [];
    if (!ingredients.length) continue;
    const eating = eatersBySlot.get(s.id) ?? Math.max(1, householdMembers.length);
    planned.push({
      recipeId: s.sharedRecipeId,
      yieldServings: yieldById.get(s.sharedRecipeId) ?? Math.max(1, eating),
      eating,
      ingredients,
    });
  }
  const lines = mergeGroceryLines(planned);
  if (!lines.length) throw new GroceryError("empty_list", "no shoppable ingredient line survived parsing");

  // Carry the user's pantry ticks forward onto matching lines of the new week.
  const [prev] = await db
    .select()
    .from(groceryList)
    .where(eq(groceryList.planId, p.id))
    .orderBy(desc(groceryList.version))
    .limit(1);
  const carry = new Map<string, boolean>();
  if (prev) {
    const prevItems = await db.select().from(groceryItem).where(eq(groceryItem.listId, prev.id));
    for (const it of prevItems) carry.set(`${it.food.toLowerCase()}|${(it.unit ?? "").toLowerCase()}`, it.pantrySkip || it.purchasedAt !== null);
  }

  return db.transaction(async (tx) => {
    const [list] = await tx
      .insert(groceryList)
      .values({ planId: p.id, version: (prev?.version ?? 0) + 1 })
      .returning({ id: groceryList.id, version: groceryList.version });
    const created = await tx.insert(groceryItem).values(
      lines.map((l) => ({
        listId: list!.id,
        food: l.food,
        qty: l.qty === null ? null : String(l.qty), // numeric column wants its wire form
        unit: l.unit,
        aisle: l.aisle,
        pantrySkip: carry.get(`${l.food}|${l.unit ?? ""}`) ?? false,
      })),
    ).returning({ id: groceryItem.id });
    const [run] = await tx
      .insert(agentRun)
      .values({ householdId, agent: "grocery", mode: "chat", triggerRef: "draft_grocery_list", status: "completed", endedAt: new Date() })
      .returning({ id: agentRun.id });
    const [action] = await tx
      .insert(agentAction)
      .values({
        runId: run!.id,
        agent: "grocery",
        tool: "draft_grocery_list",
        level: "A",
        inputsSummary: { planId: p.id, version: list!.version, items: created.length },
        resultSummary: { summary: `Drafted grocery list v${list!.version} (${created.length} items) for the week of ${String(p.weekStart).slice(0, 10)}` },
        undoPayload: { kind: "grocery_list", listId: list!.id },
      })
      .returning({ id: agentAction.id });
    return { listId: list!.id, version: list!.version, items: created.length, actionId: action!.id };
  });
}

function toLine(item: typeof groceryItem.$inferSelect): GroceryLine {
  return { food: item.food, qty: item.qty === null ? null : Number(item.qty), unit: item.unit, aisle: (GROCERY_AISLES as readonly string[]).includes(item.aisle ?? "") ? (item.aisle as GroceryAisle) : "other", recipeIds: [] };
}

/** The Groceries tab's single read: the newest list for the household's most
 *  recent accepted week, aisle-grouped. Null when there is nothing to shop. */
export async function currentGroceryView(db: Db, householdId: string): Promise<GroceryView | null> {
  const plans = await db
    .select()
    .from(planTable)
    .where(eq(planTable.householdId, householdId))
    .orderBy(desc(planTable.weekStart));
  for (const p of plans) {
    if (p.status !== "accepted") continue;
    const [list] = await db
      .select()
      .from(groceryList)
      .where(eq(groceryList.planId, p.id))
      .orderBy(desc(groceryList.version))
      .limit(1);
    if (!list) continue;
    const items = await db.select().from(groceryItem).where(eq(groceryItem.listId, list.id));
    const views: GroceryItemView[] = items
      .map((it) => {
        const line = toLine(it);
        return {
          id: it.id,
          food: it.food,
          qty: it.qty === null ? null : Number(it.qty),
          unit: it.unit,
          display: formatLine(line),
          aisle: line.aisle,
          pantrySkip: it.pantrySkip,
          purchasedAt: it.purchasedAt ? it.purchasedAt.toISOString() : null,
        };
      })
      .sort(
        (a, b) =>
          GROCERY_AISLES.indexOf(a.aisle) - GROCERY_AISLES.indexOf(b.aisle) ||
          Number(a.pantrySkip) - Number(b.pantrySkip) ||
          a.food.localeCompare(b.food),
      );
    const groups = GROCERY_AISLES.map((aisle) => ({ aisle, items: views.filter((v) => v.aisle === aisle) })).filter((g) => g.items.length > 0);
    return {
      listId: list.id,
      planId: p.id,
      weekStart: String(p.weekStart).slice(0, 10),
      status: p.status,
      version: list.version,
      groups,
      itemCount: views.length,
      shoppingCount: views.filter((v) => !v.pantrySkip).length,
      handoff:
        list.instacartUrl && list.instacartSentAt
          ? {
              url: list.instacartUrl,
              sentAt: list.instacartSentAt.toISOString(),
              version: list.instacartVersion ?? list.version,
            }
          : null,
    };
  }
  return null;
}

/** Pantry tick: a USER checkbox (the agent never ticks — PRD agent-team table).
 *  Household-scoped; another household's item id reads as not_found. */
export async function setPantryTick(
  db: Db,
  householdId: string,
  itemId: string,
  pantrySkip: boolean,
): Promise<{ ok: boolean }> {
  const [found] = await db
    .select({ item: groceryItem, list: groceryList })
    .from(groceryItem)
    .innerJoin(groceryList, eq(groceryItem.listId, groceryList.id))
    .innerJoin(planTable, eq(groceryList.planId, planTable.id))
    .where(and(eq(groceryItem.id, itemId), eq(planTable.householdId, householdId)));
  if (!found) throw new GroceryError("not_found", "no such grocery item for this household");
  await db.update(groceryItem).set({ pantrySkip }).where(eq(groceryItem.id, itemId));
  return { ok: true };
}

/* ------------------------------------------------- WP-5.4 missing items */

/** The list the Groceries tab is showing: newest version of the newest
 *  ACCEPTED plan that has one. Null when there is nothing to append to —
 *  mirrors currentGroceryView's resolution so the two never disagree. */
async function resolveCurrentList(
  db: Db,
  householdId: string,
): Promise<{ listId: string; version: number } | null> {
  const plans = await db
    .select({ id: planTable.id, status: planTable.status })
    .from(planTable)
    .where(eq(planTable.householdId, householdId))
    .orderBy(desc(planTable.weekStart));
  for (const p of plans) {
    if (p.status !== "accepted") continue;
    const [list] = await db
      .select({ id: groceryList.id, version: groceryList.version })
      .from(groceryList)
      .where(eq(groceryList.planId, p.id))
      .orderBy(desc(groceryList.version))
      .limit(1);
    if (list) return { listId: list.id, version: list.version };
  }
  return null;
}

/** How many raw lines one call may add — the UI taps per-recipe lines, so 25
 *  is generous; it keeps a scripted call from flooding a list. */
export const MISSING_ITEMS_MAX = 25;

export interface MissingItemsResult {
  listId: string;
  version: number;
  /** genuinely new rows on the list */
  added: number;
  /** already on the list but the User had ticked "we have this" — unticked */
  restored: number;
  /** already on the shopping list (or purchased): nothing done */
  already: number;
}

/**
 * WP-5.4 "Add missing items to groceries": the cook taps ingredient lines that
 * ran out mid-recipe; they land on the CURRENT grocery list. A user-UI write
 * like the pantry tick — no agent, no approval card, no new version (the list
 * is the household's own working copy). Lines are parsed with the SAME
 * deterministic parser the merge uses, so a tapped "2 cups milk" matches the
 * drafted "milk" row instead of duplicating it (claim-once per call, keyed
 * case-insensitively on the parsed food). A match the user had ticked as
 * "we have this" is un-ticked — they just told us it ran out; that IS the
 * signal, and silently dropping it would ignore the cook. Purchased rows are
 * left alone.
 */
export async function addMissingItems(
  db: Db,
  householdId: string,
  lines: string[],
): Promise<MissingItemsResult> {
  if (!Array.isArray(lines)) throw new GroceryError("empty_selection", "items must be a list of ingredient lines");
  const cleaned = lines
    .map((l) => (typeof l === "string" ? l.trim() : ""))
    .filter((l) => l.length > 0)
    .slice(0, MISSING_ITEMS_MAX);
  if (!cleaned.length) throw new GroceryError("empty_selection", "nothing to add — no ingredient line was selected");

  const list = await resolveCurrentList(db, householdId);
  if (!list) {
    throw new GroceryError("no_list", "there is no grocery list yet — approve the week and draft the list first");
  }

  const existing = await db.select().from(groceryItem).where(eq(groceryItem.listId, list.listId));
  const byFood = new Map<string, typeof groceryItem.$inferSelect[]>();
  for (const it of existing) {
    const key = it.food.trim().toLowerCase();
    byFood.set(key, [...(byFood.get(key) ?? []), it]);
  }

  let added = 0;
  let restored = 0;
  let already = 0;
  const seen = new Set<string>();
  const inserts: Array<typeof groceryItem.$inferInsert> = [];
  for (const line of cleaned) {
    const { qty, unit, food } = parseIngredient(line);
    const key = (food ?? "").trim().toLowerCase();
    if (!key || seen.has(key)) continue; // claim-once: repeats in one tap add one row
    seen.add(key);
    const matches = byFood.get(key);
    if (matches?.length) {
      already += 1;
      for (const m of matches) {
        if (m.pantrySkip && m.purchasedAt === null) {
          await db.update(groceryItem).set({ pantrySkip: false }).where(eq(groceryItem.id, m.id));
          restored += 1;
        }
      }
      continue;
    }
    // Match draftGroceryList's storage shapes: numeric column wants its wire form.
    inserts.push({
      listId: list.listId,
      food: key || line,
      qty: qty === null ? null : String(qty),
      unit,
      aisle: aisleFor(key || line),
    });
    added += 1;
  }
  if (inserts.length) await db.insert(groceryItem).values(inserts);
  return { listId: list.listId, version: list.version, added, restored, already };
}
