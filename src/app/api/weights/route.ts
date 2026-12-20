/**
 * /api/weights — the learned plan-learner weights, R5 slice E3 (WP-6.6,
 * PRD 5.6 L367 "the User can see, edit or reset" and 7.5).
 *
 *  GET     200 { weights } — every learned weight for the SIGNED-IN household
 *          with the dish resolved to its title (the same read-time rule as
 *          /api/memory; ids never leave as bare UUIDs).
 *  DELETE  body { key }   200 { reset: "one", removed } | 404 not_found
 *  DELETE  no body / {}   200 { reset: "all", removed }
 *
 * This is a user-UI write of the pantry-tick class (like POST /api/grocery/
 * missing and POST /api/household/activity): no agent, no approval card, no
 * run — a household clearing what was learned about it is a control, never
 * something an agent needs permission for. There is no POST/PATCH: humans
 * cannot author weight values either, only the Weekly Reviewer's bounded write
 * can (src/lib/agents/weights.ts), so this route only READS and REMOVES.
 */
import { NextResponse } from "next/server";
import { requireUser, AuthenticationError } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { listWeightsForUser, resetAllScoringWeights, resetScoringWeight } from "@/lib/agents/weights";
import { serverError } from "@/lib/api/errors";

const KEY_MAX = 120;

export async function GET() {
  try {
    const { householdId } = await requireUser();
    const weights = await listWeightsForUser(getDb(), householdId);
    return NextResponse.json({ weights });
  } catch (e) {
    if (e instanceof AuthenticationError) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
    return serverError("api/weights", e);
  }
}

export async function DELETE(req: Request) {
  try {
    const { householdId } = await requireUser();
    // A DELETE may legitimately carry no body at all (= reset all). But a
    // body that exists and does not parse is NOT the same thing — silently
    // treating "{oops" as "reset everything" would be a destructive typo —
    // so read the raw text first: empty = reset all, unparsable = 400.
    let text = "";
    try {
      text = await req.text();
    } catch {
      text = "";
    }
    if (!text.trim()) {
      const removed = await resetAllScoringWeights(getDb(), householdId);
      return NextResponse.json({ reset: "all", removed });
    }
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return NextResponse.json({ error: "bad_json" }, { status: 400 });
    }
    if (body.key === undefined || body.key === null) {
      const removed = await resetAllScoringWeights(getDb(), householdId);
      return NextResponse.json({ reset: "all", removed });
    }
    if (typeof body.key !== "string" || body.key.trim().length === 0 || body.key.length > KEY_MAX) {
      return NextResponse.json({ error: "bad_key", message: "key must be a short non-empty string" }, { status: 400 });
    }
    const removed = await resetScoringWeight(getDb(), householdId, body.key);
    if (removed === 0) return NextResponse.json({ error: "not_found" }, { status: 404 });
    return NextResponse.json({ reset: "one", key: body.key, removed });
  } catch (e) {
    if (e instanceof AuthenticationError) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
    return serverError("api/weights DELETE", e);
  }
}
