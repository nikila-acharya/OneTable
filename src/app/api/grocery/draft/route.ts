/**
 * POST /api/grocery/draft — run draft_grocery_list over the accepted week
 * (WP-5.1). Household comes from the session, never the body; a foreign
 * planId reads as 404. 201 {listId, version, items, actionId};
 * 409 plan_not_accepted; 401; 500.
 */
import { NextResponse } from "next/server";
import { requireUser, AuthenticationError } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { draftGroceryList, GroceryError } from "@/lib/grocery/service";
import { serverError } from "../../../../lib/api/errors";

export async function POST(req: Request) {
  try {
    const { householdId } = await requireUser();
    let planId: string | undefined;
    try {
      const body = (await req.json()) as { planId?: string };
      planId = typeof body?.planId === "string" ? body.planId : undefined;
    } catch {
      /* empty body is fine: the newest plan is the default */
    }
    const res = await draftGroceryList(getDb(), householdId, { planId });
    return NextResponse.json(res, { status: 201 });
  } catch (e) {
    if (e instanceof AuthenticationError) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
    if (e instanceof GroceryError) {
      const status = e.code === "no_plan" || e.code === "not_found" ? 404 : 409;
      return NextResponse.json({ error: e.code, message: e.message }, { status });
    }
    return serverError("api/grocery/draft", e);
  }
}
