/**
 * POST /api/plans/[planId]/checkoff {date} — WP-6.1 bulk day check-off:
 * marks the day's breakfast/lunch/snack slots done in one A-level action
 * (dinner keeps its own one-tap per PRD 5.6). Thin route.
 * Statuses: 200 ok (changed may be 0 — idempotent); 401; 404 not this
 * household's plan; 422 missing/invalid date.
 */
import { NextResponse } from "next/server";
import { requireUser, AuthenticationError } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { checkoffDay, OutcomeError } from "@/lib/tracking/outcome";
import { serverError } from "../../../../../lib/api/errors";

export async function POST(req: Request, ctx: { params: Promise<{ planId: string }> }) {
  try {
    const { householdId } = await requireUser();
    const { planId } = await ctx.params;
    const body = (await req.json().catch(() => null)) as { date?: unknown } | null;
    const date = typeof body?.date === "string" ? body.date : "";
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return NextResponse.json({ error: "date_required" }, { status: 422 });
    const res = await checkoffDay(getDb(), householdId, planId, date);
    return NextResponse.json(res);
  } catch (e) {
    if (e instanceof AuthenticationError) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
    if (e instanceof OutcomeError) return NextResponse.json({ error: e.code, message: e.message }, { status: e.code === "not_found" ? 404 : 409 });
    return serverError("api/plans/checkoff", e);
  }
}
