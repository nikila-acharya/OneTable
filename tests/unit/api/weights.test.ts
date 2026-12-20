/**
 * R5 slice E3 — /api/weights as a thin, honest HTTP surface: auth first,
 * read passes the named list straight through, DELETE distinguishes
 * "no body = reset all" from "body with key = reset one" from "broken body =
 * 400" (a destructive typo must never read as a global reset), and a 500
 * leaks nothing. Service semantics are pinned live in
 * tests/agents/r5-e3-learner-live.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => ({ householdId: null as string | null }));
const svc = vi.hoisted(() => ({
  list: [] as Array<Record<string, unknown>>,
  single: null as string | null,
  all: false,
  removedFor: 0,
  boom: false,
}));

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

vi.mock("@/lib/agents/weights", async () => {
  const real = await import("../../../src/lib/agents/weights");
  return {
    ...real,
    listWeightsForUser: async () => {
      if (svc.boom) throw new Error("db down");
      return svc.list;
    },
    resetScoringWeight: async (_db: unknown, householdId: string, key: string) => {
      if (svc.boom) throw new Error("db down");
      svc.single = `${householdId}|${key}`;
      return svc.removedFor;
    },
    resetAllScoringWeights: async () => {
      if (svc.boom) throw new Error("db down");
      svc.all = true;
      return svc.removedFor;
    },
  };
});

const del = (body?: string) =>
  import("@/app/api/weights/route").then((m) =>
    m.DELETE(
      new Request("http://t/api/weights", {
        method: "DELETE",
        ...(body !== undefined ? { headers: { "content-type": "application/json" }, body } : {}),
      }),
    ),
  );
const callGet = () => import("@/app/api/weights/route").then((m) => m.GET());

beforeEach(() => {
  auth.householdId = "hh-1";
  svc.list = [
    {
      key: "recipe:r-1",
      value: 1.6,
      boundedMin: 0.5,
      boundedMax: 2,
      updatedByRun: "run-1",
      recipeId: "r-1",
      recipeName: "Chickpea salad bowl",
    },
  ];
  svc.single = null;
  svc.all = false;
  svc.removedFor = 1;
  svc.boom = false;
});

describe("GET /api/weights", () => {
  it("401 without a session", async () => {
    auth.householdId = null;
    const res = await callGet();
    expect(res.status).toBe(401);
  });
  it("lists learned weights with dish names resolved", async () => {
    const res = await callGet();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.weights[0]).toMatchObject({ key: "recipe:r-1", recipeName: "Chickpea salad bowl", value: 1.6 });
    // No bare-UUID-only row reaches the UI layer unlabelled by construction —
    // resolution happens in the service; the route passes it through.
    expect(JSON.stringify(body)).not.toContain("db down");
  });
  it("server errors never leak the driver message", async () => {
    svc.boom = true;
    const res = await callGet();
    expect(res.status).toBe(500);
    expect(JSON.stringify(await res.json())).not.toContain("db down");
  });
});

describe("DELETE /api/weights", () => {
  it("no body resets everything (the page's reset-all button sends nothing)", async () => {
    const res = await del();
    expect(res.status).toBe(200);
    expect(svc.all).toBe(true);
    expect(svc.single).toBeNull();
    expect((await res.json()).reset).toBe("all");
  });
  it("empty JSON object also means reset all", async () => {
    const res = await del("{}");
    expect((await res.json()).reset).toBe("all");
    expect(svc.all).toBe(true);
  });
  it("{key} resets exactly that key, scoped to the session household", async () => {
    const res = await del(JSON.stringify({ key: "recipe:r-1" }));
    expect(res.status).toBe(200);
    expect(svc.single).toBe("hh-1|recipe:r-1");
    expect(svc.all).toBe(false);
    expect(await res.json()).toMatchObject({ reset: "one", key: "recipe:r-1", removed: 1 });
  });
  it("an unknown key is a 404, not a silent success", async () => {
    svc.removedFor = 0;
    const res = await del(JSON.stringify({ key: "recipe:nope" }));
    expect(res.status).toBe(404);
    expect((await res.json()).error).toBe("not_found");
  });
  it("unparsable JSON is a 400 — it must NEVER read as 'reset all'", async () => {
    const res = await del("{oops");
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("bad_json");
    expect(svc.all).toBe(false);
    expect(svc.single).toBeNull();
  });
  it("blank or oversized keys are 400", async () => {
    const blank = await del(JSON.stringify({ key: "   " }));
    expect(blank.status).toBe(400);
    expect((await blank.json()).error).toBe("bad_key");
    const long = await del(JSON.stringify({ key: `recipe:${"x".repeat(200)}` }));
    expect(long.status).toBe(400);
  });
  it("401 before touching any service", async () => {
    auth.householdId = null;
    const res = await del();
    expect(res.status).toBe(401);
    expect(svc.all).toBe(false);
  });
  it("service blowups map to a leak-free 500", async () => {
    svc.boom = true;
    const res = await del(JSON.stringify({ key: "recipe:r-1" }));
    expect(res.status).toBe(500);
    expect(JSON.stringify(await res.json())).not.toContain("db down");
  });
});
