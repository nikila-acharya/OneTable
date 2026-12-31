/**
 * WP-3.6 planner actions (MP02): propose/apply swap, lock/unlock, and scoped
 * regenerate over a PERSISTED week, plus the plan view the Plan tab renders.
 *
 * Rules this file is responsible for:
 * - Household always comes from the session (the route resolves it); a slot id
 *   from another household reads as not_found, never as someone else's week.
 * - Alternates and regeneration draws come only from `loadPlanningContext`'s
 *   pool: by construction allergen-safe, diet-proven and nutrition-banded.
 *   A manual swap to a recipe outside that pool is refused even if the user
 *   asks — an over-flagged candidate costs a dish; an under-flagged one can
 *   hospitalise a child (ADR-120).
 * - Locked slots are honoured by every write, including regenerate scope.
 * - Same-day no-repeat holds for new draws (ADR-124).
 * - Every A-level write runs in one transaction that also records the
 *   agent_run/agent_action pair with a real undo payload (AG05), so the UI can
 *   revert without replaying the world.
 */
import { createHash } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { agentAction, agentRun, groceryItem, groceryList, plan as planTable, planRuleCheck, planSlot, recipe, recipeNutrients, slotMember } from "../../../db/schema";
import type { slotOutcome } from "../../../db/schema";
import type { Db } from "../db";
import { trackEventSafe } from "../analytics/track";
import { SeededRandom, type Recipe, type SlotKind } from "../planner";
import { bandsFromSet, loadRuleSet, ruleSetSummary, timeCapsFromSet } from "../rules";
import { loadPlanningContext, type PlanningContext } from "./firstPlan";

/** The stored check-off vocabulary (MP02): what happened to a planned meal. */
export type SlotOutcomeValue = (typeof slotOutcome.enumValues)[number];

export type PlanActionErrorCode =
  | "not_found"
  | "slot_locked"
  | "recipe_not_pool_safe"
  | "already_current"
  | "no_alternates"
  | "not_reversible"
  | "window_closed"
  // WP-6.1 check-off/reflow codes join this union: one error family flows
  // through the same thin-route mapping as the planner actions.
  | "unknown_outcome"
  | "not_approved"
  | "already_applied"
  | "empty_day";

export class PlanActionError extends Error {
  readonly code: PlanActionErrorCode;
  constructor(code: PlanActionErrorCode, message: string) {
    super(message);
    this.name = "PlanActionError";
    this.code = code;
  }
}

/** Mirrors createPlan's bands and slot time caps, sourced from rules/*.yaml
 *  (WP-3.1 / R2); snack stays unbanded and uncapped. */
type BandWire = { min_inclusive?: number; max_exclusive?: number };
function inBand(kcal: number, b: BandWire): boolean {
  return (b.min_inclusive === undefined || kcal >= b.min_inclusive) && (b.max_exclusive === undefined || kcal < b.max_exclusive);
}
export function forSlot(
  pool: Recipe[],
  mealType: SlotKind,
  bands: ReturnType<typeof bandsFromSet>,
  caps?: ReturnType<typeof timeCapsFromSet>,
): Recipe[] {
  if (mealType === "snack") return pool;
  const byEnergy = pool.filter((r) => inBand(r.caloriesPerServing, bands[mealType]));
  // MP02: "the swap suggester offers 3 alternatives that pass all rules and fit
  // the time limit" — the cap is part of the candidate definition, not a score.
  const cap = caps?.[mealType];
  const byTime = cap === undefined ? byEnergy : byEnergy.filter((r) => r.prepMinutes + r.cookMinutes <= cap);
  const tagged = byTime.filter((r) => (r.mealTypes ?? []).includes(mealType));
  return tagged.length > 0 ? tagged : byTime;
}

export function drawSeed(base: number, ...parts: (string | number)[]): number {
  const digest = createHash("sha256").update(`${base}|${parts.join("|")}`).digest();
  return digest.readUInt32BE(0) % 2147483647;
}

function shuffle<T>(arr: T[], rng: SeededRandom): T[] {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng.next() * (i + 1));
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
}

