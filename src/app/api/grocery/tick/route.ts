/**
 * POST /api/grocery/tick — the user's "we already have this" checkbox
 * (WP-5.2 pantry ticks). Agent never ticks; this endpoint is user-UI only.
 * Body {itemId, pantrySkip}. 200 {ok}; 404 foreign/unknown item; 400 shape.
 */
import { NextResponse } from "next/server";
import { requireUser, AuthenticationError } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { GroceryError, setPantryTick } from "@/lib/grocery/service";
import { serverError } from "../../../../lib/api/errors";

export async function POST(req: Request) {
  try {
    const { householdId } = await requireUser();
    let body: { itemId?: unknown; pantrySkip?: unknown };
    try {
      body = (await req.json()) as typeof body;
    } catch {
      return NextResponse.json({ error: "bad_json" }, { status: 400 });
    }
    if (typeof body.itemId !== "string" || typeof body.pantrySkip !== "boolean") {
      return NextResponse.json({ error: "bad_request" }, { status: 400 });
    }
    const res = await setPantryTick(getDb(), householdId, body.itemId, body.pantrySkip);
    return NextResponse.json(res);
  } catch (e) {
    if (e instanceof AuthenticationError) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
    if (e instanceof GroceryError) return NextResponse.json({ error: e.code, message: e.message }, { status: 404 });
    return serverError("api/grocery/tick", e);
  }
}
