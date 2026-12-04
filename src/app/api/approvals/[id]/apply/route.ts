/**
 * POST /api/approvals/[id]/apply — execute an ALREADY-APPROVED reflow draft
 * (WP-6.1). The decision route (POST /api/approvals/[id]) deliberately only
 * stores approve/decline; this route is the agent-side "apply" seam for the
 * one proposal kind the app can apply today: kind "reflow_day". It writes
 * through src/lib/tracking/outcome.ts as an A-level, undoable action, and
 * refuses double-apply. Household scoping comes from the approval row.
 * Statuses: 200 {actionId, changed}; 401; 404 no such (or foreign) proposal;
 * 409 not approved / already applied / nothing left to apply.
 */
import { NextResponse } from "next/server";
import { requireUser, AuthenticationError } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { applyReflowDraft, OutcomeError } from "@/lib/tracking/outcome";
import { serverError } from "../../../../../lib/api/errors";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function POST(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    const { householdId } = await requireUser();
    const { id } = await ctx.params;
    if (!UUID.test(id)) return NextResponse.json({ error: "not_found" }, { status: 404 });
    const res = await applyReflowDraft(getDb(), householdId, id);
    return NextResponse.json(res);
  } catch (e) {
    if (e instanceof AuthenticationError) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
    if (e instanceof OutcomeError) {
      const status = e.code === "not_found" ? 404 : 409;
      return NextResponse.json({ error: e.code, message: e.message }, { status });
    }
    return serverError("api/approvals/apply", e);
  }
}