export interface SlotContext {
  slot: typeof planSlot.$inferSelect;
  weekPlan: typeof planTable.$inferSelect;
  siblings: (typeof planSlot.$inferSelect)[];
}

export async function requireSlot(db: Db, householdId: string, slotId: string): Promise<SlotContext> {
  const [slot] = await db.select().from(planSlot).where(eq(planSlot.id, slotId));
  if (!slot) throw new PlanActionError("not_found", "no such meal slot");
  const [weekPlan] = await db
    .select()
    .from(planTable)
    .where(and(eq(planTable.id, slot.planId), eq(planTable.householdId, householdId)));
  if (!weekPlan) throw new PlanActionError("not_found", "no such meal slot");
  const siblings = await db.select().from(planSlot).where(eq(planSlot.planId, slot.planId));
  return { slot, weekPlan, siblings };
}

export interface SlotAlternateView {
  recipeId: string;
  title: string;
  kcal: number;
  isOwnSource: boolean;
}

function toViews(rs: Recipe[]): SlotAlternateView[] {
  return rs.map((r) => ({ recipeId: r.id, title: r.name, kcal: r.caloriesPerServing, isOwnSource: r.isOwnSource }));
}

/**
 * Up to three safe alternates for one slot: banded for that meal type, never
 * the current dish, never a dish already on that calendar day (ADR-124), and
 * drawn deterministically from (plan seed, slot, nonce) so the sheet does not
 * reshuffle when reopened. Read-only: no run, no action log.
 */
export async function proposeAlternates(
  db: Db,
  householdId: string,
  slotId: string,
  opts: { nonce?: number; ctx?: PlanningContext } = {},
): Promise<SlotAlternateView[]> {
  const { slot, weekPlan, siblings } = await requireSlot(db, householdId, slotId);
  const ctx = opts.ctx ?? (await loadPlanningContext(db, householdId, new Date(weekPlan.weekStart)));
  const ruleSet = loadRuleSet();
  const bands = bandsFromSet(ruleSet);
  const caps = timeCapsFromSet(ruleSet);
  const usedThatDay = new Set(
    siblings.filter((s) => s.date === slot.date && s.id !== slot.id && s.sharedRecipeId).map((s) => s.sharedRecipeId as string),
  );
  const candidates = forSlot(ctx.pool.recipes, slot.mealType as SlotKind, bands, caps).filter(
    (r) => r.id !== slot.sharedRecipeId && !usedThatDay.has(r.id),
  );
  if (!candidates.length) throw new PlanActionError("no_alternates", "no safe alternate left for this slot");
  const rng = new SeededRandom(drawSeed(weekPlan.seed, slot.id, opts.nonce ?? 0));
  return toViews(shuffle(candidates, rng).slice(0, 3));
}

/** Structural slice both Db and a transaction satisfy. */
type Exec = Pick<Db, "insert" | "update" | "select">;

export async function logAction(
  tx: Exec,
  args: { householdId: string; tool: string; inputs: Record<string, unknown>; result: Record<string, unknown>; undo: Record<string, unknown> },
): Promise<string> {
  const [run] = await tx
    .insert(agentRun)
    .values({ householdId: args.householdId, agent: "planner", mode: "chat", triggerRef: args.tool, status: "completed", endedAt: new Date() })
    .returning({ id: agentRun.id });
  const [action] = await tx
    .insert(agentAction)
    .values({
      runId: run!.id,
      agent: "planner",
      tool: args.tool,
      level: "A",
      inputsSummary: args.inputs,
      resultSummary: args.result,
      undoPayload: args.undo,
    })
    .returning({ id: agentAction.id });
  return action!.id;
}

/**
 * Apply a swap. The chosen recipe must be in the household's planable pool —
 * this is the safety boundary a human override may not cross (PR02/PR03).
 */
