/**
 * R3 slice C1 (WP-4.9 / AG02) — the scheduled weekly planning cycle.
 *
 * PRD 7.1 row 1 and 7.1a: "Sunday 9 am weekly run: Dispatcher → Weekly
 * Reviewer (memory and weights) → Coordinator → Meal Planner (draft_plan) →
 * Grocery (draft_grocery_list) → Guardian → approval card 'Next week is
 * ready'". The dispatcher itself is deliberately NOT an LLM agent (7.1
 * "Not agents"): this module is deterministic code that wakes the real
 * runtime pieces in that order, all effects through the same ToolRegistry
 * the chat path uses — so autonomy settings, the action log and the two-phase
 * P flow apply to scheduled runs exactly as they do to chat.
 *
 * Where the PRD's pg-boss job shape is documented as the transport: this
 * deployment (Vercel) has no always-on worker process to poll a queue
 * (same constraint CP01 imports note — the future VPS worker owns the boss
 * loop). The equivalent trigger here is Vercel Cron → GET /api/cron/weekly-plan
 * (vercel.json), which calls runWeeklyPlanningCycle per due household. The
 * cycle function is transport-agnostic; a pg-boss worker on a VPS would call
 * this exact function when it lands.
 *
 * Deviations stated honestly (also in the PR description):
 * - The Grocery leg waits for plan ACCEPTANCE (draft_grocery_list drafts from
 *   accepted weeks only, S5 contract). Firing it at draft time would refuse
 *   every household; the grocery step belongs to WP-5.0 (R4). The cycle raises
 *   the accept_plan card — "Next week is ready for review" in the Inbox.
 * - The per-household run day/hour WAS AG06 (slice C2). It is now: both this
 *   file and the scan read household_agent_settings, falling back to the PRD
 *   [Proposed] default (Sunday 09:00 household-local, household.timezone).
 *   Autonomy demotions apply here too: the cycle builds the SAME registry
 *   chat uses with the household's ask-first overrides, so a demoted draft_plan
 *   posts an approval card instead of drafting (code 'ask_first').
 */
import { and, desc, eq, gte, like } from "drizzle-orm";
import {
  agentRun,
  approval as approvalTable,
  household as householdTable,
  householdAgentSettings,
} from "../../../db/schema";
import type { Db } from "../db";
import { buildTeamRegistry, runWeeklyReview } from "./team";
import { autonomyOverridesFor, loadAgentSettings } from "./settings";
import { budgetStateForTier } from "./budget";
import type { Tier } from "../tier/limits";
import { startRun, finishRun, guardianMembersFor, recordGuardianDecision } from "./persistence";
import { AgentRuntime } from "@/agent/runtime";
import { SafetyGuardian } from "@/agent/safety-guardian";
import { newestPastOccurrence, occurrenceDue, addDaysIso } from "./schedule-time";

/** PRD AG02 default [Proposed]: Sunday (0) 09:00 household-local — applies to
 *  a household with no settings row yet (slice C2 per-household values win). */
export const DEFAULT_WEEKLY_RUN = { weekday: 0, hour: 9 } as const;

/** How long after the occurrence the scan still counts the household as due
 *  (the trigger fires daily; a household unpaused Monday runs; unpaused two
 *  weeks later waits for its next Sunday). */
export const DUE_WINDOW_MS = 48 * 60 * 60 * 1000;

/** One cycle per household per window: a scheduled run created this recently
 *  means this occurrence has already been served (idempotency WITHOUT a new
 *  table — agent_run.trigger_ref is the key). */
export const RUN_COOLDOWN_MS = 6 * 24 * 60 * 60 * 1000;

const WEEKLY_TRIGGER_PREFIX = "weekly-plan:";

export type WeeklyCycleCode =
  | "ran"
  | "agent_paused"
  /** WP-7.2: the household's monthly agent token budget is spent — the cycle
   *  writes nothing and the app keeps working by hand (NF-10). */
  | "agent_budget_exceeded"
  | "not_due"
  | "already_ran"
  | "planner_refused"
  /** AG06: the household moved draft_plan down to "ask me first" — the cycle
   *  posted an approval card instead of drafting, and nothing else changed. */
  | "ask_first";

export interface WeeklyCycleResult {
  code: WeeklyCycleCode;
  householdId: string;
  runId: string | null;
  /** The local date of the occurrence this run served (null when not_due). */
  occurrenceDate: string | null;
  weekStart?: string;
  planId?: string;
  created?: boolean;
  /** The accept_plan approval card "Next week is ready for review". */
  approvalId?: string | null;
  reviewNote?: string;
  refuseCode?: string;
  toolsCalled?: number;
}

