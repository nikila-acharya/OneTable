/**
 * WP-7.4 (M7) — the Section 15 metrics + agent cost roll-up behind
 * GET /api/analytics/summary. Two scopes, one route:
 *
 *  - HOUSEHOLD: this household's own numbers, from its own event rows plus
 *    direct reads of its own product tables (agent_run tokens, agent_action
 *    A-level rows for the undo rate). A household always sees its own data —
 *    analytics_event is only the OPT-IN event log; the dashboard's product
 *    facts are the same tables the app already runs on, scoped to the caller.
 *  - PRODUCT-WIDE: cross-household funnel counts computed over opted-in
 *    households ONLY. A household that never opted in contributes nothing to
 *    any count — that is what makes the opt-in meaningful rather than
 *    decorative.
 *
 * Window: the trailing 8 ISO weeks (§15's own horizon: "8-week retention",
 * "should fall over 8 weeks"). Every value is a count or a rounded ratio —
 * no percentages dressed up as precision, and every row names its target
 * straight from the §15 table so the UI cannot drift the goals.
 */
import { and, eq, gte, lt, sql } from "drizzle-orm";
import { agentAction, agentRun, analyticsEvent, household } from "../../../db/schema";
import type { Db } from "../db";
import { budgetStateForTier } from "../agents/budget";
import { estimateCostUsd } from "./cost";
import { analyticsRowCount } from "./track";

export const METRIC_WINDOW_WEEKS = 8;

export interface MetricRow {
  key: string;
  label: string;
  value: string;
  target: string;
}

export interface AgentCostRow {
  agent: string;
  runs: number;
  tokens: number;
}

export interface AnalyticsSummary {
  optIn: boolean;
  rows: number;
  windowWeeks: number;
  householdMetrics: MetricRow[];
  productMetrics: MetricRow[];
  agents: AgentCostRow[];
  cost: { totalTokens: number; usdEstimate: number | null; basis: string };
  budget: { tier: string; cap: number | null; used: number; exceeded: boolean };
}

function weeksAgo(now: Date, weeks: number): Date {
  return new Date(now.getTime() - weeks * 7 * 86_400_000);
}

async function eventCounts(db: Db, householdId: string, since: Date, now: Date): Promise<Record<string, number>> {
  const rows = await db
    .select({ event: analyticsEvent.event, n: sql<number>`count(*)::int` })
    .from(analyticsEvent)
    .where(and(eq(analyticsEvent.householdId, householdId), gte(analyticsEvent.occurredAt, since), lt(analyticsEvent.occurredAt, now)))
    .groupBy(analyticsEvent.event);
  return Object.fromEntries(rows.map((r) => [r.event, r.n]));
}

async function sumProp(db: Db, householdId: string, event: string, key: string, since: Date, now: Date): Promise<{ total: number; n: number }> {
  const [row] = await db
    .select({
      total: sql<number>`coalesce(sum((props->>${key})::numeric), 0)::float`,
      n: sql<number>`count(*)::int`,
    })
    .from(analyticsEvent)
    .where(and(eq(analyticsEvent.householdId, householdId), eq(analyticsEvent.event, event), gte(analyticsEvent.occurredAt, since), lt(analyticsEvent.occurredAt, now)));
  return { total: Number(row?.total ?? 0), n: Number(row?.n ?? 0) };
}

/**
 * `asOf` exists for tests; production callers omit it. Note the undo-rate
 * denominator is read LIVE from agent_action (the truth for the household),
 * not from events — events only ADD the numerator when the analytics ledger
 * is on, and a household without analytics still deserves its real undo
 * rate on its own dashboard.
 */
