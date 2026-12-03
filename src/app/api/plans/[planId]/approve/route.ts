/**
 * POST /api/plans/[planId]/approve — mark the drafted week approved (MP02).
 * Idempotent; A-level when the status actually changes; undoable (AG05).
 * Statuses: 200 {actionId, status}; 401; 404 foreign/unknown plan.
 */
import { NextResponse } from "next/server";
import { requireUser, AuthenticationError } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { approvePlan, PlanActionError } from "@/lib/planning/actions";
import { serverError } from "../../../../../lib/api/errors";

export async function POST(_req: Request, ctx: { params: Promise<{ planId: string }> }) {
  try {
    const { householdId } = await requireUser();
    const { planId } = await ctx.params;
    const res = await approvePlan(getDb(), householdId, planId);
    return NextResponse.json(res);
  } catch (e) {
    if (e instanceof AuthenticationError) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
    if (e instanceof PlanActionError) return NextResponse.json({ error: e.code, message: e.message }, { status: e.code === "not_found" ? 404 : 409 });
    return serverError("api/plans/approve", e);
  }
}