/**
 * The coordinator half of the cycle for ONE household. Every guard returns a
 * code rather than throwing: the cron scan reports per-household outcomes.
 */
export async function runWeeklyPlanningCycle(
  db: Db,
  householdId: string,
  opts: { now?: () => Date } = {},
): Promise<WeeklyCycleResult> {
  const now = opts.now ?? (() => new Date());
  const at = now();
  const base: WeeklyCycleResult = {
    code: "ran",
    householdId,
    runId: null,
    occurrenceDate: null,
  };

  const [hh] = await db
    .select({
      id: householdTable.id,
      tier: householdTable.tier,
      timezone: householdTable.timezone,
      agentPaused: householdTable.agentPaused,
    })
    .from(householdTable)
    .where(eq(householdTable.id, householdId));
  if (!hh) return { ...base, code: "not_due" };

  // AG06 hard rule: the pause switch turns off ALL agent runs. Scheduled
  // work is the only thing an unattended agent changes, so it goes first.
  if (hh.agentPaused) return { ...base, code: "agent_paused" };

  // Slice C2: the household's own run day/hour when it has one (AG06/AG02
  // "day and time editable"), plus the autonomy overrides the registry needs.
  const settings = await loadAgentSettings(db, householdId);
  const runDay = settings.weeklyRunWeekday;
  const runHour = settings.weeklyRunHour;

  const occ = newestPastOccurrence(hh.timezone ?? "UTC", runDay, runHour, at);
  if (!occurrenceDue(at, occ, DUE_WINDOW_MS)) return { ...base, code: "not_due" };
  const key = `${WEEKLY_TRIGGER_PREFIX}${occ!.localDate}`;
  // The cycle lives at the START of the week it prepares: one day after the
  // occurrence's local date (Sunday run → Monday clock). That is what makes
  // draft_plan target the coming week (weekStartFor picks the week CONTAINING
  // its date), and what makes runWeeklyReview's "last completed week" be the
  // one that just ended — the PRD 7.1 order, Reviewer-before-Planner, only
  // holds on that clock. Run ids, approvals and the audit trail keep the
  // real wall clock; only the cycle's planner/reviewer clock shifts.
  const cycleClock = () => new Date(`${addDaysIso(occ!.localDate, 1)}T00:00:00Z`);

  const [recent] = await db
    .select({ id: agentRun.id })
    .from(agentRun)
    .where(
      and(
        eq(agentRun.householdId, householdId),
        eq(agentRun.mode, "scheduled"),
        like(agentRun.triggerRef, `${WEEKLY_TRIGGER_PREFIX}%`),
        gte(agentRun.createdAt, new Date(at.getTime() - RUN_COOLDOWN_MS)),
      ),
    )
    .orderBy(desc(agentRun.createdAt))
    .limit(1);
  if (recent) return { ...base, code: "already_ran", occurrenceDate: occ!.localDate, runId: recent.id };

  // WP-7.2: due and unserved — the LAST thing checked before a scheduled run
  // spends any tokens is the household's monthly agent budget (NF-10: over
  // budget the cycle writes nothing at all — no run row, no cards — and the
  // manual app is untouched). Placed after already_ran so a household whose
  // occurrence was served before the cap bit it still reports honestly.
  const budget = await budgetStateForTier(db, householdId, hh.tier as Tier, { now: at });
  if (budget.exceeded) {
    return { ...base, code: "agent_budget_exceeded", occurrenceDate: occ!.localDate };
  }

  const runId = await startRun(db, {
    householdId,
    agent: "coordinator",
    mode: "scheduled",
    triggerRef: key,
  });
  const ctx = { householdId, runId, now: cycleClock };
  const registry = buildTeamRegistry(db, cycleClock, await autonomyOverridesFor(db, householdId));
  let toolsCalled = 0;

  try {
    // 1) Weekly Reviewer: memory + bounded weights through its own A tools.
    const review = await runWeeklyReview(db, registry, ctx);
    toolsCalled += review.toolsCalled;

    // 2) Meal Planner: draft the coming week (A — reversible, logged).
    const drafted = await registry.call("planner", "draft_plan", {}, ctx);
    toolsCalled += 1;
    if (drafted.ok && drafted.outcome === "approval_requested") {
      // AG06 (slice C2): the household moved draft_plan down to "ask me
      // first". The registry posted the card; the cycle stops honestly —
      // approving that card runs the same draft through the apply path.
      await finishRun(db, runId, "completed", 0, toolsCalled);
      return { ...base, code: "ask_first", runId, occurrenceDate: occ!.localDate, approvalId: drafted.approvalId, toolsCalled };
    }
    const dres = (drafted.ok && drafted.outcome === "executed" ? (drafted.result ?? {}) : {}) as Record<string, unknown>;
    if (!drafted.ok || dres.ok === false) {
      const refuseCode = String(dres.code ?? (drafted.ok ? "tool_refused" : drafted.error));
      await finishRun(db, runId, "blocked", 0, toolsCalled);
      return { ...base, code: "planner_refused", runId, occurrenceDate: occ!.localDate, refuseCode, toolsCalled };
    }

    const weekStart = String(dres.weekStart ?? "");
    const planId = String(dres.planId ?? "");
    const status = String(dres.status ?? "");

    // 3) Coordinator posts ONE card: the accept_plan approval ("Next week is
    //    ready for review"). A week that is already accepted gets no card.
    let approvalId: string | null = null;
    if (status === "draft") {
      const raised = await registry.call("planner", "accept_plan", { planId }, ctx);
      toolsCalled += 1;
      if (raised.ok && raised.outcome === "approval_requested") approvalId = raised.approvalId;
    }

    // 4) Guardian screens the cycle's outgoing text before the household ever
    //    reads it. Deterministic checks (7.3); verdict persisted either way.
    const summary = `Next week is ready for review. The week of ${weekStart} is drafted — approve it in your Inbox.`;
    const runtime = new AgentRuntime(householdId, "household");
    const ec = runtime.createContext(runId, "scheduled", "scheduled_weekly", "");
    const guardian = new SafetyGuardian(ec);
    const members = await guardianMembersFor(db, householdId);
    const check = await guardian.checkOutputMessage(`weekly-${weekStart || "plan"}`, summary, members);
    await recordGuardianDecision(db, {
      runId,
      stage: "output",
      verdict: check.decision,
      reasonCode: check.failedChecks.length > 0 ? check.failedChecks.join("; ").slice(0, 500) : null,
    });
    const message = check.decision === "replace" ? `[Message safety check] ${check.reason ?? ""}` : summary;

    await finishRun(db, runId, "completed", 0, toolsCalled);
    return {
      ...base,
      runId,
      occurrenceDate: occ!.localDate,
      weekStart,
      planId,
      created: dres.created === true,
      approvalId,
      reviewNote: review.code === "ok" ? review.note : message,
      toolsCalled,
    };
  } catch (e) {
    await finishRun(db, runId, "failed", 0, toolsCalled);
    throw e;
  }
}

