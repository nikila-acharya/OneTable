/**
 * R5 slice E2 — /api/household/activity as a thin, honest HTTP surface:
 * auth first, client cannot pick the band (the route derives it), out-of-band
 * numbers map to 400, unknown member to 404. Service + registry behaviour is
 * pinned live in tests/agents/r5-activity-live.test.ts; this pins wiring.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => ({ householdId: null as string | null }));
const svc = vi.hoisted(() => ({
  state: [] as Array<Record<string, unknown>>,
  tz: "UTC",
  recorded: null as Record<string, unknown> | null,
  goal: null as Record<string, unknown> | null,
  removed: false,
  boom: null as string | null,
}));

class FakeActivityError extends Error {
  constructor(readonly code: string, message?: string) {
    super(message ?? code);
    this.name = "ActivityError";
  }
}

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

vi.mock("@/lib/db", () => ({ getDb: () => ({}) }));

vi.mock("@/lib/agents/activity-tools", () => ({
  householdTimezone: async () => svc.tz,
}));

vi.mock("@/lib/activity/service", async () => {
  const real = await import("../../../src/lib/activity/service");
  return {
    ...real,
    ActivityError: FakeActivityError,
    householdActivityState: async () => {
      if (svc.boom === "state") throw new Error("db down");
      return svc.state;
    },
    recordCheckin: async (_db: unknown, opts: Record<string, unknown>) => {
      svc.recorded = opts;
      return { checkinId: "c1", created: true };
    },
    setActivityGoal: async (_db: unknown, opts: Record<string, unknown>) => {
      if (String(opts.minutesPerWeek ?? "") === "40") {
        throw new FakeActivityError("goal_out_of_band", "out of band");
      }
      svc.goal = opts;
      return { goalId: "g1", created: true };
    },
    removeActivityGoal: async () => {
      svc.removed = true;
      return true;
    },
  };
});

vi.mock("@/lib/activity/tips", () => ({
  listTips: async () => ({
    tips: [
      {
        id: "t1",
        text: "Every bit counts: activity of any length adds up toward your weekly total.",
        sourceName: "HHS",
        sourceUrl: "https://www.physicalactivityguidelines.gov",
        origin: "clinical",
        sourceLabel: "HHS",
      },
    ],
    hiddenPool: 1,
  }),
}));

const req = (body: unknown) =>
  new Request("http://t/api/household/activity", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

const callGet = () => import("@/app/api/household/activity/route").then((m) => m.GET());
const callPost = (b: unknown) => import("@/app/api/household/activity/route").then((m) => m.POST(req(b)));

beforeEach(() => {
  auth.householdId = "hh-1";
  svc.state = [
    { memberId: "m-adult", name: "Rae", band: "adult", weekStart: "2026-12-14", goal: null, checkin: null },
    { memberId: "m-child", name: "Leo", band: "child", weekStart: "2026-12-14", goal: null, checkin: null },
  ];
  svc.tz = "UTC";
  svc.recorded = null;
  svc.goal = null;
  svc.removed = false;
  svc.boom = null;
});

describe("GET /api/household/activity", () => {
  it("401 without a session", async () => {
    auth.householdId = null;
    const res = await callGet();
    expect(res.status).toBe(401);
  });
  it("members + tips + guidance block in one payload", async () => {
    const res = await callGet();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.members.map((m: { name: string }) => m.name)).toEqual(["Rae", "Leo"]);
    expect(body.tips[0].sourceLabel).toBeTruthy();
    expect(body.hiddenPoolCount).toBe(1);
    expect(body.guidance.adult.minutesMin).toBe(150);
    expect(body.guidance.adult.minutesMax).toBe(300);
    expect(body.guidance.child.minutesPerDay).toBe(60);
    expect(JSON.stringify(body)).not.toMatch(/calorie|burn off/i);
  });
  it("server errors never leak the driver message", async () => {
    svc.boom = "state";
    const res = await callGet();
    expect(res.status).toBe(500);
    expect(JSON.stringify(await res.json())).not.toContain("db down");
  });
});

describe("POST /api/household/activity", () => {
  it("checkin passes only the whitelisted status values", async () => {
    const ok = await callPost({ memberId: "m-adult", action: "checkin", status: "partly" });
    expect(ok.status).toBe(200);
    expect(svc.recorded?.status).toBe("partly");
    expect(String(svc.recorded?.weekStart)).toBe("2026-12-14");
    const bad = await callPost({ memberId: "m-adult", action: "checkin", status: "barely" });
    expect(bad.status).toBe(400);
  });
  it("the goal band comes from the member state, NOT the client body", async () => {
    const res = await callPost({ memberId: "m-child", action: "goal", band: "adult", minutesPerWeek: 999 });
    expect(res.status).toBe(200);
    expect(svc.goal?.band).toBe("child");
    expect(svc.goal?.minutesPerWeek).toBeUndefined(); // adult-only numbers dropped
  });
  it("out-of-band adult numbers map to 400 with the code, no row claimed", async () => {
    const res = await callPost({ memberId: "m-adult", action: "goal", minutesPerWeek: 40 });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("goal_out_of_band");
  });
  it("unknown member 404; goal-off reaches the service; bad action 400", async () => {
    expect((await callPost({ memberId: "nope", action: "checkin", status: "met" })).status).toBe(404);
    const off = await callPost({ memberId: "m-adult", action: "goal-off" });
    expect(off.status).toBe(200);
    expect(svc.removed).toBe(true);
    expect((await callPost({ memberId: "m-adult", action: "dance" })).status).toBe(400);
    expect((await callPost({ action: "checkin" })).status).toBe(400);
  });
  it("bad JSON is a 400, not a 500", async () => {
    const res = await import("@/app/api/household/activity/route").then((m) =>
      m.POST(new Request("http://t/api/household/activity", { method: "POST", body: "{oops" })),
    );
    expect(res.status).toBe(400);
  });
});
