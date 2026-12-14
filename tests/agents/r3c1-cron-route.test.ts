/**
 * R3 slice C1 — the /api/cron/weekly-plan trigger contract (no DB): the
 * Vercel-Cron bearer gate (503 unconfigured, 401 wrong, never open by
 * default), the scan→cycle wiring, and per-household failure isolation.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const scan = vi.hoisted(() => ({
  due: [] as Array<{ householdId: string; timezone: string; occurrenceDate: string }>,
  codes: new Map<string, string>(), // householdId → code, or "throw" to fail it
}));

vi.mock("@/lib/db", () => ({ getDb: () => ({}) }));
vi.mock("@/lib/agents/weekly-cycle", () => ({
  listDueHouseholds: async () => scan.due,
  runWeeklyPlanningCycle: async (_db: unknown, householdId: string) => {
    const code = scan.codes.get(householdId);
    if (code === "throw") throw new Error("cycle exploded");
    return {
      code: code ?? "ran",
      householdId,
      runId: "run-" + householdId,
      occurrenceDate: "2026-12-13",
      weekStart: "2026-12-14",
      approvalId: "appr-1",
    };
  },
}));

const get = (headers: Record<string, string> = {}) =>
  import("@/app/api/cron/weekly-plan/route").then((m) =>
    m.GET(new Request("http://t/api/cron/weekly-plan", { headers })),
  );

beforeEach(() => {
  scan.due = [];
  scan.codes = new Map();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("GET /api/cron/weekly-plan auth gate", () => {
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

  it("200 with the right bearer, reporting the scan outcome", async () => {
    vi.stubEnv("CRON_SECRET", "s3cret-cron");
    scan.due = [
      { householdId: "h1", timezone: "UTC", occurrenceDate: "2026-12-13" },
      { householdId: "h2", timezone: "America/New_York", occurrenceDate: "2026-12-13" },
    ];
    scan.codes.set("h2", "already_ran");
    const res = await get({ authorization: "Bearer s3cret-cron" });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ ok: true, due: 2, processed: 2, deferred: 0 });
    expect(body.results).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ householdId: "h1", code: "ran" }),
        expect.objectContaining({ householdId: "h2", code: "already_ran" }),
      ]),
    );
  });

  it("one household's explosion does not starve the scan", async () => {
    vi.stubEnv("CRON_SECRET", "s3cret-cron");
    scan.due = [
      { householdId: "boom", timezone: "UTC", occurrenceDate: "2026-12-13" },
      { householdId: "fine", timezone: "UTC", occurrenceDate: "2026-12-13" },
    ];
    scan.codes.set("boom", "throw");
    const res = await get({ authorization: "Bearer s3cret-cron" });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.results.find((r: { householdId: string }) => r.householdId === "boom").code).toBe("failed");
    expect(body.results.find((r: { householdId: string }) => r.householdId === "fine").code).toBe("ran");
  });
});
