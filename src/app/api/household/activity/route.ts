/**
 * /api/household/activity — WP-6.3/WP-6.4 user-UI surface (R5 slice E2).
 *
 * GET:  this week's activity state (per member: HHS band, goal, check-in) plus
 *       the visible tips. Never health data: EX01/EX02 are movement guidance
 *       only, and the response carries no memberHealth rows.
 * POST: one-tap actions by the household ITSELF (user-UI writes like the
 *       pantry tick / grocery/missing — no agent, no approval card, no LLM):
 *   {memberId, action:"checkin", status:"met"|"partly"|"not_this_week"}
 *   {memberId, action:"goal", minutesPerWeek?, strengthDays?}  (EX01 opt-in;
 *       the band is DERIVED from the member's age, never from the client;
 *       out-of-band adult numbers are refused 400 with the band in the copy)
 *   {memberId, action:"goal-off"}  (stop tracking)
 * 401 no session; 400 bad shape / out-of-band target; 404 member_not_found.
 */
import { NextResponse } from "next/server";
import { requireUser, AuthenticationError } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { serverError } from "../../../../lib/api/errors";
import {
  ActivityError,
  CHECKIN_STATUSES,
  householdActivityState,
  loadActivityGuidelines,
  recordCheckin,
  removeActivityGoal,
  setActivityGoal,
  type CheckinStatus,
} from "@/lib/activity/service";
import { listTips } from "@/lib/activity/tips";
import { householdTimezone } from "@/lib/agents/activity-tools";

export async function GET() {
  try {
    const { householdId } = await requireUser();
    const db = getDb();
    const tz = await householdTimezone(db, householdId);
    const [state, tips] = await Promise.all([
      householdActivityState(db, householdId, tz),
      listTips(db, { limit: 6 }),
    ]);
    const g = loadActivityGuidelines();
    return NextResponse.json({
      weekStart: state[0]?.weekStart ?? null,
      members: state,
      tips: tips.tips.map((t) => ({ text: t.text, sourceLabel: t.sourceLabel, sourceUrl: t.sourceUrl, origin: t.origin })),
      hiddenPoolCount: tips.hiddenPool,
      guidance: {
        adult: {
          minutesMin: g.adult.minutesPerWeekMin,
          minutesMax: g.adult.minutesPerWeekMax,
          strengthDaysMin: g.adult.strengthDaysMin,
          source: g.adult.source.name,
        },
        child: { minutesPerDay: g.child.minutesPerDay, source: g.child.source.name },
        under6: { guidance: g.under6.guidance, source: g.under6.source.name },
      },
    });
  } catch (e) {
    if (e instanceof AuthenticationError) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
    return serverError("api/household/activity", e);
  }
}

export async function POST(req: Request) {
  try {
    const { householdId } = await requireUser();
    let body: Record<string, unknown>;
    try {
      body = (await req.json()) as Record<string, unknown>;
    } catch {
      return NextResponse.json({ error: "bad_json" }, { status: 400 });
    }
    const memberId = typeof body.memberId === "string" ? body.memberId : "";
    const action = typeof body.action === "string" ? body.action : "";
    if (!memberId || !action) return NextResponse.json({ error: "bad_request" }, { status: 400 });
    const db = getDb();
    const tz = await householdTimezone(db, householdId);
    const at = new Date();
    const state = await householdActivityState(db, householdId, tz, at);
    const mine = state.find((s) => s.memberId === memberId);
    if (!mine) return NextResponse.json({ error: "member_not_found" }, { status: 404 });

    if (action === "checkin") {
      const status = String(body.status ?? "");
      if (!CHECKIN_STATUSES.includes(status as CheckinStatus)) {
        return NextResponse.json({ error: "bad_status" }, { status: 400 });
      }
      const r = await recordCheckin(db, {
        householdId,
        memberId,
        weekStart: mine.weekStart,
        status: status as CheckinStatus,
      });
      return NextResponse.json({ ok: true, created: r.created, weekStart: mine.weekStart });
    }
    if (action === "goal") {
      const minutes = body.minutesPerWeek === undefined ? undefined : Number(body.minutesPerWeek);
      const strength = body.strengthDays === undefined ? undefined : Number(body.strengthDays);
      const r = await setActivityGoal(db, {
        householdId,
        memberId,
        weekStart: mine.weekStart,
        band: mine.band, // derived from the member's age — the client cannot pick it
        // Adult bands alone take numbers; child/under6 client-supplied figures
        // are DROPPED here so they can never reach a card or a row.
        minutesPerWeek: mine.band === "adult" ? minutes : undefined,
        strengthDays: mine.band === "adult" ? strength : undefined,
        at,
      });
      return NextResponse.json({ ok: true, created: r.created, goalId: r.goalId });
    }
    if (action === "goal-off") {
      const removed = await removeActivityGoal(db, { householdId, memberId, weekStart: mine.weekStart });
      return NextResponse.json({ ok: true, removed });
    }
    return NextResponse.json({ error: "bad_action" }, { status: 400 });
  } catch (e) {
    if (e instanceof AuthenticationError) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
    if (e instanceof ActivityError) {
      const status = e.code === "member_not_found" ? 404 : 400;
      return NextResponse.json({ error: e.code, message: e.message }, { status });
    }
    return serverError("api/household/activity", e);
  }
}
