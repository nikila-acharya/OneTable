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
import { serverError } from "../../../../../lib/api/errors";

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

/** POST /api/plans/[planId]/regenerate {scope:{kind,date?,mealType?}, nonce?} — keeps locked slots. */
import { regenerate, type RegenerateScope } from "@/lib/planning/actions";

const KINDS = new Set(["week", "day", "meal_type"]);

export async function POST(req: Request, ctx: { params: Promise<{ planId: string }> }) {
  try {
    const { householdId } = await requireUser();
    const { planId } = await ctx.params;
    const body = (await req.json().catch(() => null)) as { scope?: unknown; nonce?: unknown } | null;
    const scope = body?.scope as RegenerateScope | undefined;
    if (!scope || typeof scope.kind !== "string" || !KINDS.has(scope.kind)) {
      return NextResponse.json({ error: "scope_required", message: "scope.kind must be week, day or meal_type" }, { status: 422 });
    }
    if (scope.kind === "day" && typeof scope.date !== "string") return NextResponse.json({ error: "date_required" }, { status: 422 });
    if (scope.kind === "meal_type" && typeof scope.mealType !== "string") return NextResponse.json({ error: "meal_type_required" }, { status: 422 });
    const nonce = typeof body?.nonce === "number" && Number.isFinite(body.nonce) ? Math.trunc(body.nonce) : undefined;
    const res = await regenerate(getDb(), householdId, planId, scope, { nonce });
    return NextResponse.json(res);
  } catch (e) {
    return actionError(e, "api/plans/regenerate");
  }
}