export interface HouseholdDue {
  householdId: string;
  timezone: string;
  occurrenceDate: string;
}

/**
 * The dispatcher scan: every unpaused household whose scheduled occurrence
 * passed within the due window. The occurrence is PER HOUSEHOLD (slice C2):
 * the left-joined settings row wins, absent = the PRD default. Pure read —
 * the cron route then runs the cycle per hit, and the cooldown guard makes
 * double-fires harmless.
 * (Household count is launch-scale; ordering by id keeps scans stable.)
 */
export async function listDueHouseholds(db: Db, opts: { now?: () => Date } = {}): Promise<HouseholdDue[]> {
  const now = opts.now ?? (() => new Date());
  const at = now();
  const rows = await db
    .select({
      id: householdTable.id,
      timezone: householdTable.timezone,
      weekday: householdAgentSettings.weeklyRunWeekday,
      hour: householdAgentSettings.weeklyRunHour,
    })
    .from(householdTable)
    .leftJoin(householdAgentSettings, eq(householdAgentSettings.householdId, householdTable.id))
    .where(eq(householdTable.agentPaused, false));
  const due: HouseholdDue[] = [];
  for (const r of rows) {
    const tz = r.timezone ?? "UTC";
    const occ = newestPastOccurrence(
      tz,
      r.weekday ?? DEFAULT_WEEKLY_RUN.weekday,
      r.hour ?? DEFAULT_WEEKLY_RUN.hour,
      at,
    );
    if (occurrenceDue(at, occ, DUE_WINDOW_MS)) {
      due.push({ householdId: r.id, timezone: tz, occurrenceDate: occ!.localDate });
    }
  }
  return due;
}

/** For tests/reports: the pending "Next week" card of a household, newest first. */
export async function latestWeeklyApprovalId(db: Db, householdId: string): Promise<string | null> {
  const [row] = await db
    .select({ id: approvalTable.id })
    .from(approvalTable)
    .where(and(eq(approvalTable.householdId, householdId), eq(approvalTable.tool, "accept_plan"), eq(approvalTable.status, "pending")))
    .orderBy(desc(approvalTable.createdAt))
    .limit(1);
  return row?.id ?? null;
}
