/**
 * WP-7.2 (second half) — per-tier monthly agent budgets.
 *
 * PRD §10.4 declared these for ages and PRD 5.1 line 184 said so plainly:
 * "the PRD-declared monthly caps (`AGENT_MONTHLY_TOKEN_BUDGET_FREE` /
 * `_HOUSEHOLD`) are read by no code… no reason to add them before M7."
 * It is M7 — this is the code that reads them. The §10.4 names are the
 * contract verbatim (env-contract rule: no invented variants), and
 * `src/agent/env-contract.test.ts` is the precedent that an env contract
 * without a precedence test regresses the moment someone retypes a name —
 * tests/agents/r6-budget.test.ts is that test.
 *
 * Semantics:
 *  - UNSET / blank / unparseable = NO cap. That is the deployed default
 *    (nothing is set on Vercel today), and the app behaves exactly as it did
 *    before this file existed. An invalid value is treated as unset, never
 *    as zero — a typo must not silently disable the agent team.
 *  - "0" IS a cap (and always exceeded): explicit intent to turn agents off
 *    by budget is a legitimate config, distinct from "unset".
 *  - The window is the calendar month in UTC — shared by every household and
 *    assertable without tz math; the refusal copy says "resets on the 1st".
 *  - Usage = SUM(agent_run.tokens) for the household over the window, ALL
 *    statuses included: a failed run's tokens were really spent.
 *
 * NF-10 is the whole point: over budget, the app stays fully usable BY HAND
 * and SAYS SO — the chat refusal is deterministic (no run, no LLM call), the
 * weekly cycle reports its own code, and every manual surface is untouched.
 */
import { and, eq, gte, lt, sql } from "drizzle-orm";
import { agentRun, household as householdTable } from "../../../db/schema";
import type { Db } from "../db";
import type { Tier } from "../tier/limits";

export const BUDGET_ENV_NAMES = {
  free: "AGENT_MONTHLY_TOKEN_BUDGET_FREE",
  household: "AGENT_MONTHLY_TOKEN_BUDGET_HOUSEHOLD",
} as const;

/** Non-negative integer or null (= no cap). "0" is a real cap. */
export function parseBudget(value: string | undefined): number | null {
  const v = value?.trim();
  if (!v || !/^\d+$/.test(v)) return null;
  const n = Number(v);
  return Number.isSafeInteger(n) ? n : null;
}

export function monthlyTokenBudgetFor(
  tier: Tier,
  env: NodeJS.ProcessEnv = process.env,
): number | null {
  return parseBudget(env[BUDGET_ENV_NAMES[tier]]);
}

/** True when EITHER tier declares a cap — the guards call this first so the
 *  deployed default (nothing set) costs zero DB queries per turn. */
export function anyBudgetConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return (
    parseBudget(env[BUDGET_ENV_NAMES.free]) !== null ||
    parseBudget(env[BUDGET_ENV_NAMES.household]) !== null
  );
}

/** [first instant of the current UTC month, first instant of next) — the cap
 *  window. Kept in one place so chat and the cycle cannot disagree. */
export function currentMonthUtcRange(now: Date = new Date()): [Date, Date] {
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  return [start, end];
}

export async function tokensThisMonth(
  db: Db,
  householdId: string,
  now: Date = new Date(),
): Promise<number> {
  const [start, end] = currentMonthUtcRange(now);
  const [row] = await db
    .select({
      used: sql<number>`coalesce(sum(${agentRun.tokens}), 0)::int`,
    })
    .from(agentRun)
    .where(
      and(
        eq(agentRun.householdId, householdId),
        gte(agentRun.createdAt, start),
        lt(agentRun.createdAt, end),
      ),
    );
  return row?.used ?? 0;
}

export interface HouseholdBudgetState {
  tier: Tier;
  /** null = no cap configured for this tier (the deployed default). */
  cap: number | null;
  used: number;
  exceeded: boolean;
}

/** Compute the state for an already-loaded tier (cycle + status use this).
 *  `used` is always the REAL month sum — reporting 0 when no cap is set
 *  would be a lie; the per-turn cost guard lives in the CALLERS
 *  (`anyBudgetConfigured()` before turn.ts ever gets here), not by
 *  short-circuiting this function. */
export async function budgetStateForTier(
  db: Db,
  householdId: string,
  tier: Tier,
  opts: { env?: NodeJS.ProcessEnv; now?: Date } = {},
): Promise<HouseholdBudgetState> {
  const cap = monthlyTokenBudgetFor(tier, opts.env ?? process.env);
  const used = await tokensThisMonth(db, householdId, opts.now ?? new Date());
  return { tier, cap, used, exceeded: cap !== null && used >= cap };
}

/** Chat path: tier is not loaded yet, so load it here. Returns null when the
 *  household row is gone (caller has bigger problems than a budget). */
export async function householdBudgetState(
  db: Db,
  householdId: string,
  opts: { env?: NodeJS.ProcessEnv; now?: Date } = {},
): Promise<HouseholdBudgetState | null> {
  const [hh] = await db
    .select({ tier: householdTable.tier })
    .from(householdTable)
    .where(eq(householdTable.id, householdId));
  if (!hh) return null;
  return budgetStateForTier(db, householdId, hh.tier as Tier, opts);
}

export const BUDGET_REFUSAL_COPY =
  "This month's agent budget for your plan is used up, so I did nothing with that — it resets on the 1st. Everything else in the app works exactly as usual: plans, lists, cooking and check-offs are all still yours.";
