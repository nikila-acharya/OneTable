/**
 * GET /api/cron/weekly-plan — the AG02 trigger (R3 slice C1 / WP-4.9).
 *
 * NOT an agent endpoint: this is the deterministic dispatcher wake-up that
 * Vercel Cron calls on the schedule declared in vercel.json (the queue-less
 * equivalent of a pg-boss scheduled job in this deployment; see the ADR-style
 * note in src/lib/agents/weekly-cycle.ts). For every household whose own
 * scheduled occurrence (AG06 per-household day/hour, default Sunday 09:00
 * local) passed within the due window it runs the weekly cycle: Weekly
 * Reviewer → draft_plan → accept_plan card in the Inbox (or the draft_plan
 * card itself when the household moved drafting to "ask me first"). The cycle
 * itself is idempotent (recent scheduled run = already_ran), so an accidental
 * double-fire changes nothing.
 *
 * Auth: Vercel's cron convention — Authorization: Bearer $CRON_SECRET.
 *  - CRON_SECRET unset  → 503 (never an open endpoint by default)
 *  - header missing/wrong → 401
 * No session: the cron runner is not a household user.
 */
import { NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { listDueHouseholds, runWeeklyPlanningCycle } from "@/lib/agents/weekly-cycle";
import { serverError } from "@/lib/api/errors";

export const maxDuration = 60;

const MAX_HOUSEHOLDS_PER_SCAN = 10;

export async function GET(req: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    return NextResponse.json({ error: "cron_not_configured" }, { status: 503 });
  }
  const auth = req.headers.get("authorization") ?? "";
  if (auth !== `Bearer ${secret}`) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  try {
    const db = getDb();
    const now = () => new Date();
    const due = await listDueHouseholds(db, { now });
    const results = [];
    for (const h of due.slice(0, MAX_HOUSEHOLDS_PER_SCAN)) {
      try {
        const r = await runWeeklyPlanningCycle(db, h.householdId, { now });
        results.push({ householdId: r.householdId, code: r.code, weekStart: r.weekStart ?? null, approvalId: r.approvalId ?? null });
      } catch {
        // One household's failure must not starve the rest of the scan; the
        // failed agent_run row (status 'failed') carries the detail, and the
        // next daily scan retries within the due window.
        results.push({ householdId: h.householdId, code: "failed" });
      }
    }
    return NextResponse.json({
      ok: true,
      due: due.length,
      processed: results.length,
      results,
      deferred: Math.max(0, due.length - results.length),
    });
  } catch (e) {
    return serverError("api/cron/weekly-plan", e);
  }
}
