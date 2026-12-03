/**
 * POST /api/plans/actions/[actionId]/undo — restore the week to its state before
 * a planner action (swap/lock/regenerate). Household scoping is a join through
 * agent_run; a foreign action id reads as not_found. AG05: 7-day window.
 * Statuses: 200 {reverted:true}; 401; 404; 409 not reversible or window closed.
 */
import { NextResponse } from "next/server";
import { requireUser, AuthenticationError } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { revertSlotAction } from "@/lib/planning/actions";
import { serverError } from "../../../../../../lib/api/errors";

export async function POST(_req: Request, ctx: { params: Promise<{ actionId: string }> }) {
  try {
    const { householdId } = await requireUser();
    const { actionId } = await ctx.params;
    const outcome = await revertSlotAction(getDb(), householdId, actionId);
    if (outcome === "reverted") return NextResponse.json({ reverted: true });
    const status = outcome === "not_found" ? 404 : 409;
    return NextResponse.json({ error: outcome }, { status });
  } catch (e) {
    if (e instanceof AuthenticationError) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
    return serverError("api/plans/actions/undo", e);
  }
}