export async function applySwap(db: Db, householdId: string, slotId: string, recipeId: string): Promise<{ actionId: string; previousRecipeId: string | null }> {
  const { slot, weekPlan } = await requireSlot(db, householdId, slotId);
  if (slot.locked) throw new PlanActionError("slot_locked", "this meal is locked — unlock it first");
  if (slot.sharedRecipeId === recipeId) throw new PlanActionError("already_current", "the slot already serves this recipe");
  const ctx = await loadPlanningContext(db, householdId, new Date(weekPlan.weekStart));
  const chosen = ctx.pool.recipes.find((r) => r.id === recipeId);
  if (!chosen) {
    throw new PlanActionError("recipe_not_pool_safe", "that recipe is not safe/allowed for this household right now");
  }
  // FK guard: pool ids are real recipe rows, but a stale pool read could name a
  // deleted one; the update then violates the FK inside the tx and rolls back.
  const [exists] = await db.select({ id: recipe.id }).from(recipe).where(eq(recipe.id, recipeId));
  if (!exists) throw new PlanActionError("recipe_not_pool_safe", "that recipe no longer exists");

  return db.transaction(async (tx) => {
    await tx.update(planSlot).set({ sharedRecipeId: recipeId }).where(eq(planSlot.id, slotId));
    const actionId = await logAction(tx, {
      householdId,
      tool: "swap_slot",
      inputs: { slotId, date: slot.date, mealType: slot.mealType, from: slot.sharedRecipeId, to: recipeId },
      result: { summary: `Swapped ${slot.mealType} on ${slot.date}`, title: chosen.name },
      undo: { kind: "slot_recipe", slotId, previousRecipeId: slot.sharedRecipeId },
    });
    const ruleSet = loadRuleSet();
    await tx.insert(planRuleCheck).values({ planId: slot.planId, ruleSetVersion: ruleSet.version, detailsJson: { ...ruleSetSummary(ruleSet), trigger: "swap", slotId } });
    return { actionId, previousRecipeId: slot.sharedRecipeId };
  });
}

export async function setSlotLock(db: Db, householdId: string, slotId: string, locked: boolean): Promise<{ actionId: string }> {
  const { slot } = await requireSlot(db, householdId, slotId);
  if (slot.locked === locked) return { actionId: "" }; // idempotent press: nothing to log
  return db.transaction(async (tx) => {
    await tx.update(planSlot).set({ locked }).where(eq(planSlot.id, slotId));
    const actionId = await logAction(tx, {
      householdId,
      tool: locked ? "lock_slot" : "unlock_slot",
      inputs: { slotId, date: slot.date, mealType: slot.mealType, locked },
      result: { summary: `${locked ? "Locked" : "Unlocked"} ${slot.mealType} on ${slot.date}` },
      undo: { kind: "slot_locked", slotId, previousRecipeId: slot.sharedRecipeId, previousLocked: slot.locked },
    });
    return { actionId };
  });
}

export interface RegenerateScope {
  kind: "week" | "day" | "meal_type";
  date?: string;
  mealType?: SlotKind;
}

/**
 * Re-draw every UNLOCKED slot inside the scope (whole week, one day, one meal
 * type across days) with pool rules intact. The draw differs from the original
 * only by seed (base + nonce), never by relaxing a safety rule; same-day
 * no-repeat is enforced against the fixed (locked/out-of-scope) meals first.
 * One action row records the full previous mapping so undo restores the week.
 */
