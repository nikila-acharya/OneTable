/**
 * POST /api/sample/week — WP-7.1 public sample week (PRD 5.7).
 *
 * The only product route that does NOT call requireUser(): the whole point is
 * a visitor without an account. It is read-only by construction (see
 * src/lib/sample/week.ts) — nothing is written for anyone. Body:
 *   { urls: string[] (max 3, each <= 2048 chars), seed?: integer 0..2147483646 }
 * Statuses: 200 {ok:true, week...} | {ok:false,...}; 400 invalid_request /
 * too_many_links; 500 rules/starter failure (serverError).
 * The fetch of visitor-pasted pages runs through the SAME robots-aware,
 * rate-limited fetcher the household importer uses, and social platforms are
 * refused before any network call (fetcher's own guard).
 */
import { NextResponse } from "next/server";
import { createFetcher } from "@/lib/intake/fetcher";
import { getDb } from "@/lib/db";
import { SAMPLE_MAX_LINKS, buildSampleWeek } from "@/lib/sample/week";
import { loadStarterRecipes } from "@/lib/sample/starter-pool";

export async function POST(req: Request) {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  }
  const input = (body ?? {}) as { urls?: unknown; seed?: unknown };
  if (input.urls !== undefined && !Array.isArray(input.urls)) {
    return NextResponse.json({ error: "invalid_request", detail: "urls must be a list" }, { status: 400 });
  }
  const urls = (input.urls ?? []) as unknown[];
  if (urls.length > SAMPLE_MAX_LINKS) {
    return NextResponse.json({ error: "too_many_links", detail: `up to ${SAMPLE_MAX_LINKS} links` }, { status: 400 });
  }

  // A per-request fetcher: its robots cache and host throttle live only as
  // long as this build runs. Nothing identifies the visitor between requests.
  const fetcher = createFetcher({ fetchImpl: fetch, now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) });
  try {
    const result = await buildSampleWeek(
      { urls, seed: input.seed },
      {
        fetchPage: (u) => fetcher.fetchPage(u),
        loadStarterPool: async () => (await loadStarterRecipes(getDb())).recipes,
        now: () => new Date(),
        randomSeed: () => Math.floor(Math.random() * 2147483647),
      },
    );
    if (!result.ok && (result.error === "too_many_links" || result.error === "invalid_seed")) {
      return NextResponse.json({ error: result.error, detail: result.detail, links: result.links }, { status: 400 });
    }
    if (!result.ok && result.error === "rules_unavailable") {
      return NextResponse.json({ error: result.error }, { status: 500 });
    }
    return NextResponse.json(result, { status: 200, headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    return NextResponse.json(
      { error: "server_error", detail: e instanceof Error ? e.message : String(e) },
      { status: 500 },
    );
  }
}
