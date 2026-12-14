/**
 * /api/agents/settings — AG06 autonomy settings + agent pause (WP-4.10, slice C2).
 *
 * GET   the household's full AG06 view: pause state, the demotable A-level
 *       tools with their current effective level, the scheduled run day/hour,
 *       quiet hours and the nudge cap. The AG06 page renders exactly this.
 * PATCH a partial update. This route — not the client, not the registry — is
 *       the validation authority: askFirstTools may contain ONLY manifest-A
 *       names (PRD 7.2: down-only; a promotion attempt or an X name is a 400
 *       that never reaches the table). Bounds mirror the DB checks.
 *
 * The settings take effect where agent runs are BUILT, not here: the chat
 * route and the weekly dispatcher load them on every run (no cache), so the
 * next message after a PATCH already respects it. Approving/undoing existing
 * inbox cards is a User action and stays available while paused — pausing
 * turns off AGENT runs, not the manual app (PRD 8, AG06).
 */
import { NextResponse } from "next/server";
import { AuthenticationError, requireUser } from "@/lib/auth";
import { getDb } from "@/lib/db";
import {
  AgentSettingsError,
  DEMOTABLE_TOOLS,
  loadAgentSettings,
  updateAgentSettings,
  type AgentSettingsPatch,
} from "@/lib/agents/settings";
import { serverError } from "@/lib/api/errors";

function errorResponse(e: unknown): Response | null {
  if (e instanceof AuthenticationError) {
    return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
  }
  if (e instanceof AgentSettingsError) {
    const status = e.code === "household_not_found" ? 404 : 400;
    return NextResponse.json({ error: e.code }, { status });
  }
  return null;
}

export async function GET() {
  try {
    const { householdId } = await requireUser();
    const s = await loadAgentSettings(getDb(), householdId);
    const demoted = new Set(s.askFirstTools);
    return NextResponse.json({
      agentPaused: s.agentPaused,
      weeklyRunWeekday: s.weeklyRunWeekday,
      weeklyRunHour: s.weeklyRunHour,
      quietStartMinute: s.quietStartMinute,
      quietEndMinute: s.quietEndMinute,
      nudgeCapPerDay: s.nudgeCapPerDay,
      // The ONLY rows the page may offer a toggle for (down-only, PRD 7.2).
      // level = what the agent will actually do under the current settings.
      tools: DEMOTABLE_TOOLS.map((name) => ({
        name,
        defaultLevel: "A" as const,
        level: demoted.has(name) ? ("P" as const) : ("A" as const),
      })),
    });
  } catch (e) {
    return errorResponse(e) ?? serverError("api/agents/settings GET", e);
  }
}

export async function PATCH(req: Request) {
  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "invalid_json" }, { status: 400 });
  }

  try {
    const { householdId } = await requireUser();
    const KEYS = [
      "agentPaused",
      "askFirstTools",
      "weeklyRunWeekday",
      "weeklyRunHour",
      "quietStartMinute",
      "quietEndMinute",
      "nudgeCapPerDay",
    ] as const;
    const patch: AgentSettingsPatch = {};
    for (const k of KEYS) {
      if (k in body) patch[k] = body[k];
    }
    if (Object.keys(patch).length === 0) {
      return NextResponse.json({ error: "empty_patch" }, { status: 400 });
    }
    const s = await updateAgentSettings(getDb(), householdId, patch);
    return NextResponse.json({
      agentPaused: s.agentPaused,
      askFirstTools: s.askFirstTools,
      weeklyRunWeekday: s.weeklyRunWeekday,
      weeklyRunHour: s.weeklyRunHour,
      quietStartMinute: s.quietStartMinute,
      quietEndMinute: s.quietEndMinute,
      nudgeCapPerDay: s.nudgeCapPerDay,
      demotableTools: DEMOTABLE_TOOLS,
      // What each offered tool actually does under the fresh settings: 'P' for
      // demoted, 'A' otherwise (this list is the manifest-A set by
      // construction, so no third value is possible).
      levels: Object.fromEntries(
        DEMOTABLE_TOOLS.map((n) => [n, new Set(s.askFirstTools).has(n) ? ("P" as const) : ("A" as const)]),
      ),
    });
  } catch (e) {
    return errorResponse(e) ?? serverError("api/agents/settings PATCH", e);
  }
}