export async function regenerate(
  db: Db,
  householdId: string,
  planId: string,
  scope: RegenerateScope,
  opts: { nonce?: number } = {},
): Promise<{ actionId: string; changed: number }> {
  const [weekPlan] = await db
    .select()
    .from(planTable)
    .where(and(eq(planTable.id, planId), eq(planTable.householdId, householdId)));
  if (!weekPlan) throw new PlanActionError("not_found", "no such plan for this household");
  const slots = await db.select().from(planSlot).where(eq(planSlot.planId, planId));
  const inScope = (s: typeof planSlot.$inferSelect) =>
    scope.kind === "week" ||
    (scope.kind === "day" && s.date === scope.date) ||
    (scope.kind === "meal_type" && s.mealType === scope.mealType);
  const targets = slots.filter((s) => inScope(s) && !s.locked);
  if (!targets.length) return { actionId: "", changed: 0 };

  const ctx = await loadPlanningContext(db, householdId, new Date(weekPlan.weekStart));
  const ruleSet = loadRuleSet();
  const bands = bandsFromSet(ruleSet);
  const caps = timeCapsFromSet(ruleSet);
  const rng = new SeededRandom(drawSeed(weekPlan.seed, "regen", opts.nonce ?? 1));
  const previous: Array<{ slotId: string; recipeId: string | null }> = [];
  const updates: Array<{ slotId: string; recipeId: string }> = [];

  // Order matters: fill day by day so the no-repeat rule sees what the same
  // day already received, counting meals that stay fixed in this run.
  const ordered = [...targets].sort((a, b) => (a.date === b.date ? a.mealType.localeCompare(b.mealType) : a.date.localeCompare(b.date)));
  const assignedByDay = new Map<string, Set<string>>();
  for (const s of slots) {
    if (!inScope(s) || s.locked) {
      if (s.sharedRecipeId) {
        const set = assignedByDay.get(s.date) ?? new Set<string>();
        set.add(s.sharedRecipeId);
        assignedByDay.set(s.date, set);
      }
    }
  }
  for (const s of ordered) {
    const usedToday = assignedByDay.get(s.date) ?? new Set<string>();
    const candidates = forSlot(ctx.pool.recipes, s.mealType as SlotKind, bands, caps).filter((r) => r.id !== s.sharedRecipeId && !usedToday.has(r.id));
    const pool = candidates.length ? candidates : forSlot(ctx.pool.recipes, s.mealType as SlotKind, bands, caps); // repeat beats a hole (ADR-124 fallback)
    const pick = new SeededRandom(drawSeed(rng.next() * 2147483647, s.id)).choice(pool);
    previous.push({ slotId: s.id, recipeId: s.sharedRecipeId });
    updates.push({ slotId: s.id, recipeId: pick.id });
    usedToday.add(pick.id);
    assignedByDay.set(s.date, usedToday);
  }

  return db.transaction(async (tx) => {
    for (const u of updates) await tx.update(planSlot).set({ sharedRecipeId: u.recipeId }).where(eq(planSlot.id, u.slotId));
    const actionId = await logAction(tx, {
      householdId,
      tool: `regenerate_${scope.kind}`,
      inputs: { planId, scope, nonce: opts.nonce ?? 1, changed: updates.length },
      result: { summary: `Regenerated ${updates.length} meal slot(s) (${scope.kind}${scope.date ? ` on ${scope.date}` : ""}${scope.mealType ? ` ${scope.mealType}` : ""})` },
      undo: { kind: "slot_recipes", previous },
    });
    await tx.insert(planRuleCheck).values({ planId, ruleSetVersion: ruleSet.version, detailsJson: { ...ruleSetSummary(ruleSet), trigger: `regenerate_${scope.kind}`, changed: updates.length } });
    return { actionId, changed: updates.length };
  });
}

/** Approve the drafted week (draft -> approved). A-level; undo restores the status. */
export async function approvePlan(db: Db, householdId: string, planId: string): Promise<{ actionId: string; status: string }> {
  const [p] = await db
    .select()
    .from(planTable)
    .where(and(eq(planTable.id, planId), eq(planTable.householdId, householdId)));
  if (!p) throw new PlanActionError("not_found", "no such plan for this household");
  if (p.status === "accepted") return { actionId: "", status: p.status }; // idempotent press
  const { actionId, ownSourceShare } = await db.transaction(async (tx) => {
    await tx.update(planTable).set({ status: "accepted" }).where(eq(planTable.id, planId));
    const actionId = await logAction(tx, {
      householdId,
      tool: "approve_plan",
      inputs: { planId, from: p.status, to: "approved" },
      result: { summary: "Week approved" },
      undo: { kind: "plan_status", planId, previousStatus: p.status as "draft" | "accepted" },
    });
    const ruleSet = loadRuleSet();
    await tx.insert(planRuleCheck).values({ planId, ruleSetVersion: ruleSet.version, detailsJson: { ...ruleSetSummary(ruleSet), trigger: "approve" } });
    // §15 "Share of plan from own sources": share of the accepted week's slots
    // whose recipe belongs to THIS household (imported/created) vs the shared
    // starter library (household_id NULL). ids + one ratio — no titles (NF-P2).
    const [share] = await tx
      .select({
        total: sql<number>`count(*)::int`,
        own: sql<number>`count(*) filter (where ${recipe.householdId} = ${householdId})::int`,
      })
      .from(planSlot)
      .innerJoin(recipe, eq(planSlot.sharedRecipeId, recipe.id))
      .where(eq(planSlot.planId, planId));
    const total = Number(share?.total ?? 0);
    const own = Number(share?.own ?? 0);
    return { actionId, ownSourceShare: total > 0 ? own / total : 0 };
  });
  // AFTER commit: a rolled-back approval must not tick the metric.
  await trackEventSafe(db, householdId, "plan_accepted", { own_source_share: ownSourceShare });
  return { actionId, status: "accepted" };
}

