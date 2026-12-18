/**
 * WP-5.4 "add missing items to groceries" (live DB): tapped raw lines land on
 * the household's CURRENT grocery list as user-UI writes (like the pantry tick
 * — no agent, no approval card, no version bump). The same deterministic
 * parser the merge uses keys the claim-once dedupe; a line the user had
 * ticked "we have this" is RESTORED (running out is exactly what the tick
 * was guessing against); a purchased row is left alone; households without a
 * list get an honest no_list. Disposable households, erased after — even on
 * failure.
 */
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, like } from "drizzle-orm";
import { groceryItem, household, member, planSlot, recipeIngredient } from "../../db/schema";
import { openDb, type Db } from "../../db/index";
import { eraseHousehold } from "../../src/lib/consent/erase";
import { generateWeekPlan } from "../../src/lib/planning/firstPlan";
import { approvePlan } from "../../src/lib/planning/actions";
import {
  addMissingItems,
  currentGroceryView,
  draftGroceryList,
  GroceryError,
  MISSING_ITEMS_MAX,
  setPantryTick,
} from "../../src/lib/grocery/service";
import { ensureStarterLibrary } from "../helpers/ensure-starter-library";

const hasDb = Boolean(process.env.DATABASE_URL);

describe.skipIf(!hasDb)("addMissingItems (live DB, WP-5.4)", () => {
  let db: Db;
  let sqlc: ReturnType<typeof openDb>["sql"];
  const created: string[] = [];
  let hid = "";
  let planId = "";
  let listId = "";
  let listVersion = 0;
  let firstItemId = "";
  let firstFood = "";

  beforeAll(async () => {
    if (!process.env.ENCRYPTION_KEY) process.env.ENCRYPTION_KEY = randomBytes(32).toString("base64");
    const opened = openDb();
    db = opened.db;
    sqlc = opened.sql;
    await ensureStarterLibrary(sqlc);
    const [hh] = await db
      .insert(household)
      .values({ name: "wp54", tier: "household", timezone: "UTC" })
      .returning();
    hid = hh!.id;
    created.push(hid);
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
    planId = (await generateWeekPlan(db, hid, new Date(`${weekStart}T12:00:00Z`))).planId;
    await approvePlan(db, hid, planId);
    // Guarantee shoppable data (same guard as grocery.test.ts): a plan naming
    // a recipe without ingredient rows must still produce a list.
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
    const drafted = await draftGroceryList(db, hid, { planId });
    listId = drafted.listId;
    listVersion = drafted.version;
    const view = await currentGroceryView(db, hid);
    expect(view).not.toBeNull();
    const items = await db.select().from(groceryItem).where(eq(groceryItem.listId, listId));
    firstItemId = items[0]!.id;
    firstFood = items[0]!.food;
  });

  afterAll(async () => {
    for (const id of created) await eraseHousehold(db, id);
    const left = await db.select().from(household).where(like(household.name, "wp54%"));
    expect(left).toHaveLength(0);
  });

  it("a household with no grocery list gets an honest no_list", async () => {
    const [hh2] = await db
      .insert(household)
      .values({ name: "wp54-nolist", tier: "household", timezone: "UTC" })
      .returning();
    created.push(hh2!.id);
    await expect(addMissingItems(db, hh2!.id, ["2 glazeberries"])).rejects.toSatisfy(
      (e: unknown) => e instanceof GroceryError && e.code === "no_list",
    );
  });

  it("nothing selected (only blanks) is refused without touching the list", async () => {
    await expect(addMissingItems(db, hid, ["   ", ""])).rejects.toSatisfy(
      (e: unknown) => e instanceof GroceryError && e.code === "empty_selection",
    );
  });

  it("tapped lines land parsed; the same food twice in one call adds ONE row (claim-once)", async () => {
    const res = await addMissingItems(db, hid, ["2 glazeberries", "3 glazeberries", "5 moonpears"]);
    expect(res.added).toBe(2);
    expect(res.already).toBe(0);
    const view = await currentGroceryView(db, hid);
    const glaze = view!.groups.flatMap((g) => g.items).filter((i) => i.food === "glazeberries");
    expect(glaze).toHaveLength(1);
    expect(glaze[0]!.qty).toBe(2); // the FIRST tapped line's qty wins
    const moon = view!.groups.flatMap((g) => g.items).find((i) => i.food === "moonpears");
    expect(moon!.aisle).toBe("other"); // unknown foods still get a (honest) home
    // The second "glazeberries" line must not exist as a row anywhere on this list.
    const rows = await db.select().from(groceryItem).where(and(eq(groceryItem.listId, listId), eq(groceryItem.food, "glazeberries")));
    expect(rows).toHaveLength(1);
  });

  it("a food already on the shopping list is not duplicated", async () => {
    const before = await db.select().from(groceryItem).where(and(eq(groceryItem.listId, listId), eq(groceryItem.food, firstFood)));
    const res = await addMissingItems(db, hid, [firstFood]);
    expect(res.added).toBe(0);
    expect(res.already).toBeGreaterThanOrEqual(1);
    const after = await db.select().from(groceryItem).where(and(eq(groceryItem.listId, listId), eq(groceryItem.food, firstFood)));
    expect(after).toHaveLength(before.length);
  });

  it("a line the user had ticked 'we have this' is put back on the list", async () => {
    await setPantryTick(db, hid, firstItemId, true);
    const res = await addMissingItems(db, hid, [firstFood]);
    expect(res.already).toBeGreaterThanOrEqual(1);
    expect(res.restored).toBe(1);
    const [row] = await db.select().from(groceryItem).where(eq(groceryItem.id, firstItemId));
    expect(row!.pantrySkip, "running out mid-recipe overrides the pantry guess").toBe(false);
  });

  it("a purchased row is left alone", async () => {
    await db.update(groceryItem).set({ purchasedAt: new Date(), pantrySkip: true }).where(eq(groceryItem.id, firstItemId));
    const res = await addMissingItems(db, hid, [firstFood]);
    expect(res.restored).toBe(0);
    const [row] = await db.select().from(groceryItem).where(eq(groceryItem.id, firstItemId));
    expect(row!.purchasedAt).not.toBeNull();
    expect(row!.pantrySkip).toBe(true);
    await db.update(groceryItem).set({ purchasedAt: null, pantrySkip: false }).where(eq(groceryItem.id, firstItemId));
  });

  it("one call is capped — the overflow is not inserted", async () => {
    const many = Array.from({ length: MISSING_ITEMS_MAX + 5 }, (_, i) => `1 fakeitem${i} caps`);
    const res = await addMissingItems(db, hid, many);
    expect(res.added).toBe(MISSING_ITEMS_MAX);
    const rows = await db.select().from(groceryItem).where(and(eq(groceryItem.listId, listId), like(groceryItem.food, "fakeitem%")));
    expect(rows).toHaveLength(MISSING_ITEMS_MAX);
  });

  it("the added items are visible on the Groceries tab view", async () => {
    const view = await currentGroceryView(db, hid);
    const foods = view!.groups.flatMap((g) => g.items.map((i) => i.food));
    expect(foods).toContain("glazeberries");
    expect(foods).toContain("fakeitem0 caps");
    // Same version: this is an append to the list the tab already shows, not a re-draft.
    expect(view!.version).toBe(listVersion);
  });
});
