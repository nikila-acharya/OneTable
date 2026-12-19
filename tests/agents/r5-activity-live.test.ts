/**
 * R5 slice E2 (WP-6.3/WP-6.4) — agent 6 end to end against Postgres:
 * EX01 goal cards (two-phase, band validation), EX02 check-ins (A tool +
 * exact-state undo + AG06 demotion), HT01 word-for-word tips, HT02 hide-only
 * pool filter, the deterministic delegate, and the E1 check-in nudge closing
 * the loop. Disposable @onetable.test households, all erased in afterAll via
 * the PV03 seam (zero leftover activity rows asserted).
 */
import { beforeAll, afterAll, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { openDb } from "../../db/index";
import {
  activityCheckin,
  activityGoal,
  agentAction,
  approval as approvalTable,
  household,
  member,
  nudge,
  tip,
} from "../../db/schema";
import { eraseHousehold } from "../../src/lib/consent/erase";
import { applyApprovedProposal, buildTeamRegistry, createTeamDelegate } from "../../src/lib/agents/team";
import { decideApproval, listActions, startRun, undoAction } from "../../src/lib/agents/persistence";
import { runNudgeScan, weekStartOf } from "../../src/lib/agents/nudges";
import { householdActivityState, loadActivityGuidelines } from "../../src/lib/activity/service";
import { listTips } from "../../src/lib/activity/tips";
import type { Db } from "../../src/lib/db";

const RUN_TAG = randomBytes(3).toString("hex");
const hasDb = !!process.env.DATABASE_URL;
const AT = new Date("2026-12-19T15:00:00Z"); // Saturday 10:00 EST

/** DelegationResult.output is a loose record; read the agent's reply text. */
function summaryOf(r: { output?: unknown }): string {
  return String((r.output as { summary?: string } | undefined)?.summary ?? "");
}

describe.skipIf(!hasDb)("activity & tips (live DB, WP-6.3/6.4)", { timeout: 90_000 }, () => {
  let db: Db;
  const created: string[] = [];

  async function mkHousehold(name: string, tz: string): Promise<string> {
    const [hh] = await db
      .insert(household)
      .values({ name: `${name}-${RUN_TAG}@onetable.test`, tier: "household", timezone: tz, agentPaused: false })
      .returning();
    created.push(hh!.id);
    return hh!.id;
  }

  async function mkMember(hid: string, name: string, birthYm: string): Promise<string> {
    const [m] = await db
      .insert(member)
      .values({ householdId: hid, name, birthYm, sex: "female", activityLevel: "moderate", isChild: Number(birthYm.slice(0, 4)) >= 2009 })
      .returning();
    return m!.id;
  }

  beforeAll(async () => {
    if (!process.env.ENCRYPTION_KEY) process.env.ENCRYPTION_KEY = randomBytes(32).toString("base64");
    const opened = openDb();
    db = opened.db;
  });

  afterAll(async () => {
    const eraseFails: string[] = [];
    for (const id of created) {
      try {
        await eraseHousehold(db, id);
      } catch (e) {
        eraseFails.push(`${id}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    const left = await db
      .select({ id: household.id })
      .from(household)
      .where(inArray(household.id, created));
    expect(eraseFails).toEqual([]);
    expect(left).toHaveLength(0);
    if (created.length) {
      const orphanGoals = await db
        .select({ id: activityGoal.id })
        .from(activityGoal)
        .where(inArray(activityGoal.memberId, db.select({ id: member.id }).from(member).where(inArray(member.householdId, created))));
      const orphanCks = await db
        .select({ id: activityCheckin.id })
        .from(activityCheckin)
        .where(inArray(activityCheckin.memberId, db.select({ id: member.id }).from(member).where(inArray(member.householdId, created))));
      expect(orphanGoals).toHaveLength(0);
      expect(orphanCks).toHaveLength(0);
    }
  });

  it("0016 landed: the clinical tip seed is real (EX02 enum values are exercised by every check-in test below)", async () => {
    const tips = await db.select({ id: tip.id }).from(tip).where(eq(tip.origin, "clinical"));
    expect(tips.length).toBeGreaterThanOrEqual(10);
    const cols = await db.select().from(activityGoal).limit(1);
    void cols; // selects the new columns; a missing 0016 would fail the query
  });

  it("set_activity_goal is P: card first, zero rows before approval, goal lands on apply", async () => {
    const h = await mkHousehold("e2-goal", "America/New_York");
    const rae = await mkMember(h, "Rae", "1990-05");
    const runId = await startRun(db, { householdId: h, agent: "activity", mode: "conversational", triggerRef: "test:goal" });
    const registry = buildTeamRegistry(db, () => AT);
    const before = await db.select().from(activityGoal);
    const out = await registry.call(
      "activity",
      "set_activity_goal",
      { member_id: rae, band: "adult", minutes_per_week: 200, strength_days: 3 },
      { householdId: h, runId },
    );
    if (!(out.ok && out.outcome === "approval_requested")) throw new Error(`expected a card, got ${JSON.stringify(out)}`);
    const mid = await db.select().from(activityGoal);
    expect(mid).toHaveLength(before.length); // no write happened
    const [row] = await db.select().from(approvalTable).where(eq(approvalTable.id, out.approvalId));
    expect(row?.status).toBe("pending");
    expect(row?.tool).toBe("set_activity_goal");

    await decideApproval(db, h, out.approvalId, "approve");
    const applied = await applyApprovedProposal(db, h, out.approvalId, () => AT);
    expect((applied.result as Record<string, unknown>).ok).toBe(true);
    const goals = await db
      .select()
      .from(activityGoal)
      .where(and(eq(activityGoal.memberId, rae), eq(activityGoal.weekStart, weekStartOf(AT, "America/New_York"))));
    expect(goals).toHaveLength(1);
    expect(goals[0]!.minutesTarget).toBe(200);
    expect(goals[0]!.strengthDays).toBe(3);
    expect(goals[0]!.targetSessions).toBe(3); // the M1 column mirrors the HHS strengthening days
  });

  it("out-of-band targets are refused at APPLY time — a poisoned card never lands a row", async () => {
    const h = await mkHousehold("e2-band", "UTC");
    const tom = await mkMember(h, "Tom", "1988-01");
    const runId = await startRun(db, { householdId: h, agent: "activity", mode: "conversational", triggerRef: "test:band" });
    const registry = buildTeamRegistry(db, () => AT);
    // The card flow happily proposes 40 minutes (numbers are only judged when
    // written); approving it must NOT bypass the service band check on replay.
    const out = await registry.call(
      "activity",
      "set_activity_goal",
      { member_id: tom, band: "adult", minutes_per_week: 40 },
      { householdId: h, runId },
    );
    if (!(out.ok && out.outcome === "approval_requested")) throw new Error(`expected a card, got ${JSON.stringify(out)}`);
    await decideApproval(db, h, out.approvalId, "approve");
    await expect(applyApprovedProposal(db, h, out.approvalId, () => AT)).rejects.toThrow(/goal_out_of_band|Adult activity targets come from/);
    expect(await db.select().from(activityGoal).where(eq(activityGoal.memberId, tom))).toHaveLength(0);
  });

  it("child + under6 bands: derived numbers, no number for under-6", async () => {
    const h = await mkHousehold("e2-bands", "UTC");
    const child = await mkMember(h, "Kim", "2015-03"); // 10 at AT
    const baby = await mkMember(h, "Joy", "2024-01"); // 1 at AT
    const g = loadActivityGuidelines();
    const wk = weekStartOf(AT, "UTC");
    const registry = buildTeamRegistry(db, () => AT);
    const runId = await startRun(db, { householdId: h, agent: "activity", mode: "conversational", triggerRef: "test:bands" });
    const c1 = await registry.call("activity", "set_activity_goal", { member_id: child, band: "child" }, { householdId: h, runId });
    const c2 = await registry.call("activity", "set_activity_goal", { member_id: baby, band: "under6" }, { householdId: h, runId });
    if (!(c1.ok && c1.outcome === "approval_requested") || !(c2.ok && c2.outcome === "approval_requested")) {
      throw new Error(`expected two cards, got ${JSON.stringify([c1, c2])}`);
    }
    await decideApproval(db, h, c1.approvalId, "approve");
    await decideApproval(db, h, c2.approvalId, "approve");
    await applyApprovedProposal(db, h, c1.approvalId, () => AT);
    await applyApprovedProposal(db, h, c2.approvalId, () => AT);
    const [cg] = await db.select().from(activityGoal).where(eq(activityGoal.memberId, child));
    const [bg] = await db.select().from(activityGoal).where(eq(activityGoal.memberId, baby));
    expect(cg!.minutesTarget).toBe(g.child.minutesPerDay * 7);
    expect(cg!.strengthDays).toBeNull();
    expect(bg!.minutesTarget).toBeNull();
    expect(bg!.strengthDays).toBeNull();
  });

  it("record_checkin: A-level write, undo restores exact state, re-answer restores the old one", async () => {
    const h = await mkHousehold("e2-ck", "UTC");
    const ana = await mkMember(h, "Ana", "1985-06");
    const wk = weekStartOf(AT, "UTC");
    await db.insert(activityGoal).values({ memberId: ana, weekStart: wk, targetSessions: 2, ageBand: "adult", minutesTarget: 150, strengthDays: 2 });
    const runId = await startRun(db, { householdId: h, agent: "activity", mode: "conversational", triggerRef: "test:ck" });
    const registry = buildTeamRegistry(db, () => AT);
    const first = await registry.call("activity", "record_checkin", { member_ids: [ana], status: "met" }, { householdId: h, runId });
    expect(first.ok && first.outcome === "executed").toBe(true);
    const actions = await listActions(db, h);
    const a1 = actions.find((x) => x.tool === "record_checkin")!;
    expect(a1).toBeTruthy();
    await db.update(agentAction).set({ runId }).where(eq(agentAction.id, a1.id));
    expect(await undoAction(db, h, a1.id)).toBe("undone"); // row never existed -> deleted
    expect(await db.select().from(activityCheckin).where(eq(activityCheckin.memberId, ana))).toHaveLength(0);

    await registry.call("activity", "record_checkin", { member_ids: [ana], status: "met" }, { householdId: h, runId });
    await registry.call("activity", "record_checkin", { member_ids: [ana], status: "partly" }, { householdId: h, runId });
    const rows = await db.select().from(activityCheckin).where(eq(activityCheckin.memberId, ana));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe("partly");
    const acts2 = await listActions(db, h);
    const a2 = acts2.filter((x) => x.tool === "record_checkin").sort((x, y) => (x.createdAt < y.createdAt ? 1 : -1))[0];
    await db.update(agentAction).set({ runId }).where(eq(agentAction.id, a2!.id));
    expect(await undoAction(db, h, a2!.id)).toBe("undone");
    const back = await db.select().from(activityCheckin).where(eq(activityCheckin.memberId, ana));
    expect(back).toHaveLength(1);
    expect(back[0]!.status).toBe("met"); // exact previous answer, not deletion
  });

  it("AG06 ask-first demotes record_checkin to an appliable card", async () => {
    const h = await mkHousehold("e2-demote", "UTC");
    const mia = await mkMember(h, "Mia", "1992-02");
    const wk = weekStartOf(AT, "UTC");
    await db.insert(activityGoal).values({ memberId: mia, weekStart: wk, targetSessions: 2, ageBand: "adult" });
    const runId = await startRun(db, { householdId: h, agent: "activity", mode: "conversational", triggerRef: "test:demote" });
    const registry = buildTeamRegistry(db, () => AT, { record_checkin: "P" });
    const out = await registry.call("activity", "record_checkin", { member_ids: [mia], status: "met" }, { householdId: h, runId });
    if (!(out.ok && out.outcome === "approval_requested")) throw new Error(`expected card, got ${JSON.stringify(out)}`);
    expect(await db.select().from(activityCheckin).where(eq(activityCheckin.memberId, mia))).toHaveLength(0);
    await decideApproval(db, h, out.approvalId!, "approve");
    const applied = await applyApprovedProposal(db, h, out.approvalId!, () => AT);
    expect((applied.result as Record<string, unknown>).ok).toBe(true);
    expect(await db.select().from(activityCheckin).where(eq(activityCheckin.memberId, mia))).toHaveLength(1);
  });

  it("cross-household member ids are refused (tenant-bound state lookup)", async () => {
    const h1 = await mkHousehold("e2-t1", "UTC");
    const h2 = await mkHousehold("e2-t2", "UTC");
    const x = await mkMember(h2, "Zoe", "1990-01");
    const runId = await startRun(db, { householdId: h1, agent: "activity", mode: "conversational", triggerRef: "test:x" });
    const registry = buildTeamRegistry(db, () => AT);
    const out = await registry.call("activity", "record_checkin", { member_ids: [x], status: "met" }, { householdId: h1, runId });
    expect(out.ok && (out as { result?: Record<string, unknown> }).result?.ok).toBe(false);
    expect((out as { result?: Record<string, unknown> }).result?.code).toBe("member_not_found");
    expect(await db.select().from(activityCheckin).where(eq(activityCheckin.memberId, x))).toHaveLength(0);
  });

  it("get_tips: clinical tips word-for-word; pool tips hide-only; sources shown", async () => {
    const h = await mkHousehold("e2-tips", "UTC");
    await db.insert(tip).values([
      { text: "A detox tea flushes toxins every spring.", sourceName: "Blog", sourceUrl: null, origin: "pool" },
      { text: "Add a bean to half the meals this week.", sourceName: "Blog", sourceUrl: null, origin: "pool" },
    ]);
    const res = await listTips(db, { query: "detox" });
    expect(res.hiddenPool).toBeGreaterThanOrEqual(1);
    for (const t of res.tips) {
      expect(t.sourceLabel.length).toBeGreaterThan(2);
      if (t.origin === "pool") expect(t.sourceLabel).toBe("From your sources");
    }
    const all = await db.select({ text: tip.text }).from(tip);
    for (const t of res.tips) {
      expect(all.some((x) => x.text === t.text), "word-for-word").toBe(true);
    }
    expect(res.tips.some((t) => t.text.includes("detox"))).toBe(false);
  });

  it("the deterministic delegate: tips ask, check-in sentence, goal card, and band refusal", async () => {
    const h = await mkHousehold("e2-delegate", "UTC");
    const leo = await mkMember(h, "Leo", "2014-02"); // 11 -> child
    const wk = weekStartOf(AT, "UTC");
    await db.insert(activityGoal).values({ memberId: leo, weekStart: wk, targetSessions: 6, ageBand: "child" });
    const runId = await startRun(db, { householdId: h, agent: "activity", mode: "conversational", triggerRef: "test:delegate" });
    const delegate = createTeamDelegate(db, { householdId: h, runId, now: () => AT });

    const tips = await delegate({ agent: "activity", description: "any tips to get Leo to eat vegetables", inputs: {} } as never);
    expect(tips.success).toBe(true);
    expect(summaryOf(tips)).toContain("Source");

    const ck = await delegate({ agent: "activity", description: "we met our goals this week", inputs: {} } as never);
    expect(summaryOf(ck)).toContain("Check-in noted");
    const rows = await db.select().from(activityCheckin).where(eq(activityCheckin.memberId, leo));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe("met");

    const card = await delegate({ agent: "activity", description: "set an activity goal of 200 minutes for 3 days of strength for Rae", inputs: {} } as never);
    // "Rae" does not exist here: the agent asks which member instead of guessing
    expect(summaryOf(card)).toMatch(/Which member/);

    const outBand = await delegate({ agent: "activity", description: `set an activity goal of 60 minutes for Leo`, inputs: {} } as never);
    // Leo is a child: the child band text answers; no card, no row for adults' numbers
    const pending = await db.select().from(approvalTable).where(eq(approvalTable.householdId, h));
    expect(pending).toHaveLength(0);
    expect(outBand.success).toBe(true);
  });

  it("the E1 check-in nudge fires while a goal is unanswered and stops after the chat answer", async () => {
    const h = await mkHousehold("e2-loop", "UTC");
    const ivy = await mkMember(h, "Ivy", "1991-07");
    const wk = weekStartOf(AT, "UTC");
    await db.insert(activityGoal).values({ memberId: ivy, weekStart: wk, targetSessions: 2, ageBand: "adult" });
    const s1 = await runNudgeScan(db, { now: () => AT, householdIds: [h] });
    const r1 = s1.results.find((x) => x.householdId === h)!;
    expect(r1.scheduled).toBeGreaterThanOrEqual(1);
    const pending = await db.select().from(nudge).where(and(eq(nudge.householdId, h), eq(nudge.status, "pending")));
    expect(pending.length).toBeGreaterThanOrEqual(1);
    expect(pending[0]!.type).toBe("checkin_reminder");

    const runId = await startRun(db, { householdId: h, agent: "activity", mode: "conversational", triggerRef: "test:loop" });
    const registry = buildTeamRegistry(db, () => AT);
    await registry.call("activity", "record_checkin", { member_ids: [ivy], status: "met" }, { householdId: h, runId });
    const s2 = await runNudgeScan(db, { now: () => AT, householdIds: [h] });
    const r2 = s2.results.find((x) => x.householdId === h)!;
    expect(r2.scheduled).toBe(0); // answered -> nothing new scheduled
  });

  it("state read model: bands derived live, goals + check-ins attached", async () => {
    const h = await mkHousehold("e2-state", "UTC");
    await mkMember(h, "Ann", "1980-01");
    await mkMember(h, "Bee", "2019-06"); // 6 at AT (June 2025 6th birthday) -> child at Dec 2026
    const state = await householdActivityState(db, h, "UTC", AT);
    const ann = state.find((s) => s.name === "Ann")!;
    const bee = state.find((s) => s.name === "Bee")!;
    expect(ann.band).toBe("adult");
    expect(bee.band).toBe("child");
    expect(ann.goal).toBeNull();
    expect(ann.checkin).toBeNull();
  });
});
