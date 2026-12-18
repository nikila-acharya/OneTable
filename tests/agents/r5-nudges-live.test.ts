/**
 * R5 slice E1 (WP-6.2 / AG03) — the nudge engine end to end against Postgres:
 * scheduling, quiet hours, caps, dedupe, staleness, the agent-facing tool,
 * AG06 demotion cards and undo. Disposable @onetable.test households, all
 * erased in afterAll via the PV03 seam (zero leftover nudge rows asserted).
 */
import { beforeAll, afterAll, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { and, eq, inArray, like } from "drizzle-orm";
import { openDb } from "../../db/index";
import {
  activityCheckin,
  activityGoal,
  agentAction,
  agentRun,
  approval as approvalTable,
  groceryItem,
  groceryList,
  guardianDecision,
  household,
  householdAgentSettings,
  member,
  nudge,
  plan,
  recipe,
  recipeIngredient,
} from "../../db/schema";
import { eraseHousehold } from "../../src/lib/consent/erase";
import {
  NUDGE_STALE_DAYS,
  runNudgeScan,
  weekStartOf,
  type NudgeHouseholdResult,
} from "../../src/lib/agents/nudges";
import { applyApprovedProposal, buildTeamRegistry } from "../../src/lib/agents/team";
import { decideApproval, listActions, listMessages, startRun, conversationFor, recordMessage, undoAction } from "../../src/lib/agents/persistence";
import type { Db } from "../../src/lib/db";

/** per-run suffix so a crashed earlier run can never collide on manual keys */
const RUN_TAG = randomBytes(3).toString("hex");

const hasDb = !!process.env.DATABASE_URL;
const AT = new Date("2026-12-18T15:00:00Z"); // Friday 10:00 UTC / 05:00 EST

describe.skipIf(!hasDb)("nudge engine (live DB, WP-6.2)", { timeout: 60_000 }, () => {
  let db: Db;
  const created: string[] = [];

  async function mkHousehold(name: string, tz: string): Promise<string> {
    const [hh] = await db
      .insert(household)
      .values({ name, tier: "household", timezone: tz, agentPaused: false })
      .returning();
    created.push(hh!.id);
    return hh!.id;
  }

  async function mkItem(hid: string, food: string, purchasedDaysAgo: number, from: Date = AT, weekOffset = 0) {
    const weekStart = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate() - 5 + weekOffset * 7));
    const [p] = await db
      .insert(plan)
      .values({ householdId: hid, weekStart: weekStart.toISOString().slice(0, 10), seed: 7, status: "accepted" })
      .returning();
    const [l] = await db
      .insert(groceryList)
      .values({ planId: p!.id, version: 1 })
      .returning();
    const [item] = await db
      .insert(groceryItem)
      .values({
        listId: l!.id,
        food,
        purchasedAt: new Date(from.getTime() - purchasedDaysAgo * 86_400_000),
      })
      .returning();
    return item!.id;
  }

  const byHousehold = (r: { results: NudgeHouseholdResult[] }, hid: string) =>
    r.results.find((x) => x.householdId === hid)!;

  let hQuietOff = "";
  let hDefault = "";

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
    expect(eraseFails, `eraseHousehold failures: ${eraseFails.join(" | ")}`).toHaveLength(0);
    expect(left).toHaveLength(0);
    // every nudge/agent_run the engine wrote must cascade with the household
    const leftovers = await db
      .select({ id: nudge.id })
      .from(nudge)
      .where(inArray(nudge.householdId, created));
    expect(leftovers).toHaveLength(0);
  });

  it("spoilage scan schedules then sends under an audit trail", async () => {
    hQuietOff = await mkHousehold("r5n-send", "UTC");
    await db.insert(householdAgentSettings).values({
      householdId: hQuietOff,
      quietStartMinute: 0,
      quietEndMinute: 0, // no quiet window
      nudgeCapPerDay: 3,
    });
    const itemId = await mkItem(hQuietOff, "Chicken breast, boneless", 1);
    // a recipe in the box that "uses" the food -> the nudge names it
    const [rec] = await db
      .insert(recipe)
      .values({ householdId: hQuietOff, title: "Chicken rice bowl", status: "ready", sourceUrl: "https://example.com/crb" })
      .returning();
    await db.insert(recipeIngredient).values({ recipeId: rec!.id, position: 0, rawText: "2 chicken breasts", food: "chicken" });

    const scan1 = await runNudgeScan(db, { now: () => AT, householdIds: [hQuietOff] });
    const r1 = byHousehold(scan1, hQuietOff);
    expect(r1.scheduled).toBe(1);
    const [row] = await db.select().from(nudge).where(eq(nudge.householdId, hQuietOff));
    expect(row?.status).toBe("pending");
    expect(row?.type).toBe("spoilage_suggestion");
    expect(JSON.parse(row!.reason!).itemId).toBe(itemId);

    // re-fire the same instant: the dedupe key eats it, nothing is due yet
    const scan2 = await runNudgeScan(db, { now: () => AT, householdIds: [hQuietOff] });
    expect(byHousehold(scan2, hQuietOff).deduped).toBe(1);
    expect(byHousehold(scan2, hQuietOff).sent).toBe(0);

    // due (scheduledFor == AT < AT+120s): delivered into the chat with audit
    const at2 = new Date(AT.getTime() + 120_000);
    const scan3 = await runNudgeScan(db, { now: () => at2, householdIds: [hQuietOff] });
    const r3 = byHousehold(scan3, hQuietOff);
    expect(r3.sent).toBe(1);

    const [sent] = await db.select().from(nudge).where(eq(nudge.householdId, hQuietOff));
    expect(sent?.status).toBe("sent");
    expect(sent?.sentAt).not.toBeNull();

    const msgs = await listMessages(db, hQuietOff, 10);
    expect(msgs.some((m) => m.role === "assistant" && m.content.includes("Chicken breast"))).toBe(true);
    expect(msgs.some((m) => m.content.includes("1 day"))).toBe(true);
    expect(msgs.some((m) => m.content.includes("Chicken rice bowl"))).toBe(true); // use-suggestion found

    const runs = await db
      .select({ id: agentRun.id })
      .from(agentRun)
      .where(and(eq(agentRun.householdId, hQuietOff), eq(agentRun.mode, "event"), like(agentRun.triggerRef, `nudge:${sent!.id}`)));
    expect(runs.length).toBe(1);
    const guards = await db
      .select({ id: guardianDecision.id })
      .from(guardianDecision)
      .where(and(eq(guardianDecision.runId, runs[0]!.id), eq(guardianDecision.stage, "output")));
    expect(guards.length).toBe(1);
  });

  it("quiet hours DEFER: nothing lands in chat, the row waits for the wake boundary", async () => {
    hDefault = await mkHousehold("r5n-quiet", "America/New_York");
    // No settings row: PRD defaults 21:00–07:00 quiet, cap 2.
    await mkItem(hDefault, "whole milk", 6, new Date("2026-12-18T10:00:00Z")); // milk: 7d lower bound -> window 6..8
    // Friday 05:00 EST = 2026-12-18T10:00Z — quiet hours in New York.
    const scan = await runNudgeScan(db, { now: () => new Date("2026-12-18T10:00:00Z"), householdIds: [hDefault] });
    const r = byHousehold(scan, hDefault);
    expect(r.scheduled).toBe(1);
    expect(r.sent).toBe(0);

    const [row] = await db.select().from(nudge).where(eq(nudge.householdId, hDefault));
    // scheduled for 07:00 EST = 12:00Z the same day
    expect(row!.scheduledFor.toISOString()).toBe("2026-12-18T12:00:00.000Z");

    const msgs = await listMessages(db, hDefault, 10);
    expect(msgs.filter((m) => m.content.includes("milk"))).toHaveLength(0);

    // 08:30 EST: wake passed -> delivered
    const scan2 = await runNudgeScan(db, { now: () => new Date("2026-12-18T13:30:00Z"), householdIds: [hDefault] });
    expect(byHousehold(scan2, hDefault).sent).toBe(1);
    const [row2] = await db.select().from(nudge).where(eq(nudge.householdId, hDefault));
    expect(row2!.status).toBe("sent");

    // mid-night change of settings is honored at SEND time: schedule during
    // wake, flip to all-day quiet, delivery must defer (not send).
    await mkItem(hDefault, "baby spinach", -0); // no shelf rule -> ignored
    await db.insert(householdAgentSettings).values({
      householdId: hDefault,
      quietStartMinute: 0,
      quietEndMinute: 1440, // same-day window covering the entire clock
      nudgeCapPerDay: 2,
    });
    const manual = await db
      .insert(nudge)
      .values({
        householdId: hDefault,
        type: "import_finished",
        reason: JSON.stringify({ needsReview: 1 }),
        dedupeKey: `manual:flip-${RUN_TAG}`,
        scheduledFor: new Date("2026-12-18T18:00:00Z"),
        createdAt: new Date("2026-12-18T09:00:00Z"),
      })
      .returning();
    const scan3 = await runNudgeScan(db, { now: () => new Date("2026-12-18T18:30:00Z"), householdIds: [hDefault] });
    const r3 = byHousehold(scan3, hDefault);
    expect(r3.sent).toBe(0);
    expect(r3.deferredQuiet).toBeGreaterThanOrEqual(1);
    const [flip] = await db.select().from(nudge).where(eq(nudge.dedupeKey, `manual:flip-${RUN_TAG}`));
    expect(flip!.status).toBe("pending");
    expect(flip!.scheduledFor.getTime()).toBeGreaterThan(new Date("2026-12-18T18:30:00Z").getTime());
    void manual;
  });

  it("the daily cap holds: one/day waits for tomorrow's wake, zero is OFF", async () => {
    const h = await mkHousehold("r5n-cap", "UTC");
    await db.insert(householdAgentSettings).values({
      householdId: h,
      quietStartMinute: 0,
      quietEndMinute: 0,
      nudgeCapPerDay: 1,
    });
    await mkItem(h, "ground turkey", 1);
    await mkItem(h, "shrimp, raw", 1);
    await runNudgeScan(db, { now: () => AT, householdIds: [h] });
    const scan = await runNudgeScan(db, { now: () => new Date(AT.getTime() + 60_000), householdIds: [h] });
    const r = byHousehold(scan, h);
    expect(r.sent).toBe(1);
    expect(r.deferredCap).toBe(1);
    const sent = await db
      .select({ id: nudge.id })
      .from(nudge)
      .where(and(eq(nudge.householdId, h), eq(nudge.status, "sent")));
    expect(sent.length).toBe(1);

    // next local day: the deferred one goes out (cap counts the DAY)
    const scan2 = await runNudgeScan(db, { now: () => new Date(AT.getTime() + 25 * 3_600_000), householdIds: [h] });
    expect(byHousehold(scan2, h).sent).toBe(1);

    // cap 0 = proactive messaging is OFF entirely
    const h0 = await mkHousehold("r5n-cap0", "UTC");
    await db.insert(householdAgentSettings).values({
      householdId: h0,
      quietStartMinute: 0,
      quietEndMinute: 0,
      nudgeCapPerDay: 0,
    });
    await mkItem(h0, "fresh cod", 1);
    await runNudgeScan(db, { now: () => AT, householdIds: [h0] });
    const scan0 = await runNudgeScan(db, { now: () => new Date(AT.getTime() + 60_000), householdIds: [h0] });
    expect(byHousehold(scan0, h0).deferredCap).toBe(1);
    expect(byHousehold(scan0, h0).sent).toBe(0);
    const msgs0 = await listMessages(db, h0, 10);
    expect(msgs0).toHaveLength(0);
  });

  it("stale nudges are skipped, never delivered late", async () => {
    const h = await mkHousehold("r5n-stale", "UTC");
    await db.insert(householdAgentSettings).values({
      householdId: h,
      quietStartMinute: 0,
      quietEndMinute: 0,
      nudgeCapPerDay: 2,
    });
    await db.insert(nudge).values({
      householdId: h,
      type: "import_finished",
      reason: JSON.stringify({ needsReview: 3 }),
      dedupeKey: `manual:stale-${RUN_TAG}`,
      scheduledFor: new Date(AT.getTime() - 1000),
      createdAt: new Date(AT.getTime() - (NUDGE_STALE_DAYS + 1) * 86_400_000),
    });
    const scan = await runNudgeScan(db, { now: () => AT, householdIds: [h] });
    const r = byHousehold(scan, h);
    expect(r.skipped).toBe(1);
    expect(r.sent).toBe(0);
    const [row] = await db.select().from(nudge).where(eq(nudge.dedupeKey, `manual:stale-${RUN_TAG}`));
    expect(row!.status).toBe("skipped");
    expect(row!.sentAt).toBeNull();
  });

  it("check-in + review-backlog triggers schedule once per period", async () => {
    const h = await mkHousehold("r5n-events", "UTC");
    const [m] = await db
      .insert(member)
      .values({
        householdId: h,
        name: "Runner",
        birthYm: "1988-04",
        sex: "male",
        activityLevel: "high",
        dietPattern: "unspecified",
      })
      .returning();
    const weekStart = weekStartOf(AT, "UTC");
    await db.insert(activityGoal).values({ memberId: m!.id, weekStart, targetSessions: 5 });
    await db
      .insert(recipe)
      .values({ householdId: h, title: "Sauce base", status: "needs_review", sourceUrl: "https://example.com/x" });
    await db
      .insert(recipe)
      .values({ householdId: h, title: "Clean one", status: "ready", sourceUrl: "https://example.com/y" });

    const scan = await runNudgeScan(db, { now: () => AT, householdIds: [h] });
    const rows = await db.select().from(nudge).where(eq(nudge.householdId, h));
    const types = rows.map((r) => r.type).sort();
    expect(types).toEqual(["checkin_reminder", "import_finished"]);
    const importRow = rows.find((r) => r.type === "import_finished")!;
    expect(JSON.parse(importRow.reason!).needsReview).toBe(1); // only needs_review counts

    // second fire, same instant: both schedule keys dedupe (week key, day key)
    const scan2 = await runNudgeScan(db, { now: () => AT, householdIds: [h] });
    expect(byHousehold(scan2, h).deduped).toBe(2);

    // answer the check-in: this week's key is consumed either way, so a third
    // fire schedules nothing new (a fresh reminder belongs to next Monday)
    await db.insert(activityCheckin).values({ memberId: m!.id, weekStart, status: "done" });
    const scan3 = await runNudgeScan(db, { now: () => AT, householdIds: [h] });
    expect(byHousehold(scan3, h).scheduled).toBe(0);
    void scan;
  });

  it("schedule_nudge as an A tool: clamped schedule, undo while pending, refuse once sent", async () => {
    const h = await mkHousehold("r5n-tool", "America/New_York");
    // quiet 21:00-07:00 EST; call at 12:00Z (07:00 EST, boundary=wake)
    const runId = await startRun(db, { householdId: h, agent: "grocery", mode: "event", triggerRef: "test:schedule-tool" });
    const registry = buildTeamRegistry(db, () => new Date("2026-12-18T12:00:00Z"));
    const out = await registry.call(
      "grocery",
      "schedule_nudge",
      { nudge_type: "spoilage_suggestion", scheduled_for: "2026-12-19T02:30:00Z" }, // 21:30 EST Dec 18 — quiet
      { householdId: h, runId },
    );
    if (!(out.ok && out.outcome === "executed")) {
      throw new Error(`expected executed, got ${JSON.stringify(out)}`);
    }
    const res = (out.result ?? {}) as Record<string, unknown>;
    expect(res.ok).toBe(true);
    expect(res.quietClamped).toBe(true);
    // 2026-12-19T02:30Z is 21:30 EST — pushed to 07:00 EST = 12:00Z on the 19th
    expect(res.scheduledFor).toBe("2026-12-19T12:00:00.000Z");

    const actions = await listActions(db, h);
    const act = actions.find((a) => a.tool === "schedule_nudge")!;
    expect(act).toBeTruthy();
    // (the undo path uses the agent_action row; make it visible to the join)
    await db.update(agentAction).set({ runId }).where(eq(agentAction.id, act.id));

    const undone = await undoAction(db, h, act.id);
    expect(undone).toBe("undone");
    const gone = await db.select().from(nudge).where(eq(nudge.id, String(res.nudgeId)));
    expect(gone).toHaveLength(0);

    // a SENT nudge refuses its undo
    const convId = await conversationFor(db, h);
    await recordMessage(db, { conversationId: convId, householdId: h, role: "user", content: "ping" });
    const sentRow = await db
      .insert(nudge)
      .values({
        householdId: h,
        type: "spoilage_suggestion",
        reason: JSON.stringify({ food: "x", boughtDate: "d", days: 1 }),
        dedupeKey: `manual:sent-${RUN_TAG}`,
        scheduledFor: new Date("2026-12-18T11:00:00Z"),
        status: "sent",
        sentAt: new Date("2026-12-18T11:00:00Z"),
      })
      .returning();
    const act2 = await db
      .insert(agentAction)
      .values({
        runId,
        agent: "grocery",
        tool: "schedule_nudge",
        level: "A",
        inputsSummary: {},
        resultSummary: {},
        undoPayload: { nudgeId: sentRow[0]!.id },
      })
      .returning();
    expect(await undoAction(db, h, act2[0]!.id)).toBe("revert_failed");
  });

  it("AG06 demotion: schedule_nudge becomes an approval card that can be applied", async () => {
    const h = await mkHousehold("r5n-demote", "UTC");
    const runId = await startRun(db, { householdId: h, agent: "grocery", mode: "conversational", triggerRef: "test:demote" });
    const registry = buildTeamRegistry(db, () => AT, { schedule_nudge: "P" });
    const out = await registry.call(
      "grocery",
      "schedule_nudge",
      { nudge_type: "checkin_reminder" },
      { householdId: h, runId },
    );
    if (!(out.ok && out.outcome === "approval_requested")) {
      throw new Error(`expected an approval card, got ${JSON.stringify(out)}`);
    }
    const card = out.approvalId;
    const [row] = await db.select().from(approvalTable).where(eq(approvalTable.id, card));
    expect(row?.status).toBe("pending");
    expect(row?.tool).toBe("schedule_nudge");
    const decided = await decideApproval(db, h, card, "approve");
    expect(decided).toBe("approved");

    const applied = await applyApprovedProposal(db, h, card, () => AT);
    expect(applied.tool).toBe("schedule_nudge");
    expect((applied.result as Record<string, unknown>).ok).toBe(true);
    const rows = await db.select().from(nudge).where(eq(nudge.householdId, h));
    expect(rows.length).toBe(1);
    expect(rows[0]!.type).toBe("checkin_reminder");
  });

  it("a paused household is never scanned (NF-10 / AG06)", async () => {
    const h = await mkHousehold("r5n-paused", "UTC");
    await db.update(household).set({ agentPaused: true }).where(eq(household.id, h));
    await mkItem(h, "chicken thighs", 1);
    const scan = await runNudgeScan(db, { now: () => AT, householdIds: [h] });
    expect(scan.households).toBe(0);
    expect(scan.results).toHaveLength(0);
  });

  it("households without grocery/goal/review data write nothing (silence, not noise)", async () => {
    const h = await mkHousehold("r5n-empty", "UTC");
    const scan = await runNudgeScan(db, { now: () => AT, householdIds: [h] });
    const r = byHousehold(scan, h);
    expect({ ...r, householdId: "?" }).toEqual({
      householdId: "?",
      scheduled: 0,
      deduped: 0,
      sent: 0,
      deferredQuiet: 0,
      deferredCap: 0,
      skipped: 0,
    });
  });

});
