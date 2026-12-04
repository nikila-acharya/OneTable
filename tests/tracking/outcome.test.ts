/**
 * WP-6.1 check-off acceptance (live DB): one-tap outcome with a real undo
 * payload; a skip DRAFTS a reflow for the rest of the day without touching a
 * single slot; the draft applies only after approval, refuses double-apply,
 * honours locks and later marks, and undo restores the week. Bulk day check-off
 * marks breakfast/lunch/snack but never dinner. Household scoping throughout.
 */
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, inArray } from "drizzle-orm";
import { agentAction, agentRun, approval, household, member, planSlot } from "../../db/schema";
import { openDb, type Db } from "../../db/index";
import { eraseHousehold } from "../../src/lib/consent/erase";
import { generateWeekPlan } from "../../src/lib/planning/firstPlan";
import { revertSlotAction, setSlotLock } from "../../src/lib/planning/actions";
import { decideApproval } from "../../src/lib/agents/persistence";
import { ensureStarterLibrary } from "../helpers/ensure-starter-library";
import {
  applyReflowDraft,
  checkoffDay,
  OutcomeError,
  setSlotOutcome,
} from "../../src/lib/tracking/outcome";

const hasDb = Boolean(process.env.DATABASE_URL);
const NO_LECTURE = /miss|fail|should|try harder|oops|sad|guilt|warning|bad/i;

