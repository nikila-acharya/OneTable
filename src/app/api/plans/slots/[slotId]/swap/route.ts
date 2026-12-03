/**
 * WP-3.6 planner actions (thin route: the work lives in src/lib/planning/actions.ts,
 * like every other route in this app). Session -> household, never body.
 * Statuses: 200 ok; 401 no session; 404 not this household's row;
 * 409 state conflict (locked slot / already current / nothing to redraw / undo closed);
 * 422 a write refused by the safety pool; 501 pool cannot serve right now.
 */
import { NextResponse } from "next/server";
import { requireUser, AuthenticationError } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { PlanActionError } from "@/lib/planning/actions";
import { PlanError } from "@/lib/planning/firstPlan";
import { serverError } from "../../../../../../lib/api/errors";

export const CODE_STATUS: Record<string, number> = {
  not_found: 404,
  slot_locked: 409,
  already_current: 409,
  no_alternates: 409,
  not_reversible: 409,
  window_closed: 409,
  recipe_not_pool_safe: 422,
};

export function actionError(e: unknown, tag: string) {
  if (e instanceof AuthenticationError) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
  if (e instanceof PlanActionError) return NextResponse.json({ error: e.code, message: e.message }, { status: CODE_STATUS[e.code] ?? 400 });
  if (e instanceof PlanError) return NextResponse.json({ error: e.code, message: e.message, ...(e.detail ? { detail: e.detail } : {}) }, { status: e.code === "pool_blocked" ? 501 : 409 });
  return serverError(tag, e);
}

/** POST /api/plans/slots/[slotId]/swap {recipeId} — A-level, logged, undoable. */
import { applySwap } from "@/lib/planning/actions";

export async function POST(req: Request, ctx: { params: Promise<{ slotId: string }> }) {
  try {
    const { householdId } = await requireUser();
    const { slotId } = await ctx.params;
    const body = (await req.json().catch(() => null)) as { recipeId?: unknown } | null;
    const recipeId = typeof body?.recipeId === "string" ? body.recipeId : "";
    if (!recipeId) return NextResponse.json({ error: "recipe_id_required" }, { status: 422 });
    const res = await applySwap(getDb(), householdId, slotId, recipeId);
    return NextResponse.json(res);
  } catch (e) {
    return actionError(e, "api/plans/slots/swap");
  }
}
