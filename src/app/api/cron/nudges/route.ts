/**
 * GET /api/cron/nudges — the AG03 trigger (R5 slice E1 / WP-6.2).
 *
 * The transport for the nudge scan, same convention as /api/cron/weekly-plan:
 * Vercel Cron calls it once daily (vercel.json — Vercel Hobby caps cron
 * granularity at one fire per day; the scan is idempotent and transport-
 * agnostic, so pointing a VPS worker at hourly is a config change, not a
 * code change); the queue-less equivalent of the PRD's pg-boss event job in
 * this deployment. For every unpaused household
 * the scan (src/lib/agents/nudges.ts):
 *  1. schedules whatever AG03 events are due (spoilage window, weekly
 *     check-in outstanding, import review backlog) — dedupe-keyed, so a
 *     re-fire changes nothing, and
 *  2. delivers pending nudges under the household's LIVE quiet hours + daily
 *     cap, with the Guardian output check before anything reaches the chat.
 *
 * Auth: Vercel's cron convention — Authorization: Bearer $CRON_SECRET.
 *  - CRON_SECRET unset   → 503 (never an open endpoint by default)
 *  - header missing/wrong → 401
 * No session: the cron runner is not a household user.
 */
import { NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { runNudgeScan } from "@/lib/agents/nudges";
import { serverError } from "@/lib/api/errors";

export const maxDuration = 60;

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
    const scan = await runNudgeScan(db);
    return NextResponse.json({
      ok: true,
      households: scan.households,
      scheduled: scan.results.reduce((n, r) => n + r.scheduled, 0),
      deduped: scan.results.reduce((n, r) => n + r.deduped, 0),
      sent: scan.results.reduce((n, r) => n + r.sent, 0),
      deferredQuiet: scan.results.reduce((n, r) => n + r.deferredQuiet, 0),
      deferredCap: scan.results.reduce((n, r) => n + r.deferredCap, 0),
      skipped: scan.results.reduce((n, r) => n + r.skipped, 0),
    });
  } catch (e) {
    return serverError("api/cron/nudges", e);
  }
}
