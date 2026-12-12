/**
 * R1 / WP-1.5 debt — the PV03 HTTP seam: session first, exact confirmation
 * second, then the SAME eraseHousehold service the DB-wide cascade test
 * already proves. The point of this file is the contract of the endpoint:
 * who may delete, what phrase unlocks it, and that no second deletion path
 * was invented in the route.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => ({ householdId: null as string | null }));
const erase = vi.hoisted(() => vi.fn(async () => {}));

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

vi.mock("@/lib/consent/erase", () => ({ eraseHousehold: erase }));

/** Drizzle-shaped fake: select().from().where() resolves to queued rows. */
const selectChain = (rows: unknown[]) => ({
  from: () => ({ where: async () => rows }),
});
const dbStub = vi.hoisted(() => ({ queue: [] as unknown[][] }));
vi.mock("@/lib/db", () => ({
  getDb: () => ({
    select: () => selectChain(dbStub.queue.shift() ?? []),
  }),
}));

const del = (body: unknown) =>
  import("@/app/api/household/route").then((m) =>
    m.DELETE(
      new Request("http://t/api/household", {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: typeof body === "string" ? body : JSON.stringify(body),
      }),
    ),
  );

beforeEach(() => {
  auth.householdId = "hh-1";
  erase.mockClear();
  dbStub.queue = [];
});

describe("DELETE /api/household", () => {
  it("401 before checking the confirmation — an anonymous caller learns nothing about the phrase", async () => {
    auth.householdId = null;
    const res = await del({ confirmation: "wrong" });
    expect(res.status).toBe(401);
    expect(erase).not.toHaveBeenCalled();
  });

  it("400 on a missing confirmation", async () => {
    const res = await del({});
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("confirmation_mismatch");
    expect(erase).not.toHaveBeenCalled();
  });

  it("400 on a near-miss (case is the friction, not decoration)", async () => {
    const res = await del({ confirmation: "delete my data" });
    expect(res.status).toBe(400);
    expect(erase).not.toHaveBeenCalled();
  });

  it("400 on malformed JSON", async () => {
    const res = await del("{oops");
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("invalid_json");
  });

  it("erases through the tested service when the exact phrase arrives", async () => {
    const res = await del({ confirmation: "DELETE MY DATA " });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ deleted: true });
    expect(erase).toHaveBeenCalledExactlyOnceWith(expect.anything(), "hh-1");
  });
});

describe("GET /api/household", () => {
  it("401 without a session", async () => {
    auth.householdId = null;
    const { GET } = await import("@/app/api/household/route");
    expect((await GET()).status).toBe(401);
  });

  it("404 when the session points at a household row that is gone", async () => {
    dbStub.queue = [[]]; // household select -> nothing
    const { GET } = await import("@/app/api/household/route");
    const res = await GET();
    expect(res.status).toBe(404);
  });

  it("200 with the settings summary (name, timezone, member count — no health)", async () => {
    dbStub.queue = [[{ name: "Test Household", timezone: "UTC" }], [{ n: 2 }]];
    const { GET } = await import("@/app/api/household/route");
    const res = await GET();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ name: "Test Household", timezone: "UTC", members: 2 });
  });
});