/** Restore the pre-action state. AG05: reversible A-level writes, 7-day window. */
export async function revertSlotAction(db: Db, householdId: string, actionId: string): Promise<"reverted" | PlanActionErrorCode> {
  const [found] = await db
    .select({ a: agentAction, runHousehold: agentRun.householdId })
    .from(agentAction)
    .innerJoin(agentRun, eq(agentAction.runId, agentRun.id))
    .where(and(eq(agentAction.id, actionId), eq(agentRun.householdId, householdId)));
  if (!found) return "not_found";
  if (found.a.level !== "A" || !found.a.undoPayload || found.a.undoneAt) return "not_reversible";
  if ((Date.now() - found.a.createdAt.getTime()) / 86_400_000 > 7) return "window_closed";

  const undo = found.a.undoPayload as
    | { kind: "slot_recipe"; slotId: string; previousRecipeId: string | null }
    | { kind: "slot_locked"; slotId: string; previousRecipeId: string | null; previousLocked: boolean }
    | { kind: "slot_recipes"; previous: Array<{ slotId: string; recipeId: string | null }> }
    | { kind: "plan_status"; planId: string; previousStatus: "draft" | "accepted" }
    | { kind: "grocery_list"; listId: string }
    | { kind: "slot_outcome"; slotId: string; previousOutcome: SlotOutcomeValue | null }
    | { kind: "slot_outcomes"; previous: Array<{ slotId: string; previousOutcome: SlotOutcomeValue | null }> };

  return db.transaction(async (tx) => {
    if (undo.kind === "slot_recipe") {
      await tx.update(planSlot).set({ sharedRecipeId: undo.previousRecipeId }).where(eq(planSlot.id, undo.slotId));
    } else if (undo.kind === "slot_locked") {
      await tx.update(planSlot).set({ locked: undo.previousLocked }).where(eq(planSlot.id, undo.slotId));
    } else if (undo.kind === "plan_status") {
      await tx.update(planTable).set({ status: undo.previousStatus }).where(eq(planTable.id, undo.planId));
    } else if (undo.kind === "grocery_list") {
      // WP-5.1: undo removes exactly the draft it created (items cascade with
      // the list); older versions and pantry history stay untouched.
      await tx.delete(groceryItem).where(eq(groceryItem.listId, undo.listId));
      await tx.delete(groceryList).where(eq(groceryList.id, undo.listId));
    } else if (undo.kind === "slot_outcome") {
      // WP-6.1: check-off undo restores exactly the one slot's previous mark.
      await tx.update(planSlot).set({ outcome: undo.previousOutcome }).where(eq(planSlot.id, undo.slotId));
    } else if (undo.kind === "slot_outcomes") {
      // WP-6.1: a bulk day check-off undoes as one unit — every slot it marked.
      for (const p of undo.previous) await tx.update(planSlot).set({ outcome: p.previousOutcome }).where(eq(planSlot.id, p.slotId));
    } else {
      for (const p of undo.previous) await tx.update(planSlot).set({ sharedRecipeId: p.recipeId }).where(eq(planSlot.id, p.slotId));
    }
    await tx.update(agentAction).set({ undoneAt: new Date() }).where(eq(agentAction.id, actionId));
    return "reverted" as const;
  });
}

