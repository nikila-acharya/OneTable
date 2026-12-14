/**
 * R3 slice C1 (live DB) — WP-4.6's last roster legs: propose_swap (A) and
 * reflow_week (A) through the SAME registry chat uses, then the same apply
 * seams the Inbox uses. Disposable households @onetable.test only; everything
 * is erased in afterAll. Pinned behaviors:
 *  - a swap goes through the UI's own services (pool-safe, undoable, action
 *    logged twice: registry audit row + service undo row) and undo restores;
 *  - slot resolution refuses to guess (no_slot_on_day, ambiguous_slot);
 *  - a reflow draft changes NOTHING on the plan — it is a pending approval
 *    card the existing decision/apply path understands; double-apply refuses.
 */
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, isNull } from "drizzle-orm";
import {
  agentAction,
  approval as approvalTable,
  household,
  plan as planTable,
  planSlot,
  recipe as recipeTable,
} from "../../db/schema";
import { openDb, type Db } from "../../db/index";
import { eraseHousehold } from "../../src/lib/consent/erase";
import { ensureStarterLibrary } from "../helpers/ensure-starter-library";
import { createMember } from "../../src/lib/members/service";
import { buildTeamRegistry, createTeamDelegate, applyApprovedProposal } from "../../src/lib/agents/team";
import { startRun } from "../../src/lib/agents/persistence";
import { generateWeekPlan } from "../../src/lib/planning/firstPlan";
import { approvePlan, revertSlotAction } from "../../src/lib/planning/actions";
import { applyReflowDraft, OutcomeError } from "../../src/lib/tracking/outcome";
import type { SpecialistTask, SpecialistOutput } from "../../src/agent/coordinator";
import type { DelegationResult } from "../../src/agent/runtime";

const hasDb = Boolean(process.env.DATABASE_URL);
const NOW = () => new Date("2026-12-13T16:00:00Z");

const outSummary = (r: DelegationResult): string =>
  String(((r.output ?? {}) as SpecialistOutput).summary ?? "");

