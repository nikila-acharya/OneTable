/**
 * R3 slice C1 (live DB) — WP-4.9 / AG02: the scheduled weekly planning cycle
 * and its trigger scan. One disposable @onetable.test household per group,
 * erased in afterAll (PV03 seam). What this pins:
 *  - the due/anti-duplicate guards (paused, window, cooldown) run BEFORE any
 *    write — a not-due scan creates no run at all;
 *  - the cycle is Reviewer → draft_plan → accept_plan card, effects through
 *    the SAME registry chat uses (so the action log shows an A draft_plan and
 *    a P accept card under one scheduled agent_run);
 *  - the drafted week is the one AFTER the occurrence (Monday clock), the
 *    exact behavior the shift comment in weekly-cycle.ts argues for;
 *  - the Guardian's output verdict is persisted for the cycle's text.
 */
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import {
  agentRun,
  approval as approvalTable,
  guardianDecision,
  household,
  plan as planTable,
} from "../../db/schema";
import { openDb, type Db } from "../../db/index";
import { eraseHousehold } from "../../src/lib/consent/erase";
import { ensureStarterLibrary } from "../helpers/ensure-starter-library";
import { createMember } from "../../src/lib/members/service";
import {
  DUE_WINDOW_MS,
  RUN_COOLDOWN_MS,
  listDueHouseholds,
  runWeeklyPlanningCycle,
} from "../../src/lib/agents/weekly-cycle";

const hasDb = Boolean(process.env.DATABASE_URL);

/** Sunday 2026-12-13, 16:00 UTC — 7h after an UTC household's 09:00 Sunday. */
const SUNDAY_PM = () => new Date("2026-12-13T16:00:00Z");

