/**
 * POST /api/plans/slots/[slotId]/outcome {outcome} — WP-6.1 meal check-off
 * (MP02). Thin route: the work lives in src/lib/tracking/outcome.ts.
 * A-level, action-logged, undoable via the existing undo route.
 * A "skipped" mark also creates a reflow DRAFT approval for the rest of the
 * day; its id comes back as reflowApprovalId (nothing is written to the week).
 * Statuses: 200 ok; 401 no session; 404 not this household's slot;
 * 422 unknown outcome value.
 */
import { NextResponse } from "next/server";
import { requireUser, AuthenticationError } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { OutcomeError, setSlotOutcome } from "@/lib/tracking/outcome";
import { PlanActionError } from "@/lib/planning/actions";
import { serverError } from "../../../../../../lib/api/errors";

const CODE_STATUS: Record<string, number> = {
  not_found: 404,
  unknown_outcome: 422,
};

export async function POST(req: Request, ctx: { params: Promise<{ slotId: string }> }) {
  try {
    const { householdId } = await requireUser();
    const { slotId } = await ctx.params;
    const body = (await req.json().catch(() => null)) as { outcome?: unknown } | null;
    if (typeof body?.outcome !== "string") return NextResponse.json({ error: "outcome_required" }, { status: 422 });
    const res = await setSlotOutcome(getDb(), householdId, slotId, body.outcome);
    return NextResponse.json(res);
  } catch (e) {
    if (e instanceof AuthenticationError) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
    if (e instanceof OutcomeError || e instanceof PlanActionError) {
      return NextResponse.json({ error: e.code, message: e.message }, { status: CODE_STATUS[e.code] ?? 409 });
    }
    return serverError("api/plans/slots/outcome", e);
  }
}
