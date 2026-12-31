/**
 * WP-7.4 (M7) — the three analytics routes as thin HTTP surfaces: auth FIRST,
 * the beacon whitelist lives in the route (a browser cannot forge server-side
 * events), validation codes are stable, and the toggle route's DELETE branch
 * is wired. DB + services are stubbed; the sanitizer itself is pinned in
 * tests/analytics/*, and the summary numbers are pinned by the live suites.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => ({ householdId: null as string | null }));
const dbState = vi.hoisted(() => ({ optIn: false }));

vi.mock("@/lib/auth", () => {
  class AuthenticationError extends Error {
    readonly status = 401;
  }
  return {
    AuthenticationError,
    requireUser: async () => {
      if (!auth.householdId) throw new AuthenticationError("not signed in");
      return { userId: "u", email: "x@x.invalid", householdId: auth.householdId };
    },
  };
});

vi.mock("@/lib/db", () => ({
  getDb: () => ({
    select: () => ({
      from: () => ({ where: () => ({ limit: async () => [{ optIn: dbState.optIn }] }) }),
    }),
    update: () => ({
      set: (v: { analyticsOptIn: boolean }) => ({
        where: async () => {
          dbState.optIn = v.analyticsOptIn;
        },
      }),
    }),
  }),
}));

const track = vi.hoisted(() => ({
  calls: [] as Array<{ hid: string; event: string; props?: unknown }>,
  tracked: true,
  deleted: 3,
  rows: 7,
}));

vi.mock("@/lib/analytics/track", async () => {
  const real = await import("../../../src/lib/analytics/track");
  return {
    ...real,
    trackEvent: async (db: unknown, hid: string, event: string, props?: Record<string, unknown>) => {
      track.calls.push({ hid, event, props });
      return track.tracked
        ? { tracked: true, reason: "recorded" as const }
        : { tracked: false, reason: "opted_out" as const };
    },
    deleteAnalyticsEvents: async () => track.deleted,
    analyticsRowCount: async () => track.rows,
  };
});

const summaryBody = vi.hoisted(() => ({
  optIn: true,
  rows: 12,
  windowWeeks: 8,
  householdMetrics: [],
  productMetrics: [],
  agents: [{ agent: "coordinator", runs: 2, tokens: 5000 }],
  cost: { totalTokens: 5000, usdEstimate: 0.03, basis: "estimate test" },
  budget: { tier: "free", cap: null, used: 5000, exceeded: false },
}));

vi.mock("@/lib/analytics/summary", () => ({
  householdSummary: async () => summaryBody,
  METRIC_WINDOW_WEEKS: 8,
}));

import { POST as beacon } from "@/app/api/analytics/event/route";
import { GET as summary } from "@/app/api/analytics/summary/route";
import { GET as toggleGet, PATCH as togglePatch } from "@/app/api/household/analytics/route";

const req = (body: unknown) =>
  ({ json: async () => body }) as unknown as Request;
const badReq = () => ({ json: async () => { throw new Error("no json"); } }) as unknown as Request;

beforeEach(() => {
  auth.householdId = "hh-1";
  dbState.optIn = false;
  track.calls = [];
  track.tracked = true;
});

describe("POST /api/analytics/event", () => {
  it("401 before anything else", async () => {
    auth.householdId = null;
    const res = await beacon(req({ event: "plan_screen_time", props: { seconds: 30 } }));
    expect(res.status).toBe(401);
    expect(track.calls).toHaveLength(0);
  });

  it("accepts ONLY the two beacon events — server-side events cannot be forged", async () => {
    for (const forged of ["signup", "plan_accepted", "tier_changed", "chat_turn", "slot_outcome", "made_up"]) {
      const res = await beacon(req({ event: forged, props: {} }));
      expect(res.status, forged).toBe(400);
      expect(await res.json()).toEqual({ error: "event_not_allowed" });
    }
    expect(track.calls).toHaveLength(0);

    const ok = await beacon(req({ event: "list_screen_time", props: { seconds: 90 } }));
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ tracked: true, reason: "recorded" });
    expect(track.calls).toEqual([{ hid: "hh-1", event: "list_screen_time", props: { seconds: 90 } }]);
  });

  it("an opted-out household gets a quiet 200, not a 4xx retry storm", async () => {
    track.tracked = false;
    const res = await beacon(req({ event: "plan_screen_time", props: { seconds: 30 } }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ tracked: false, reason: "opted_out" });
  });

  it("missing props degrade to {} (the sanitizer clamps anyway)", async () => {
    const res = await beacon(req({ event: "plan_screen_time" }));
    expect(res.status).toBe(200);
    expect(track.calls[0]!.props).toEqual({});
  });

  it("invalid_json is a 400, not a 500", async () => {
    const res = await beacon(badReq());
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid_json" });
  });
});

describe("GET /api/analytics/summary", () => {
  it("401 unauthenticated", async () => {
    auth.householdId = null;
    const res = await summary();
    expect(res.status).toBe(401);
  });

  it("200 with the full summary shape", async () => {
    const res = await summary();
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.optIn).toBe(true);
    expect(body.cost).toEqual(summaryBody.cost);
    expect(body.agents).toHaveLength(1);
  });
});

describe("GET/PATCH /api/household/analytics", () => {
  it("GET reflects the latch + row count", async () => {
    dbState.optIn = true;
    const res = await toggleGet();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ optIn: true, rows: 7 });
  });

  it("PATCH validates: boolean or 400, and auth first", async () => {
    auth.householdId = null;
    const un = await togglePatch(req({ optIn: true }));
    expect(un.status).toBe(401);
    auth.householdId = "hh-1";

    for (const bad of [{}, { optIn: "yes" }, { optIn: 1 }, { optIn: null }]) {
      const res = await togglePatch(req(bad));
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "optIn_required_boolean" });
    }
    const badJson = await togglePatch(badReq());
    expect(badJson.status).toBe(400);
  });

  it("PATCH off flips the latch AND deletes in the same request", async () => {
    dbState.optIn = true;
    const res = await togglePatch(req({ optIn: false }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ optIn: false, deleted: 3 });
    expect(dbState.optIn).toBe(false);
  });

  it("PATCH on reports the current rows without inventing history", async () => {
    const res = await togglePatch(req({ optIn: true }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ optIn: true, rows: 7 });
    expect(dbState.optIn).toBe(true);
  });
});
