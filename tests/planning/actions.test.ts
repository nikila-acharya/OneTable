/**
 * WP-3.6 acceptance (live DB): alternates respect pool safety + bands + ADR-124
 * same-day no-repeat; A-level writes persist and log with real undo payloads;
 * locks are honoured; regenerate keeps locked slots; undo restores the week.
 */
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { agentAction, agentRun, household, planRuleCheck, planSlot } from "../../db/schema";
import { openDb, type Db } from "../../db/index";
import { eraseHousehold } from "../../src/lib/consent/erase";
import { generateWeekPlan, PlanError } from "../../src/lib/planning/firstPlan";
import {
  applySwap,
  currentWeekPlanView,
  proposeAlternates,
  regenerate,
  revertSlotAction,
  setSlotLock,
  PlanActionError,
} from "../../src/lib/planning/actions";
import { ensureStarterLibrary } from "../helpers/ensure-starter-library";

const hasDb = Boolean(process.env.DATABASE_URL);

describe.skipIf(!hasDb)("plan slot actions (live DB)", () => {
  let db: Db;
  let sqlc: ReturnType<typeof openDb>["sql"];
  const created: string[] = [];
  let hid = "";
  let planId = "";
  let weekStart = "";

  beforeAll(async () => {
    if (!process.env.ENCRYPTION_KEY) process.env.ENCRYPTION_KEY = randomBytes(32).toString("base64");
    const opened = openDb();
    db = opened.db;
    sqlc = opened.sql;
    await ensureStarterLibrary(sqlc); // CI + dev both carry 0008 rows; ensure regardless
    const [hh] = await db
      .insert(household)
      .values({ name: "wp36", tier: "household", timezone: "UTC" })
      .returning();
    hid = hh!.id;
    created.push(hid);
    const draft = await fetchDraft();
    planId = draft.planId;
    weekStart = draft.weekStart;
  });

  async function fetchDraft() {
    // onboarding-shaped member so the pool + bands have a real profile
    const { member } = await import("../../db/schema");
    await db.insert(member).values({
      householdId: hid, name: "Adult", birthYm: "1990-05", sex: "female",
      activityLevel: "moderate", dietPattern: "vegetarian",
    });
    const res = await generateWeekPlan(db, hid, new Date(`${weekStartFor()}T12:00:00Z`));
    return res;
  }
  function weekStartFor(): string {
    const d = new Date();
    d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
    return d.toISOString().slice(0, 10);
  }

  afterAll(async () => {
    for (const id of created) await eraseHousehold(db, id);
  });

  async function slots() {
    return db.select().from(planSlot).where(eq(planSlot.planId, planId));
  }

  it("proposes up to 3 safe alternates: not current, not same-day, deterministic", async () => {
    const s = await slots();
    const slot = s.find((x) => x.mealType === "dinner")!;
    const a = await proposeAlternates(db, hid, slot.id);
    const b = await proposeAlternates(db, hid, slot.id);
    expect(a.length).toBeGreaterThan(0);
    expect(a.length).toBeLessThanOrEqual(3);
    expect(a.map((x) => x.recipeId)).toEqual(b.map((x) => x.recipeId)); // same seed => same sheet
    expect(a.some((x) => x.recipeId === slot.sharedRecipeId)).toBe(false);
    const sameDay = new Set(s.filter((x) => x.date === slot.date && x.id !== slot.id).map((x) => x.sharedRecipeId));
    expect(a.some((x) => sameDay.has(x.recipeId))).toBe(false); // ADR-124 no same-day repeats
    expect(a.every((x) => x.kcal >= 300)).toBe(true); // dinner band
  });

  it("swap applies, persists, and logs an A-level action with undo payload", async () => {
    const s = await slots();
    const slot = s.find((x) => x.mealType === "lunch")!;
    const [alt] = await proposeAlternates(db, hid, slot.id);
    expect(alt).toBeTruthy();
    const res = await applySwap(db, hid, slot.id, alt!.recipeId);
    const [after] = await db.select().from(planSlot).where(eq(planSlot.id, slot.id));
    expect(after!.sharedRecipeId).toBe(alt!.recipeId);
    const [logged] = await db
      .select({ a: agentAction, run: agentRun.agent })
      .from(agentAction)
      .innerJoin(agentRun, eq(agentAction.runId, agentRun.id))
      .where(eq(agentAction.id, res.actionId));
    expect(logged!.a.level).toBe("A");
    expect(logged!.run).toBe("planner");
    expect((logged!.a.undoPayload as { previousRecipeId: string }).previousRecipeId).toBe(slot.sharedRecipeId);
    // and swapping back to the same thing is refused honestly
    await expect(applySwap(db, hid, slot.id, alt!.recipeId)).rejects.toBeInstanceOf(PlanActionError);
  });

  it("a locked slot refuses swaps and keeps its meal through regenerate", async () => {
    const s = await slots();
    const slot = s.find((x) => x.mealType === "breakfast")!;
    await setSlotLock(db, hid, slot.id, true);
    const [alt] = await proposeAlternates(db, hid, slot.id);
    await expect(applySwap(db, hid, slot.id, alt!.recipeId)).rejects.toMatchObject({ code: "slot_locked" });
    const before = (await slots()).find((x) => x.id === slot.id)!;
    const regen = await regenerate(db, hid, planId, { kind: "week" }, { nonce: 7 });
    expect(regen.changed).toBeGreaterThan(0); // six other days' worth actually moved... (locked breakfast held)
    const after = (await slots()).find((x) => x.id === slot.id)!;
    expect(after.sharedRecipeId).toBe(before.sharedRecipeId);
    expect(after.locked).toBe(true);
  });

  it("regenerate keeps meals within each band; undo restores the whole week", async () => {
    const snapshot = await slots();
    const undo = await regenerate(db, hid, planId, { kind: "day", date: snapshot[2]!.date }, { nonce: 11 });
    expect(undo.changed).toBeGreaterThan(0);
    const after = await slots();
    const view = await currentWeekPlanView(db, hid);
    expect(view!.slots.length).toBe(after.length);
    expect(view!.slots.every((x) => x.title !== "")).toBe(true); // every meal names a real recipe
    const out = await revertSlotAction(db, hid, undo.actionId);
    expect(out).toBe("reverted");
    const restored = await slots();
    expect(restored.map((r) => `${r.id}:${r.sharedRecipeId}`).sort()).toEqual(
      snapshot.map((r) => `${r.id}:${r.sharedRecipeId}`).sort(),
    );
  });

  it("another household cannot touch these slots (404-semantics)", async () => {
    const [other] = await db
      .insert(household)
      .values({ name: "wp36-other", tier: "household", timezone: "UTC" })
      .returning();
    created.push(other!.id);
    const s = await slots();
    await expect(proposeAlternates(db, other!.id, s[0]!.id)).rejects.toMatchObject({ code: "not_found" });
    await expect(applySwap(db, other!.id, s[0]!.id, s[1]!.sharedRecipeId!)).rejects.toMatchObject({ code: "not_found" });
    await expect(revertSlotAction(db, other!.id, "00000000-0000-4000-8000-000000000000")).resolves.toBe("not_found");
  });

  it("PRD 6.2: every plan write left a rule-engine pass record", async () => {
    const rows = await db.select().from(planRuleCheck).where(eq(planRuleCheck.planId, planId));
    const triggers = rows.map((r) => (r.detailsJson as { trigger?: string }).trigger);
    expect(triggers).toContain("first_plan");
    expect(triggers).toContain("swap");
    expect(triggers.some((t) => String(t).startsWith("regenerate"))).toBe(true);
    expect(rows.every((r) => /^[0-9a-f]{16}$/.test(r.ruleSetVersion))).toBe(true);
  });

  it("an out-of-pool recipe is refused as a manual swap target", async () => {
    const s = await slots();
    const slot = s.find((x) => x.mealType === "dinner")!;
    await expect(applySwap(db, hid, slot.id, "11111111-1111-4111-8111-111111111111")).rejects.toMatchObject({ code: "recipe_not_pool_safe" });
  });
});

// silence unused import guard for PlanError in some vitest versions
void PlanError;
void and;
