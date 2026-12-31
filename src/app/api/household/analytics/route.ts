/**
 * GET/PATCH /api/household/analytics — R6 slice F3 (WP-7.4): the opt-in
 * latch itself, as a user-UI write (pantry-tick class: no agent, no approval
 * card — this is the human's own privacy switch, PRD 5.0 settings surface).
 *
 *   GET   → { optIn, rows }                 // rows = stored events today
 *   PATCH → body { optIn: true|false }      → { optIn, rows|deleted }
 *
 * Turning it ON starts recording from that moment (history is not invented).
 * Turning it OFF deletes every stored event in the SAME request — the opt-in
 * is a lease, not a gift, and the DELETE is the implementation of that
 * sentence. Both responses report the real row counts, never a promise.
 */
import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { requireUser, AuthenticationError } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { household } from "../../../../../db/schema";
import { analyticsRowCount, deleteAnalyticsEvents } from "@/lib/analytics/track";
import { serverError } from "@/lib/api/errors";

export async function GET() {
  try {
    const { householdId } = await requireUser();
    const db = getDb();
    const [hh] = await db
      .select({ optIn: household.analyticsOptIn })
      .from(household)
      .where(eq(household.id, householdId))
      .limit(1);
    const rows = await analyticsRowCount(db, householdId);
    return NextResponse.json({ optIn: hh?.optIn ?? false, rows });
  } catch (e) {
    if (e instanceof AuthenticationError) {
      return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
    }
    return serverError("api/household/analytics", e);
  }
}

export async function PATCH(req: Request) {
  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "invalid_json" }, { status: 400 });
  }

  const optIn = body.optIn;
  if (typeof optIn !== "boolean") {
    return NextResponse.json({ error: "optIn_required_boolean" }, { status: 400 });
  }

  try {
    const { householdId } = await requireUser();
    const db = getDb();
    await db
      .update(household)
      .set({ analyticsOptIn: optIn })
      .where(eq(household.id, householdId));

    if (!optIn) {
      const deleted = await deleteAnalyticsEvents(db, householdId);
      return NextResponse.json({ optIn: false, deleted });
    }
    const rows = await analyticsRowCount(db, householdId);
    return NextResponse.json({ optIn: true, rows });
  } catch (e) {
    if (e instanceof AuthenticationError) {
      return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
    }
    return serverError("api/household/analytics", e);
  }
}