describe.skipIf(!hasDb)("R3 slice C1: weekly planning cycle (live DB)", () => {
  let db: Db;
  let hid = "";

  beforeAll(async () => {
    const opened = openDb();
    db = opened.db;
    await ensureStarterLibrary(opened.sql);
    const [hh] = await db
      .insert(household)
      .values({ name: `r3c1-cycle-${randomBytes(4).toString("hex")}`, timezone: "UTC" })
      .returning();
    hid = hh!.id;
    // One adult, standard diet, no health rows — enough for the planner
    // (pool safety is the same gate every plan passes).
    await createMember(
      db,
      hid,
      { name: "Rae", birthYm: "1990-05", sex: "female", activityLevel: "moderate" },
      SUNDAY_PM(),
    );
  });

  afterAll(async () => {
    if (hid) await eraseHousehold(db, hid);
  });

  it("not_due before the occurrence: no run, no plan, nothing at all", async () => {
    // Wednesday, 75h after the last Sunday: outside the 48h due window.
    const res = await runWeeklyPlanningCycle(db, hid, { now: () => new Date("2026-12-16T12:00:00Z") });
    expect(res.code).toBe("not_due");
    const runs = await db.select().from(agentRun).where(eq(agentRun.householdId, hid));
    expect(runs.length).toBe(0);
  });

  it("the due cycle: reviewer leg, next-week draft, accept card, guardian record", async () => {
    const res = await runWeeklyPlanningCycle(db, hid, { now: SUNDAY_PM });
    expect(res.code).toBe("ran");
    expect(res.occurrenceDate).toBe("2026-12-13");
    expect(res.runId).toBeTruthy();
    expect(res.created).toBe(true);
    // The Monday clock: draft targets the week AFTER the occurrence.
    expect(res.weekStart).toBe("2026-12-14");
    expect(res.approvalId).toBeTruthy();

    // One scheduled coordinator run keyed by the occurrence.
    const [run] = await db.select().from(agentRun).where(eq(agentRun.id, res.runId!));
    expect(run!.mode).toBe("scheduled");
    expect(run!.agent).toBe("coordinator");
    expect(run!.triggerRef).toBe("weekly-plan:2026-12-13");
    expect(run!.status).toBe("completed");

    // A real draft plan for that week exists.
    const [p] = await db.select().from(planTable).where(eq(planTable.id, res.planId!));
    expect(p!.status).toBe("draft");
    expect(String(p!.weekStart).slice(0, 10)).toBe("2026-12-14");

    // The card: a PENDING accept_plan approval bound to the scheduled run —
    // PRD 7.1 "Next week is ready for review in the approval inbox".
    const [appr] = await db.select().from(approvalTable).where(eq(approvalTable.id, res.approvalId!));
    expect(appr!.tool).toBe("accept_plan");
    expect(appr!.status).toBe("pending");
    expect(appr!.runId).toBe(res.runId);

    // Guardian screened the cycle's outgoing text; verdict persisted (7.3).
    const gd = await db
      .select()
      .from(guardianDecision)
      .where(and(eq(guardianDecision.runId, res.runId!), eq(guardianDecision.stage, "output")));
    expect(gd.length).toBe(1);
    expect(gd[0]!.verdict).toBe("pass");
  });

  it("idempotent: a second scan in the cooldown reports already_ran, not a second draft", async () => {
    const before = (await db.select().from(planTable).where(eq(planTable.householdId, hid))).length;
    const res = await runWeeklyPlanningCycle(db, hid, { now: () => new Date(SUNDAY_PM().getTime() + 20 * 3600e3) });
    expect(res.code).toBe("already_ran");
    const after = (await db.select().from(planTable).where(eq(planTable.householdId, hid))).length;
    expect(after).toBe(before);
    // Cooldown really is what binds (same wall clock, no guard → would run).
    expect(20 * 3600e3).toBeLessThan(RUN_COOLDOWN_MS);
  });

  it("agent_paused beats everything: no run while the household is paused", async () => {
    await db.update(household).set({ agentPaused: true }).where(eq(household.id, hid));
    const res = await runWeeklyPlanningCycle(db, hid, { now: SUNDAY_PM });
    expect(res.code).toBe("agent_paused");
    expect(res.runId).toBeNull();
    await db.update(household).set({ agentPaused: false }).where(eq(household.id, hid));
  });

  it("the scan lists this household as due and reports its timezone", async () => {
    const due = await listDueHouseholds(db, { now: SUNDAY_PM });
    const mine = due.find((d) => d.householdId === hid);
    expect(mine).toBeTruthy();
    expect(mine!.timezone).toBe("UTC");
    expect(mine!.occurrenceDate).toBe("2026-12-13");
    // every listed household is genuinely inside the window
    for (const d of due) {
      expect(Date.parse("2026-12-13T16:00:00Z") - Date.parse(`${d.occurrenceDate}T09:00:00Z`)).toBeLessThanOrEqual(DUE_WINDOW_MS);
    }
  });

  it("planner refusal is a blocked run with the honest code, not a crash", async () => {
    const [hh] = await db
      .insert(household)
      .values({ name: `r3c1-empty-${randomBytes(3).toString("hex")}`, timezone: "UTC" })
      .returning();
    // No members at all → generateWeekPlan refuses no_members.
    const res = await runWeeklyPlanningCycle(db, hh!.id, { now: SUNDAY_PM });
    expect(res.code).toBe("planner_refused");
    expect(res.refuseCode).toBe("no_members");
    const [run] = await db.select().from(agentRun).where(eq(agentRun.id, res.runId!));
    expect(run!.status).toBe("blocked");
    await eraseHousehold(db, hh!.id);
  });

  it("a drafted week is approuvable through the live inbox replay (cycle → accept → plan)", async () => {
    const [appr] = await db
      .select()
      .from(approvalTable)
      .where(and(eq(approvalTable.householdId, hid), eq(approvalTable.tool, "accept_plan")));
    expect(appr).toBeTruthy();
    // Approve as the inbox decision route would, then replay through the
    // registry (applyApprovedProposal) — the R1 hash-bound apply path.
    await db.update(approvalTable).set({ status: "approved", decidedAt: new Date() }).where(eq(approvalTable.id, appr!.id));
    const { applyApprovedProposal } = await import("../../src/lib/agents/team");
    const applied = await applyApprovedProposal(db, hid, appr!.id, SUNDAY_PM);
    expect(applied.tool).toBe("accept_plan");
    const [p] = await db.select().from(planTable).where(eq(planTable.id, applied.result.planId as string));
    expect(p!.status).toBe("accepted");
  });
});