export async function householdSummary(
  db: Db,
  householdId: string,
  opts: { now?: Date } = {},
): Promise<AnalyticsSummary> {
  const now = opts.now ?? new Date();
  const since = weeksAgo(now, METRIC_WINDOW_WEEKS);

  const [hh] = await db
    .select({ optIn: household.analyticsOptIn, tier: household.tier })
    .from(household)
    .where(eq(household.id, householdId))
    .limit(1);

  const rows = await analyticsRowCount(db, householdId);
  const base: AnalyticsSummary = {
    optIn: hh?.optIn ?? false,
    rows,
    windowWeeks: METRIC_WINDOW_WEEKS,
    householdMetrics: [],
    productMetrics: [],
    agents: [],
    cost: { totalTokens: 0, usdEstimate: null, basis: "no runs in window" },
    budget: { tier: hh?.tier ?? "free", cap: null, used: 0, exceeded: false },
  };

  // --- agent cost dashboard: ALWAYS available (it is the household's own
  // product usage, the PRD asks for it independently of the event ledger) ---
  const agentRows = await db
    .select({
      agent: agentRun.agent,
      runs: sql<number>`count(*)::int`,
      tokens: sql<number>`coalesce(sum(${agentRun.tokens}), 0)::int`,
    })
    .from(agentRun)
    .where(and(eq(agentRun.householdId, householdId), gte(agentRun.createdAt, since), lt(agentRun.createdAt, now)))
    .groupBy(agentRun.agent)
    .orderBy(sql`coalesce(sum(${agentRun.tokens}), 0) desc`);
  base.agents = agentRows.map((r) => ({ agent: r.agent, runs: r.runs, tokens: r.tokens }));
  const totalTokens = base.agents.reduce((a, r) => a + r.tokens, 0);
  const est = estimateCostUsd(totalTokens);
  base.cost = { totalTokens, usdEstimate: est.usdEstimate, basis: est.basis };
  base.budget = await budgetStateForTier(db, householdId, (hh?.tier ?? "free") as "free" | "household", { now });

  if (!base.optIn) return base; // event metrics below are opt-in territory

  // --- household event metrics (§15 rows) ---
  const c = await eventCounts(db, householdId, since, now);
  const dwell = await sumProp(db, householdId, "plan_screen_time", "seconds", since, now);
  const listDwell = await sumProp(db, householdId, "list_screen_time", "seconds", since, now);
  const share = await sumProp(db, householdId, "plan_accepted", "own_source_share", since, now);
  const cookedDinners = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(analyticsEvent)
    .where(and(
      eq(analyticsEvent.householdId, householdId),
      eq(analyticsEvent.event, "slot_outcome"),
      sql`props->>'meal_type' = 'dinner'`,
      sql`props->>'outcome' = 'cooked'`,
      gte(analyticsEvent.occurredAt, since),
      lt(analyticsEvent.occurredAt, now),
    ));
  const cooked = Number(cookedDinners[0]?.n ?? 0);

  // undo rate straight from product tables (level A, undone vs. all A)
  const [undo] = await db
    .select({
      total: sql<number>`count(*)::int`,
      undone: sql<number>`count(*) filter (where ${agentAction.undoneAt} is not null)::int`,
    })
    .from(agentAction)
    .innerJoin(agentRun, eq(agentAction.runId, agentRun.id))
    .where(and(eq(agentRun.householdId, householdId), eq(agentAction.level, "A"), gte(agentAction.createdAt, since), lt(agentAction.createdAt, now)));
  const aTotal = Number(undo?.total ?? 0);
  const aUndone = Number(undo?.undone ?? 0);

  // active weeks: ISO weeks (UTC-aligned 7-day buckets) containing ≥1 event
  const [activeWeeks] = await db
    .select({ n: sql<number>`count(distinct floor(extract(epoch from ${analyticsEvent.occurredAt}) / 604800))::int` })
    .from(analyticsEvent)
    .where(and(eq(analyticsEvent.householdId, householdId), gte(analyticsEvent.occurredAt, since), lt(analyticsEvent.occurredAt, now)));

  const pct = (num: number, den: number): string => (den === 0 ? "no data yet" : `${Math.round((num / den) * 100)}%`);

  base.householdMetrics = [
    {
      key: "plan_accept_rate",
      label: "Plans accepted",
      value: `${c.plan_accepted ?? 0} of ${c.plan_generated ?? 0} drafted`,
      target: "60% of active households accepted [Guessing]",
    },
    {
      key: "dinners_cooked_per_week",
      label: "Planned dinners marked cooked",
      value: c.plan_generated || cooked ? `${(cooked / METRIC_WINDOW_WEEKS).toFixed(1)} per week` : "no data yet",
      target: "4+ per week [Guessing]",
    },
    {
      key: "own_source_share",
      label: "Share of accepted plan from own sources",
      value: share.n === 0 ? "no data yet" : `${Math.round((share.total / share.n) * 100)}%`,
      target: "over 50% of dinners [Guessing]",
    },
    {
      key: "approvals",
      label: "Approval cards decided",
      value: `${c.approval_decided ?? 0} (${c.plan_accepted ?? 0} plans among them)`,
      target: "≤3 edits baseline: not instrumented until card editing ships",
    },
    {
      key: "undo_rate",
      label: "Undo rate on agent actions",
      value: aTotal === 0 ? "no data yet" : pct(aUndone, aTotal),
      target: "under 10% [Proposed]",
    },
    {
      key: "planning_time",
      label: "Time on plan + list screens",
      value: c.plan_screen_time || c.list_screen_time
        ? `${Math.round((dwell.total + listDwell.total) / 60 / METRIC_WINDOW_WEEKS)} min per week`
        : "no data yet",
      target: "baseline first, should fall over 8 weeks [Proposed]",
    },
    { key: "chat_turns", label: "Chat turns", value: `${c.chat_turn ?? 0}`, target: "context for the other rows" },
    { key: "instacart", label: "Lists sent to Instacart", value: `${c.instacart_link_created ?? 0}`, target: "baseline first" },
    { key: "active_weeks", label: "Weeks active (of last 8)", value: `${Number(activeWeeks?.n ?? 0)} of ${METRIC_WINDOW_WEEKS}`, target: "8-week retention [set after first cohort]" },
    { key: "setup", label: "Members added / consent changes", value: `${c.member_added ?? 0} / ${c.consent_changed ?? 0}`, target: "profile completion + opt-in rate [Setup]" },
  ];

  // --- product-wide funnel over OPTED-IN households only ---
  const pw = await db
    .select({
      optIns: sql<number>`count(distinct ${household.id}) filter (where ${household.analyticsOptIn})::int`,
      // signup is DERIVED here on purpose: a household cannot have opted in
      // before it existed, so "signups (window)" = opted-in households created
      // in the window. Same §15 count, honest provenance, no invented events.
      signups: sql<number>`count(distinct ${household.id}) filter (where ${household.analyticsOptIn} and ${household.createdAt} >= ${since} and ${household.createdAt} < ${now})::int`,
      tierPaid: sql<number>`count(*) filter (where ${analyticsEvent.event} = 'tier_changed' and ${analyticsEvent.props} ->> 'to' = 'household')::int`,
      accepted: sql<number>`count(*) filter (where ${analyticsEvent.event} = 'plan_accepted')::int`,
    })
    .from(household)
    .leftJoin(analyticsEvent, and(eq(analyticsEvent.householdId, household.id), gte(analyticsEvent.occurredAt, since), lt(analyticsEvent.occurredAt, now)));
  const p = pw[0];
  base.productMetrics = [
    { key: "pw_opt_in", label: "Households opted into analytics", value: `${Number(p?.optIns ?? 0)}`, target: "opt-in is voluntary; counts only cover these" },
    { key: "pw_signups", label: "Signups (window; derived from opted-in household creation dates)", value: `${Number(p?.signups ?? 0)}`, target: "visit-to-signup rate needs site visits, not tracked (NF-P2)" },
    { key: "pw_paid", label: "Free → household upgrades", value: `${Number(p?.tierPaid ?? 0)}`, target: "% choosing the household plan [Funnel]" },
    { key: "pw_accept", label: "Plans accepted (all opted-in homes)", value: `${Number(p?.accepted ?? 0)}`, target: "60% acceptance [Guessing]" },
  ];
  return base;
}
