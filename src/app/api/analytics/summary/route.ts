/**
 * GET /api/analytics/summary — R6 slice F3 (WP-7.4): the Section 15 metrics
 * + agent cost dashboard for the signed-in household. Shape is documented in
 * docs/API-REFERENCE.md; householdMetrics/productMetrics are display-ready
 * rows (label/value/target), agents + cost + budget power the cost table.
 *
 * The agent cost roll-up is ALWAYS available — it is the household's own
 * product usage from agent_run, not the analytics ledger. The event-derived
 * metrics (householdMetrics/productMetrics) are empty arrays while the
 * household is opted out, with `optIn:false` and `rows:0` saying so plainly.
 * No route reads another household's numbers.
 */
import { NextResponse } from "next/server";
import { requireUser, AuthenticationError } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { householdSummary } from "@/lib/analytics/summary";
import { serverError } from "@/lib/api/errors";

export async function GET() {
  try {
    const { householdId } = await requireUser();
    const summary = await householdSummary(getDb(), householdId);
    return NextResponse.json(summary);
  } catch (e) {
    if (e instanceof AuthenticationError) {
      return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
    }
    return serverError("api/analytics/summary", e);
  }
}
