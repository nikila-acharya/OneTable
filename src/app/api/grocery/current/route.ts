/**
 * GET /api/grocery/current — the household's newest aisle-grouped grocery list
 * (WP-5.2 Groceries tab read). 200 {view|null}; 401 no session.
 */
import { NextResponse } from "next/server";
import { requireUser, AuthenticationError } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { currentGroceryView } from "@/lib/grocery/service";
import { instacartEnabled } from "@/lib/grocery/instacart";
import { serverError } from "../../../../lib/api/errors";

export async function GET() {
  try {
    const { householdId } = await requireUser();
    const view = await currentGroceryView(getDb(), householdId);
    // R4: the Groceries tab is a client component; the server decides whether
    // the (mock) Instacart handoff exists at all.
    return NextResponse.json({ view, instacartEnabled: instacartEnabled() });
  } catch (e) {
    if (e instanceof AuthenticationError) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
    return serverError("api/grocery/current", e);
  }
}
