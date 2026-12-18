/**
 * POST /api/grocery/missing status mapping (R4 slice D2, mocked DB):
 * 401 no session; 400 bad json / non-array / empty / over-cap (the 25-line
 * shape is the contract — the service's own cleaning must never be reached
 * by a malformed body); 409 no_list and empty_selection are the service's
 * honest refusals; 200 passes the count triple through untouched.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const hoist = vi.hoisted(() => ({
  householdId: null as string | null,
  // service behaviour: null = resolve; string = GroceryError code to throw
  serviceThrows: null as string | null,
  result: { listId: "list-1", version: 2, added: 2, restored: 1, already: 1 },
  call: vi.fn(),
  GroceryError: class GroceryError extends Error {
    readonly code: string;
    constructor(code: string, message: string) {
      super(message);
      this.name = "GroceryError";
      this.code = code;
    }
  } as unknown as { new (code: string, message: string): Error & { code: string } },
}));

vi.mock("@/lib/auth", () => {
  class AuthenticationError extends Error {
    readonly status = 401;
  }
  return {
    AuthenticationError,
    requireUser: async () => {
      if (!hoist.householdId) throw new AuthenticationError("not signed in");
      return { userId: "u", email: "x@onetable.test", householdId: hoist.householdId };
    },
  };
});

vi.mock("@/lib/db", () => ({ getDb: () => ({}) }));

vi.mock("@/lib/grocery/service", () => ({
  MISSING_ITEMS_MAX: 25,
  GroceryError: hoist.GroceryError,
  addMissingItems: async (_db: unknown, householdId: string, items: string[]) => {
    hoist.call(householdId, items);
    if (hoist.serviceThrows) throw new hoist.GroceryError(hoist.serviceThrows, `refused: ${hoist.serviceThrows}`);
    return hoist.result;
  },
}));

const post = (body: unknown, raw = false) =>
  import("@/app/api/grocery/missing/route").then(({ POST }) =>
    POST(
      new Request("http://x/api/grocery/missing", {
        method: "POST",
        body: raw ? (body as string) : JSON.stringify(body),
      }),
    ),
  );

beforeEach(() => {
  hoist.householdId = "hh-1";
  hoist.serviceThrows = null;
  hoist.call.mockReset();
});

describe("/api/grocery/missing", () => {
  it("401 without a session", async () => {
    hoist.householdId = null;
    expect((await post({ items: ["2 lemons"] })).status).toBe(401);
  });

  it("400 on unparseable json", async () => {
    const res = await post("this is not json", true);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("bad_json");
  });

  it("400 unless items is a 1..25 array of lines", async () => {
    expect((await post({ items: "2 lemons" })).status).toBe(400);
    expect((await post({ items: [] })).status).toBe(400);
    expect((await post({ items: Array.from({ length: 26 }, (_, i) => `1 lemon${i}`) })).status).toBe(400);
    expect(hoist.call).not.toHaveBeenCalled();
  });

  it("200 passes the counts through", async () => {
    const res = await post({ items: ["2 glazeberries", "1 cup milk"] });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(hoist.result);
    expect(hoist.call).toHaveBeenCalledWith("hh-1", ["2 glazeberries", "1 cup milk"]);
  });

  it("409 no_list — the honest 'approve the week first' refusal", async () => {
    hoist.serviceThrows = "no_list";
    const res = await post({ items: ["2 lemons"] });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe("no_list");
  });

  it("409 empty_selection — blanks-only selection never reaches the DB write path", async () => {
    hoist.serviceThrows = "empty_selection";
    const res = await post({ items: ["   "] });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe("empty_selection");
  });
});
