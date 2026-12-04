/**
 * WP-5.1/5.2 acceptance (live DB): the list derives from the ACCEPTED week
 * only, versions on every draft, carries pantry ticks forward, logs the A
 * action with a real undo payload, and undo deletes exactly its own draft.
 * Household scoping: another household's item reads as not_found.
 */
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import {
  agentAction,
  agentRun,
  groceryItem,
  groceryList,
  household,
  member,
  planSlot,
  recipeIngredient,
} from "../../db/schema";
import { openDb, type Db } from "../../db/index";
import { eraseHousehold } from "../../src/lib/consent/erase";
import { generateWeekPlan } from "../../src/lib/planning/firstPlan";
import { approvePlan, revertSlotAction } from "../../src/lib/planning/actions";
import {
  currentGroceryView,
  draftGroceryList,
  GroceryError,
  setPantryTick,
} from "../../src/lib/grocery/service";
import { GROCERY_AISLES } from "../../src/lib/grocery/merge";
import { ensureStarterLibrary } from "../helpers/ensure-starter-library";

const hasDb = Boolean(process.env.DATABASE_URL);

describe.skipIf(!hasDb)("draft_grocery_list (live DB)", () => {
  let db: Db;
  let sqlc: ReturnType<typeof openDb>["sql"];
  const created: string[] = [];
  let hid = "";
  let otherHid = "";
  let planId = "";
  let v1ActionId = "";
  let v2ActionId = "";
  let v1ListId = "";
  let v2ListId = "";
  let firstItemId = "";
  let firstFood = "";
  let firstUnit = "";

  beforeAll(async () => {
    if (!process.env.ENCRYPTION_KEY) process.env.ENCRYPTION_KEY = randomBytes(32).toString("base64");
    const opened = openDb();
    db = opened.db;
    sqlc = opened.sql;
    await ensureStarterLibrary(sqlc);
    const [hh] = await db
      .insert(household)
      .values({ name: "wp51", tier: "household", timezone: "UTC" })
      .returning();
    hid = hh!.id;
    created.push(hid);
    const [hh2] = await db
      .insert(household)
      .values({ name: "wp51-other", tier: "household", timezone: "UTC" })
      .returning();
    otherHid = hh2!.id;
    created.push(otherHid);
    await db.insert(member).values({
      householdId: hid,
      name: "Adult",
      birthYm: "1990-05",
      sex: "female",
      activityLevel: "moderate",
      dietPattern: "vegetarian",
    });
    const d = new Date();
    d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
    const weekStart = d.toISOString().slice(0, 10);
    const drafted = await generateWeekPlan(db, hid, new Date(`${weekStart}T12:00:00Z`));
    planId = drafted.planId;
  });

  afterAll(async () => {
    for (const id of created) await eraseHousehold(db, id);
  });

  it("refuses to shop for a week nobody approved (plan_not_accepted)", async () => {
    await expect(draftGroceryList(db, hid, { planId })).rejects.toSatisfy(
      (e: unknown) => e instanceof GroceryError && e.code === "plan_not_accepted",
    );
  });

  it("accepts the week, drafts v1, persists items and logs the A action", async () => {
    await approvePlan(db, hid, planId);
    // Guarantee shoppable data: starter recipes already carry ingredients in
    // 0008 seed rows, but a plan naming a recipe without rows must still shop.
    const slots = await db.select().from(planSlot).where(eq(planSlot.planId, planId));
    const recipeIds = [...new Set(slots.map((s) => s.sharedRecipeId).filter(Boolean) as string[])];
    for (const rid of recipeIds) {
      const rows = await db.select().from(recipeIngredient).where(eq(recipeIngredient.recipeId, rid));
      if (!rows.length) {
        await db.insert(recipeIngredient).values([
          { recipeId: rid, position: 0, rawText: "2 cups milk" },
          { recipeId: rid, position: 1, rawText: "3 onions" },
          { recipeId: rid, position: 2, rawText: "1 tsp turmeric" },
        ]);
      }
    }
    const res = await draftGroceryList(db, hid, { planId });
    expect(res.version).toBe(1);
    expect(res.items).toBeGreaterThan(0);
    v1ActionId = res.actionId;
    v1ListId = res.listId;

    const [act] = await db.select().from(agentAction).where(eq(agentAction.id, v1ActionId));
    expect(act!.tool).toBe("draft_grocery_list");
    expect(act!.level).toBe("A");
    expect(act!.agent).toBe("grocery");
    expect((act!.undoPayload as { kind: string }).kind).toBe("grocery_list");
    const [run] = await db.select().from(agentRun).where(eq(agentRun.id, act!.runId));
    expect(run!.agent).toBe("grocery");

    const items = await db.select().from(groceryItem).where(eq(groceryItem.listId, res.listId));
    expect(items.length).toBe(res.items);
    for (const it of items) {
      expect(it.food.length).toBeGreaterThan(0);
      expect(GROCERY_AISLES).toContain(it.aisle);
    }
    firstItemId = items[0]!.id;
    firstFood = items[0]!.food;
    firstUnit = items[0]!.unit ?? "";
  });

  it("the view groups by aisle and counts what to actually buy", async () => {
    const view = await currentGroceryView(db, hid);
    expect(view).not.toBeNull();
    expect(view!.version).toBe(1);
    expect(view!.itemCount).toBeGreaterThan(0);
    expect(view!.shoppingCount).toBe(view!.itemCount);
    for (const g of view!.groups) {
      expect(GROCERY_AISLES).toContain(g.aisle);
      expect(g.items.length).toBeGreaterThan(0);
      expect(g.items.every((i) => i.aisle === g.aisle)).toBe(true);
      expect(g.items.every((i) => i.display.length > 0)).toBe(true);
    }
  });

  it("pantry tick is the user's checkbox and survives a re-draft", async () => {
    await setPantryTick(db, hid, firstItemId, true);
    const v1 = await currentGroceryView(db, hid);
    expect(v1!.shoppingCount).toBe(v1!.itemCount - 1);

    const res = await draftGroceryList(db, hid, { planId });
    expect(res.version).toBe(2);
    v2ActionId = res.actionId;
    v2ListId = res.listId;

    // Same accepted week merged twice MUST produce the same lines (determinism):
    const v1items = await db.select().from(groceryItem).where(eq(groceryItem.listId, v1ListId));
    const v2items = await db.select().from(groceryItem).where(eq(groceryItem.listId, v2ListId));
    const key = (i: { food: string; qty: string | null; unit: string | null }) => `${i.food}|${i.qty}|${i.unit}`;
    expect(v2items.map(key).sort()).toEqual(v1items.map(key).sort());

    const v2 = await currentGroceryView(db, hid);
    expect(v2!.version).toBe(2);
    const carried = v2!.groups
      .flatMap((g) => g.items)
      .find((i) => i.food === firstFood && (i.unit ?? "") === firstUnit);
    expect(carried, "the ticked line still exists after re-draft").toBeDefined();
    expect(carried!.pantrySkip, "the user's 'already have it' must not be erased by a re-draft").toBe(true);
  });

  it("undo removes exactly the draft it created: v2 gone, v1 untouched, action marked", async () => {
    const outcome = await revertSlotAction(db, hid, v2ActionId);
    expect(outcome).toBe("reverted");
    const gone = await db.select().from(groceryList).where(eq(groceryList.id, v2ListId));
    expect(gone).toHaveLength(0);
    const goneItems = await db.select().from(groceryItem).where(eq(groceryItem.listId, v2ListId));
    expect(goneItems).toHaveLength(0);
    const v1Still = await db.select().from(groceryItem).where(eq(groceryItem.listId, v1ListId));
    expect(v1Still.length).toBeGreaterThan(0);
    const back = await currentGroceryView(db, hid);
    expect(back!.version).toBe(1);
    const [act] = await db.select().from(agentAction).where(eq(agentAction.id, v2ActionId));
    expect(act!.undoneAt).not.toBeNull();
    // A second undo of the same action is refused (not_reversible).
    expect(await revertSlotAction(db, hid, v2ActionId)).toBe("not_reversible");
  });

  it("households cannot tick each other's lists", async () => {
    await expect(setPantryTick(db, otherHid, firstItemId, true)).rejects.toSatisfy(
      (e: unknown) => e instanceof GroceryError && e.code === "not_found",
    );
  });
});