describe.skipIf(!hasDb)("R3 slice C1: swap + reflow registry tools (live DB)", () => {
  let db: Db;
  let hid = "";
  let runId = "";
  let dinnerDate = "";
  let dinnerSlotId = "";
  let firstDinnerRecipe = "";
  let dayWithTwoSlots = ""; // breakfast+lunch only → ambiguous without a meal word
  let emptyFutureDate = ""; // no plan covers it

  beforeAll(async () => {
    const opened = openDb();
    db = opened.db;
    await ensureStarterLibrary(opened.sql);
    const [hh] = await db
      .insert(household)
      .values({ name: `r3c1-swap-${randomBytes(4).toString("hex")}`, timezone: "UTC" })
      .returning();
    hid = hh!.id;
    await createMember(db, hid, { name: "Iris", birthYm: "1988-04", sex: "male", activityLevel: "moderate" }, NOW());
    runId = await startRun(db, { householdId: hid, agent: "coordinator", mode: "conversational", triggerRef: "r3c1-test" });

    // A real M3 week draft, then accepted — the exact state a swap happens on.
    const week = await generateWeekPlan(db, hid, NOW());
    await approvePlan(db, hid, week.planId);
    const slots = await db.select().from(planSlot).where(eq(planSlot.planId, week.planId));
    const dinner = slots.find((s) => s.mealType === "dinner" && s.sharedRecipeId);
    expect(dinner).toBeTruthy();
    dinnerDate = String(dinner!.date).slice(0, 10);
    dinnerSlotId = dinner!.id;
    firstDinnerRecipe = dinner!.sharedRecipeId as string;
    emptyFutureDate = "2099-03-05"; // no plan will ever cover this in tests

    // A second plan with only breakfast+lunch on one date, for ambiguity.
    const [p2] = await db
      .insert(planTable)
      .values({ householdId: hid, weekStart: "2098-06-01", seed: 7, status: "accepted" })
      .returning();
    const [r1, r2] = await db
      .select({ id: recipeTable.id })
      .from(recipeTable)
      .where(eq(recipeTable.householdId, hid))
      .limit(2);
    // The starter library is shared, not household-owned: household-less rows.
    let ids = [r1?.id, r2?.id].filter(Boolean) as string[];
    if (ids.length < 2) {
      const shared = await db.select({ id: recipeTable.id }).from(recipeTable).where(isNull(recipeTable.householdId)).limit(2);
      ids = [...new Set([...ids, ...shared.map((s) => s.id)])].slice(0, 2);
    }
    dayWithTwoSlots = "2098-06-04";
    await db.insert(planSlot).values([
      { planId: p2!.id, date: dayWithTwoSlots, mealType: "breakfast", sharedRecipeId: ids[0] ?? null },
      { planId: p2!.id, date: dayWithTwoSlots, mealType: "lunch", sharedRecipeId: ids[1] ?? ids[0] ?? null },
    ]);
  });

  afterAll(async () => {
    if (hid) await eraseHousehold(db, hid);
  });

  const registry = () => buildTeamRegistry(db, NOW);
  const call = () => ({ runId, householdId: hid });

  it("propose_swap swaps the dinner, is pool-safe, logged and undoable (A semantics)", async () => {
    const outcome = await registry().call("planner", "propose_swap", { date: dinnerDate, mealType: "dinner" }, call());
    expect(outcome.ok).toBe(true);
    if (!outcome.ok || outcome.outcome !== "executed") return;
    const res = outcome.result as Record<string, unknown>;
    expect(res.ok).toBe(true);
    expect(String(res.to)).not.toBe(firstDinnerRecipe);
    expect(String(res.toTitle).length).toBeGreaterThan(0);

    const [slot] = await db.select().from(planSlot).where(eq(planSlot.id, dinnerSlotId));
    expect(slot!.sharedRecipeId).toBe(res.to);

    // Two audit rows, both expected: the registry's A-level row under THIS run
    // (undo payload for the inbox) and the service's own undo row.
    const rows = await db.select().from(agentAction).where(eq(agentAction.runId, runId));
    const registryRow = rows.find((r) => r.tool === "propose_swap");
    expect(registryRow).toBeTruthy();
    expect(registryRow!.level).toBe("A");
    expect((registryRow!.undoPayload as Record<string, unknown>).kind).toBe("slot_recipe");
    expect((registryRow!.undoPayload as Record<string, unknown>).previousRecipeId).toBe(firstDinnerRecipe);

    // Undo through the same service the UI uses.
    const reverted = await revertSlotAction(db, hid, String(res.actionId));
    expect(reverted).toBe("reverted");
    const [back] = await db.select().from(planSlot).where(eq(planSlot.id, dinnerSlotId));
    expect(back!.sharedRecipeId).toBe(firstDinnerRecipe);
  });

  it("propose_swap without a meal word prefers dinner; empty day and ambiguity refuse instead of guessing", async () => {
    const dinnerPrefer = await registry().call("planner", "propose_swap", { date: dinnerDate }, call());
    expect(dinnerPrefer.ok).toBe(true);
    if (dinnerPrefer.ok && dinnerPrefer.outcome === "executed") {
      // restore for the next assertions
      const res = dinnerPrefer.result as Record<string, unknown>;
      await revertSlotAction(db, hid, String(res.actionId));
      expect(res.mealType).toBe("dinner");
    }
    const empty = await registry().call("planner", "propose_swap", { date: emptyFutureDate }, call());
    expect(empty.ok && empty.outcome === "executed" ? (empty.result as Record<string, unknown>).code : "").toBe("no_slot_on_day");
    const amb = await registry().call("planner", "propose_swap", { date: dayWithTwoSlots }, call());
    expect(amb.ok && amb.outcome === "executed" ? (amb.result as Record<string, unknown>).code : "").toBe("ambiguous_slot");
  });

  it("reflow_week writes only a PENDING card — the plan is untouched until apply", async () => {
    const before = await db.select().from(planSlot).where(eq(planSlot.date, dinnerDate));
    const outcome = await registry().call("planner", "reflow_week", { date: dinnerDate }, call());
    expect(outcome.ok).toBe(true);
    if (!outcome.ok || outcome.outcome !== "executed") return;
    const res = outcome.result as Record<string, unknown>;
    expect(res.ok).toBe(true);
    expect(Number(res.changed)).toBeGreaterThanOrEqual(1);
    const approvalId = String(res.approvalId);

    const [appr] = await db.select().from(approvalTable).where(eq(approvalTable.id, approvalId));
    expect(appr!.tool).toBe("reflow_week");
    expect(appr!.status).toBe("pending");
    expect(appr!.runId).toBe(runId);
    expect((appr!.proposalJson as Record<string, unknown>).kind).toBe("reflow_day");

    const after = await db.select().from(planSlot).where(eq(planSlot.date, dinnerDate));
    expect(after.map((s) => s.sharedRecipeId)).toEqual(before.map((s) => s.sharedRecipeId));

    // The registry's generic apply must refuse (own service flow), and the
    // dedicated reflow apply must then work — the exact route fallthrough.
    await db.update(approvalTable).set({ status: "approved", decidedAt: new Date() }).where(eq(approvalTable.id, approvalId));
    await expect(applyApprovedProposal(db, hid, approvalId, NOW)).rejects.toMatchObject({ code: "apply_not_supported" });
    const applied = await applyReflowDraft(db, hid, approvalId);
    expect(applied.changed).toBeGreaterThanOrEqual(1);
    await expect(applyReflowDraft(db, hid, approvalId)).rejects.toBeInstanceOf(OutcomeError);
  });

  it("chat routing: swap/reflow words reach the tools; no day word → 'which_day'", async () => {
    const delegate = createTeamDelegate(db, { householdId: hid, runId, now: NOW });
    const task = (description: string): SpecialistTask => ({ agent: "planner", description, inputs: {} });

    // The delegate resolves day words against the household's REAL today
    // (householdToday), so an unreachable weekday simply means the seeded
    // week doesn't cover that date — no_slot_on_day. The failure mode this
    // pins is the OLD refusal or a silent fall-through to draft_plan.
    const swap = await delegate(task("swap thursday dinner"));
    expect(swap.error).not.toBe("which_day");
    expect(swap.error).not.toBe("swap_and_reflow_run_from_the_plan_tab");
    expect(swap.error).not.toBe("draft_refused"); // it must NOT fall through to draft_plan
    if (swap.success) expect(outSummary(swap)).toMatch(/Swapped dinner/);
    else expect(["no_slot_on_day", "ambiguous_slot", "no_alternates", "recipe_not_pool_safe", "slot_locked", "tool_refused"]).toContain(swap.error);

    const reflow = await delegate(task("reflow thursday please"));
    expect(reflow.error).not.toBe("which_day");
    if (reflow.success) expect(outSummary(reflow)).toMatch(/approve or decline the card/i);
    else expect(["not_found", "empty_day", "tool_refused"]).toContain(reflow.error);

    const vague = await delegate(task("swap the pasta for something lighter"));
    expect(vague.success).toBe(false);
    expect(vague.error).toBe("which_day");
  });

  it("a denied off-roster call is still logged (registry audit invariant, slice C1 tools)", async () => {
    const outcome = await registry().call("grocery", "propose_swap", { date: dinnerDate }, call());
    expect(outcome.ok).toBe(false);
    expect(outcome.ok ? "" : outcome.error).toBe("no_such_tool");
    const rows = await db.select().from(agentAction).where(eq(agentAction.runId, runId));
    expect(rows.some((r) => r.tool === "propose_swap" && r.inputsSummary.ok === false)).toBe(true);
  });
});
