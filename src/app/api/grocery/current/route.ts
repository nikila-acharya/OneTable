/**
 * GET /api/grocery/current — the household's newest aisle-grouped grocery list
 * (WP-5.2 Groceries tab read). 200 {view|null}; 401 no session.
 */
import { NextResponse } from "next/server";
import { requireUser, AuthenticationError } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { currentGroceryView } from "@/lib/grocery/service";
import { serverError } from "../../../../lib/api/errors";

export async function GET() {
  try {
    const { householdId } = await requireUser();
    const view = await currentGroceryView(getDb(), householdId);
    return NextResponse.json({ view });
  } catch (e) {
    if (e instanceof AuthenticationError) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
    return serverError("api/grocery/current", e);
  }
}