describe.skipIf(!hasDb)("check-off + reflow draft (live DB)", () => {
  let db: Db;
  let sqlc: ReturnType<typeof openDb>["sql"];
  const created: string[] = [];
  let hid = "";
  let otherHid = "";
  let planId = "";
  let dateA = "";
  let lockableId: string | null = null;
  let slotsOnA: Array<{ id: string; mealType: string; recipeId: string | null }> = [];

  beforeAll(async () => {
    if (!process.env.ENCRYPTION_KEY) process.env.ENCRYPTION_KEY = randomBytes(32).toString("base64");
    const opened = openDb();
    db = opened.db;
    sqlc = opened.sql;
    await ensureStarterLibrary(sqlc);
    const [hh] = await db
      .insert(household)
      .values({ name: "wp61", tier: "household", timezone: "UTC" })
      .returning();
    hid = hh!.id;
    created.push(hid);
    const [hh2] = await db
      .insert(household)
      .values({ name: "wp61-other", tier: "household", timezone: "UTC" })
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
    const slots = await db.select().from(planSlot).where(eq(planSlot.planId, planId));
    const byDate = new Map<string, number>();
    for (const s of slots) byDate.set(s.date, (byDate.get(s.date) ?? 0) + 1);
    dateA = [...byDate.entries()].sort((a, b) => b[1] - a[1])[0]![0];
    slotsOnA = slots
      .filter((s) => s.date === dateA)
      .map((s) => ({ id: s.id, mealType: s.mealType, recipeId: s.sharedRecipeId }));
  });

  afterAll(async () => {
    for (const id of created) await eraseHousehold(db, id);
  });

  const slotOutcomes = async (ids: string[]) =>
    db
      .select({ id: planSlot.id, outcome: planSlot.outcome, recipeId: planSlot.sharedRecipeId })
      .from(planSlot)
      .where(inArray(planSlot.id, ids));

  it("one tap marks a meal and logs an undoable A action", async () => {
    const slot = slotsOnA.find((s) => s.mealType === "dinner") ?? slotsOnA[0]!;
    const res = await setSlotOutcome(db, hid, slot.id, "cooked");
    expect(res.actionId).not.toBe("");
    const [after] = await slotOutcomes([slot.id]);
    expect(after!.outcome).toBe("cooked");
    const [row] = await db.select().from(agentAction).where(eq(agentAction.id, res.actionId));
    expect(row!.tool).toBe("record_meal_outcome");
    expect(row!.level).toBe("A");
    expect(row!.undoPayload).toMatchObject({ kind: "slot_outcome", slotId: slot.id, previousOutcome: null });
    expect(String((row!.resultSummary as { summary?: string }).summary)).not.toMatch(NO_LECTURE);
    // idempotent press: same mark again logs nothing
    const again = await setSlotOutcome(db, hid, slot.id, "cooked");
    expect(again.actionId).toBe("");
    // undo restores the mark
    expect(await revertSlotAction(db, hid, res.actionId)).toBe("reverted");
    const [restored] = await slotOutcomes([slot.id]);
    expect(restored!.outcome).toBeNull();
  });

  it("another household's slot reads as not_found and a bad value as unknown_outcome", async () => {
    const slot = slotsOnA[0]!;
    await expect(setSlotOutcome(db, otherHid, slot.id, "cooked")).rejects.toMatchObject({ code: "not_found" });
    await expect(setSlotOutcome(db, hid, slot.id, "burnt")).rejects.toBeInstanceOf(OutcomeError);
  });

  it("a skip DRAFTS a reflow of the rest of the day without touching the week", async () => {
    const dinner = slotsOnA.find((s) => s.mealType === "dinner") ?? slotsOnA[0]!;
    // Lock lunch: the draft for a skipped dinner must cover the rest of the
    // day EXCLUDING locked slots and the skipped meal itself.
    const lunchSlot = slotsOnA.find((s) => s.mealType === "lunch" && s.id !== dinner.id && s.recipeId);
    const lockable = lunchSlot;
    if (lockable) {
      await setSlotLock(db, hid, lockable.id, true);
      lockableId = lockable.id;
    }

    const before = await slotOutcomes(slotsOnA.map((s) => s.id));
    const res = await setSlotOutcome(db, hid, dinner.id, "skipped");
    expect(res.reflowApprovalId).toBeTruthy();

    const after = await slotOutcomes(slotsOnA.map((s) => s.id));
    const sorted = (rs: typeof after) => rs.map((r) => `${r.id}:${r.recipeId}`).sort();
    expect(sorted(after)).toEqual(sorted(before)); // no recipe moved (order-insensitive)

    const [appr] = await db.select().from(approval).where(eq(approval.id, res.reflowApprovalId!));
    expect(appr!.tool).toBe("reflow_week");
    expect(appr!.status).toBe("pending");
    const slots = appr!.proposalJson as { kind?: string; planId?: string; date?: string; slots?: Array<{ slotId: string }> };
    expect(slots.kind).toBe("reflow_day");
    expect(slots.planId).toBe(planId);
    expect(slots.date).toBe(dateA);
    const proposed = (slots.slots ?? []).map((p) => p.slotId);
    expect(proposed.length).toBeGreaterThan(0);
    expect(proposed).not.toContain(dinner.id);
    if (lockable) expect(proposed).not.toContain(lockable.id);
  });

  it("apply needs an approval, applies once, honours locks/marks, and is undoable", async () => {
    // Fresh draft: clear the previous skip mark, then skip breakfast. The only
    // eligible reflow target left that day is dinner (lunch stays locked).
    const dinner = slotsOnA.find((s) => s.mealType === "dinner") ?? slotsOnA[0]!;
    const breakfast = slotsOnA.find((s) => s.mealType === "breakfast") ?? slotsOnA[2] ?? slotsOnA[0]!;
    await db.update(planSlot).set({ outcome: null }).where(eq(planSlot.id, dinner.id));
    const draft = await setSlotOutcome(db, hid, breakfast.id, "skipped");
    const approvalId = draft.reflowApprovalId;
    expect(approvalId).toBeTruthy();

    // pending: refusing
    await expect(applyReflowDraft(db, hid, approvalId!)).rejects.toMatchObject({ code: "not_approved" });
    // foreign household: not_found
    await expect(applyReflowDraft(db, otherHid, approvalId!)).rejects.toMatchObject({ code: "not_found" });

    expect(await decideApproval(db, hid, approvalId!, "approve")).toBe("approved");
    const [appr] = await db.select().from(approval).where(eq(approval.id, approvalId!));
    const proposed = (appr!.proposalJson as { slots: Array<{ slotId: string; toRecipeId: string; fromRecipeId: string }> }).slots;
    const proposedIds = proposed.map((p) => p.slotId);
    expect(proposedIds).toContain(dinner.id);
    expect(proposedIds).not.toContain(breakfast.id);
    if (lockableId) expect(proposedIds).not.toContain(lockableId); // locked stays untouched

    const applied = await applyReflowDraft(db, hid, approvalId!);
    expect(applied.changed).toBeGreaterThan(0);
    const rows = await slotOutcomes(proposed.map((p) => p.slotId));
    const byId = new Map(rows.map((r) => [r.id, r]));
    for (const p of proposed) {
      expect(byId.get(p.slotId)!.recipeId).toBe(p.toRecipeId);
    }
    // double-apply is refused
    await expect(applyReflowDraft(db, hid, approvalId!)).rejects.toMatchObject({ code: "already_applied" });
    // undo restores every moved slot
    expect(await revertSlotAction(db, hid, applied.actionId)).toBe("reverted");
    const undone = await slotOutcomes(proposed.map((p) => p.slotId));
    const undoneById = new Map(undone.map((r) => [r.id, r]));
    for (const p of proposed) {
      const orig = slotsOnA.find((s) => s.id === p.slotId)!;
      expect(undoneById.get(p.slotId)!.recipeId).toBe(orig.recipeId);
    }
  });

  it("bulk day check-off marks breakfast/lunch/snack, never dinner, as one undoable action", async () => {
    // clear any marks from earlier cases on this day
    await db.update(planSlot).set({ outcome: null }).where(and(eq(planSlot.date, dateA), eq(planSlot.planId, planId)));
    const res = await checkoffDay(db, hid, planId, dateA);
    expect(res.actionId).not.toBe("");
    const rows = await slotOutcomes(slotsOnA.map((s) => s.id));
    const byId = new Map(rows.map((r) => [r.id, r]));
    for (const s of slotsOnA) {
      const outcome = byId.get(s.id)!.outcome;
      if (s.mealType === "dinner") expect(outcome).toBeNull();
      else expect(outcome).toBe("cooked");
    }
    // second press: nothing left, nothing logged
    const again = await checkoffDay(db, hid, planId, dateA);
    expect(again.actionId).toBe("");
    // one undo rolls the whole day back
    expect(await revertSlotAction(db, hid, res.actionId)).toBe("reverted");
    const after = await slotOutcomes(slotsOnA.map((s) => s.id));
    expect(after.every((r) => r.outcome === null)).toBe(true);
  });

  it("the planner run behind an action belongs to the household", async () => {
    const res = await setSlotOutcome(db, hid, slotsOnA[0]!.id, "eaten_out");
    const [action] = await db.select().from(agentAction).where(eq(agentAction.id, res.actionId));
    const [run] = await db.select().from(agentRun).where(eq(agentRun.id, action!.runId));
    expect(run!.householdId).toBe(hid);
    await revertSlotAction(db, hid, res.actionId);
  });
});
