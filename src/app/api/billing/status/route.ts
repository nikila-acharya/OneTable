/**
 * GET /api/billing/status — R6 slice F2 (WP-7.2): one honest read of the
 * billing + budget state for the SIGNED-IN household, so /settings (and the
 * R7 demo) can show facts instead of vibes:
 *
 *   { tier, billing: { enabled, configured, liveKeysBlocked, missing[] },
 *     agentBudget: { cap, used, exceeded } }   // cap null = no cap configured
 *
 * `missing` lists ENV VARIABLE NAMES only — never values (the monitoring
 * status route set that rule: presence booleans, no echoes). `agentBudget.used`
 * is this household's own agent_run token sum for the current UTC calendar
 * month; no other household's number can be read through any billing route.
 */
import { NextResponse } from "next/server";
import { requireUser, AuthenticationError } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { billingConfigView } from "@/lib/billing/config";
import { householdBudgetState } from "@/lib/agents/budget";
import { serverError } from "@/lib/api/errors";

export async function GET() {
  try {
    const { householdId } = await requireUser();
    const budget = await householdBudgetState(getDb(), householdId);
    return NextResponse.json({
      tier: budget?.tier ?? null,
      billing: billingConfigView(),
      agentBudget: budget
        ? { cap: budget.cap, used: budget.used, exceeded: budget.exceeded }
        : null,
    });
  } catch (e) {
    if (e instanceof AuthenticationError) {
      return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
    }
    return serverError("api/billing/status", e);
  }
}