export interface PlanWeekView {
  planId: string;
  weekStart: string;
  seed: number;
  status: string;
  slots: Array<{
    slotId: string;
    date: string;
    mealType: string;
    locked: boolean;
    recipeId: string | null;
    title: string;
    kcal: number | null;
    memberIds: string[];
    outcome: SlotOutcomeValue | null;
  }>;
  /** R2 (WP-3.2/3.3 surface): plan totals vs the DRI target and the SG03 floor.
   *  target/floor come from the draft-time snapshot in plan.prefs_json, so a
   *  pre-R2 week renders totals without a target line instead of lying. */
  totals: {
    avgDailyKcal: number;
    days: Array<{ date: string; kcal: number }>;
    targetKcal: number | null;
    floorKcal: number | null;
    floorsReviewed: boolean;
  } | null;
}

/** The Plan tab's single read: this household's week, with names and energy. */
export async function currentWeekPlanView(db: Db, householdId: string): Promise<PlanWeekView | null> {
  const [p] = await db
    .select()
    .from(planTable)
    .where(eq(planTable.householdId, householdId))
    .orderBy(planTable.weekStart);
  if (!p) return null;
  const slots = await db.select().from(planSlot).where(eq(planSlot.planId, p.id));
  const ids = [...new Set(slots.map((s) => s.sharedRecipeId).filter(Boolean) as string[])];
  const recs = ids.length
    ? await db
        .select({ id: recipe.id, title: recipe.title })
        .from(recipe)
        .where(inArray(recipe.id, ids))
    : [];
  const nuts = ids.length
    ? await db
        .select({ recipeId: recipeNutrients.recipeId, perServing: recipeNutrients.perServing })
        .from(recipeNutrients)
        .where(inArray(recipeNutrients.recipeId, ids))
    : [];
  const kcalById = new Map(nuts.map((n) => [n.recipeId, Number(n.perServing?.kcal ?? null)]));
  const members = slots.length ? await db.select().from(slotMember).where(inArray(slotMember.slotId, slots.map((s) => s.id))) : [];
  const titleById = new Map(recs.map((r) => [r.id, r.title]));

  // R2 totals: per-day cooked energy (snacks included when planned), averaged
  // across the days that actually carry nutrition data.
  const byDate = new Map<string, number>();
  for (const s of slots) {
    if (s.sharedRecipeId) {
      const k = kcalById.get(s.sharedRecipeId);
      if (typeof k === "number" && Number.isFinite(k)) byDate.set(s.date, (byDate.get(s.date) ?? 0) + k);
    }
  }
  const days = [...byDate.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([date, kcal]) => ({ date, kcal: Math.round(kcal) }));
  const prefs = (p.prefsJson ?? {}) as Record<string, unknown>;
  const totals = days.length
    ? {
        avgDailyKcal: Math.round(days.reduce((sum, d) => sum + d.kcal, 0) / days.length),
        days,
        targetKcal: typeof prefs.targetEnergyKcal === "number" ? prefs.targetEnergyKcal : null,
        floorKcal: typeof prefs.floorKcal === "number" ? prefs.floorKcal : null,
        floorsReviewed: prefs.floorsReviewed !== false,
      }
    : null;

  return {
    planId: p.id,
    weekStart: p.weekStart,
    seed: p.seed,
    status: p.status,
    totals,
    slots: slots
      .map((s) => ({
        slotId: s.id,
        date: s.date,
        mealType: s.mealType,
        locked: s.locked,
        recipeId: s.sharedRecipeId,
        title: s.sharedRecipeId ? titleById.get(s.sharedRecipeId) ?? "" : "",
        kcal: s.sharedRecipeId ? kcalById.get(s.sharedRecipeId) ?? null : null,
        memberIds: members.filter((m) => m.slotId === s.id).map((m) => m.memberId),
        outcome: s.outcome,
      }))
      .sort((a, b) => (a.date === b.date ? a.mealType.localeCompare(b.mealType) : a.date.localeCompare(b.date))),
  };
}
