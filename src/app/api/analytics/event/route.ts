/**
 * POST /api/analytics/event — R6 slice F3 (WP-7.4): the dwell-time beacon.
 * Body: { event: "plan_screen_time"|"list_screen_time", props:{seconds} }.
 *
 * This route exists ONLY for the two client-observable events in the registry
 * (screen dwell — the server cannot see when a tab goes idle). Every other
 * §15 event is written by server code at the real product seam, so nothing a
 * browser can forge here can invent a signup, a plan, or an approval: an
 * event name outside BEACON_ONLY_EVENTS is rejected, never stored.
 *
 * Opted-out households get 200 { tracked:false } (the beacon is fire-and-
 * forget from our own UI; a 4xx would only create retry noise). Bounds on
 * `seconds` and the sanitizer live in the registry, not duplicated here.
 */
import { NextResponse } from "next/server";
import { requireUser, AuthenticationError } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { trackEvent } from "@/lib/analytics/track";
import { isAnalyticsEventName, BEACON_ONLY_EVENTS } from "@/lib/analytics/events";
import { serverError } from "@/lib/api/errors";

export async function POST(req: Request) {
  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "invalid_json" }, { status: 400 });
  }

  const event = body.event;
  if (!isAnalyticsEventName(event) || !(BEACON_ONLY_EVENTS as readonly string[]).includes(event)) {
    return NextResponse.json({ error: "event_not_allowed" }, { status: 400 });
  }

  try {
    const { householdId } = await requireUser();
    const props = typeof body.props === "object" && body.props !== null ? (body.props as Record<string, unknown>) : {};
    const res = await trackEvent(getDb(), householdId, event, props);
    return NextResponse.json({ tracked: res.tracked, reason: res.reason });
  } catch (e) {
    if (e instanceof AuthenticationError) {
      return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
    }
    return serverError("api/analytics/event", e);
  }
}
