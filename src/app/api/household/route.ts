/**
 * /api/household — the household row itself, for the settings page (WP-1.5/PV03).
 *
 * GET:    summary for /settings (name, timezone, member count — never health).
 * DELETE: "Delete household and all data" (PV03). Removes members, recipes,
 *         plans, lists, consents, agent memory, conversations and action logs,
 *         then the household — through the same service the DB-wide erasure
 *         test proves (src/lib/consent/erase.ts), so the HTTP seam adds no
 *         second deletion path to drift. Requires a session AND the exact
 *         confirmation phrase in the body, because nothing here is recoverable.
 *
 * Sessions are JWTs (Credentials provider cannot use database sessions): the
 * sign-in token cannot be revoked from the server, so the client signs out on
 * success and AUTH_SESSION_MAX_AGE_SECONDS (<= 900, pinned by a test) is the
 * revocation window. Statuses: 200; 400 confirmation_mismatch; 401.
 */
import { NextResponse } from "next/server";
import { AuthenticationError, requireUser } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { eraseHousehold } from "@/lib/consent/erase";
import { count, eq } from "drizzle-orm";
import { household, member } from "../../../../db/schema";
import { serverError } from "../../../lib/api/errors";

/** The exact phrase the settings UI shows and checks. Compared verbatim after
 *  trimming — capitalisation IS the friction, so no case-folding. */
export const ERASE_CONFIRMATION = "DELETE MY DATA";

export async function GET() {
  try {
    const { householdId } = await requireUser();
    const db = getDb();
    const [hh] = await db
      .select({ name: household.name, timezone: household.timezone })
      .from(household)
      .where(eq(household.id, householdId));
    if (!hh) return NextResponse.json({ error: "not_found" }, { status: 404 });
    const [m] = await db
      .select({ n: count() })
      .from(member)
      .where(eq(member.householdId, householdId));
    return NextResponse.json({ name: hh.name, timezone: hh.timezone, members: Number(m?.n ?? 0) });
  } catch (e) {
    if (e instanceof AuthenticationError) {
      return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
    }
    return serverError("api/household GET", e);
  }
}

export async function DELETE(req: Request) {
  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "invalid_json" }, { status: 400 });
  }

  try {
    const { householdId } = await requireUser();

    const confirmation = typeof body.confirmation === "string" ? body.confirmation.trim() : "";
    if (confirmation !== ERASE_CONFIRMATION) {
      // Same code for missing and mismatched: the check is exact, and echoing
      // what WAS expected only helps an automated guesser — the UI already shows it.
      return NextResponse.json({ error: "confirmation_mismatch" }, { status: 400 });
    }

    await eraseHousehold(getDb(), householdId);
    return NextResponse.json({ deleted: true });
  } catch (e) {
    if (e instanceof AuthenticationError) {
      return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
    }
    return serverError("api/household DELETE", e);
  }
}
