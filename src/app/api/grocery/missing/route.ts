/**
 * POST /api/grocery/missing — WP-5.4 "Add missing items to groceries".
 * Body {items: string[]}: the raw ingredient lines the cook tapped as run-out
 * (max 25 per call). A user-UI write like the pantry tick — the household is
 * editing its OWN current list; no agent tool, no approval card.
 * 200 {listId, version, added, restored, already}; 400 shape/over-cap;
 * 409 no_list (week not approved/no draft yet) or empty_selection; 401 no session.
 */
import { NextResponse } from "next/server";
import { requireUser, AuthenticationError } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { MISSING_ITEMS_MAX, addMissingItems, GroceryError } from "@/lib/grocery/service";
import { serverError } from "../../../../lib/api/errors";

export async function POST(req: Request) {
  try {
    const { householdId } = await requireUser();
    let body: { items?: unknown };
    try {
      body = (await req.json()) as typeof body;
    } catch {
      return NextResponse.json({ error: "bad_json" }, { status: 400 });
    }
    const items = body?.items;
    if (!Array.isArray(items) || items.length === 0 || items.length > MISSING_ITEMS_MAX) {
      return NextResponse.json({ error: "bad_request", message: `items must be 1-${MISSING_ITEMS_MAX} ingredient lines` }, { status: 400 });
    }
    const res = await addMissingItems(getDb(), householdId, items as string[]);
    return NextResponse.json(res);
  } catch (e) {
    if (e instanceof AuthenticationError) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
    if (e instanceof GroceryError) {
      const status = e.code === "no_list" || e.code === "empty_selection" ? 409 : 400;
      return NextResponse.json({ error: e.code, message: e.message }, { status });
    }
    return serverError("api/grocery/missing", e);
  }
}
