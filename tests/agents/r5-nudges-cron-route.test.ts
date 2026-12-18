/**
 * R5 slice E1 — the /api/cron/nudges trigger contract (no DB): the
 * Vercel-Cron bearer gate (503 unconfigured, 401 wrong, never open by
 * default) and the scan-summary response shape.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const scan = vi.hoisted(() => ({
  result: null as null | {
    households: number;
    results: Array<Record<string, unknown>>;
  },
  boom: false,
}));

vi.mock("@/lib/db", () => ({ getDb: () => ({}) }));
vi.mock("@/lib/agents/nudges", () => ({
  runNudgeScan: async () => {
    if (scan.boom) throw new Error("scan exploded");
    return scan.result ?? { households: 0, results: [] };
  },
}));

const get = (headers: Record<string, string> = {}) =>
  import("@/app/api/cron/nudges/route").then((m) =>
    m.GET(new Request("http://t/api/cron/nudges", { headers })),
  );

beforeEach(() => {
  scan.boom = false;
  scan.result = null;
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("GET /api/cron/nudges auth gate", () => {
  it("503 when CRON_SECRET is not configured — never an open endpoint", async () => {
    vi.stubEnv("CRON_SECRET", "");
    const res = await get();
    expect(res.status).toBe(503);
    expect((await res.json()).error).toBe("cron_not_configured");
  });

  it("401 without and with a wrong bearer token", async () => {
    vi.stubEnv("CRON_SECRET", "s3cret-cron");
    expect((await get()).status).toBe(401);
    expect((await get({ authorization: "Bearer nope" })).status).toBe(401);
    expect((await get({ authorization: "s3cret-cron" })).status).toBe(401);
  });

  it("200 with the right bearer, aggregating the scan", async () => {
    vi.stubEnv("CRON_SECRET", "s3cret-cron");
    scan.result = {
      households: 2,
      results: [
        { householdId: "h1", scheduled: 1, deduped: 0, sent: 1, deferredQuiet: 0, deferredCap: 0, skipped: 0 },
        { householdId: "h2", scheduled: 0, deduped: 2, sent: 0, deferredQuiet: 1, deferredCap: 0, skipped: 0 },
      ],
    };
    const res = await get({ authorization: "Bearer s3cret-cron" });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      ok: true,
      households: 2,
      scheduled: 1,
      deduped: 2,
      sent: 1,
      deferredQuiet: 1,
      deferredCap: 0,
      skipped: 0,
    });
  });

  it("500 (serverError) when the scan itself explodes", async () => {
    vi.stubEnv("CRON_SECRET", "s3cret-cron");
    scan.boom = true;
    const res = await get({ authorization: "Bearer s3cret-cron" });
    expect(res.status).toBe(500);
    // the error body must not leak the driver message
    expect(JSON.stringify(await res.json())).not.toContain("exploded");
  });
});
