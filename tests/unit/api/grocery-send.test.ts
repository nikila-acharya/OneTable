/**
 * POST /api/grocery/send status mapping (R4 / WP-5.3, mocked DB):
 * 501 while FEATURE_INSTACART is off AND no approval row attempted;
 * 409 with no list; 404 for a foreign list; 202 with the raised approvalId;
 * 401 without a session.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const hoist = vi.hoisted(() => ({
  householdId: null as string | null,
  enabled: false,
  latest: null as { listId: string; version: number } | null,
  resolveThrows: null as string | null,
  registryCall: vi.fn(),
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

vi.mock("@/lib/db", () => ({
  getDb: () => ({
    insert: () => ({
      values: () => ({ returning: async () => [{ id: "run-1" }] }),
    }),
  }),
}));

vi.mock("@/lib/grocery/instacart", () => ({
  instacartEnabled: () => hoist.enabled,
  latestListForHousehold: async () => hoist.latest,
  resolveHouseholdList: async (_db: unknown, _hh: string, listId: string) => {
    if (hoist.resolveThrows) throw new hoist.GroceryError("not_found", "no such grocery list for this household");
    return { listId, version: 1 };
  },
}));

vi.mock("@/lib/grocery/service", () => ({ GroceryError: hoist.GroceryError }));

vi.mock("@/lib/agents/team", () => ({
  buildTeamRegistry: () => ({ call: hoist.registryCall }),
}));

const post = (body?: unknown) =>
  import("@/app/api/grocery/send/route").then(({ POST }) =>
    POST(
      new Request("http://x/api/grocery/send", {
        method: "POST",
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    ),
  );

beforeEach(() => {
  hoist.householdId = "hh-1";
  hoist.enabled = false;
  hoist.latest = { listId: "list-1", version: 3 };
  hoist.resolveThrows = null;
  hoist.registryCall.mockReset();
});

describe("/api/grocery/send", () => {
  it("401 without a session", async () => {
    hoist.householdId = null;
    const res = await post();
    expect(res.status).toBe(401);
  });

  it("501 while the flag is off — the registry is never asked for a card", async () => {
    hoist.enabled = false;
    const res = await post();
    expect(res.status).toBe(501);
    expect((await res.json()).error).toBe("instacart_disabled");
    expect(hoist.registryCall).not.toHaveBeenCalled();
  });

  it("409 when the household has no grocery list yet", async () => {
    hoist.enabled = true;
    hoist.latest = null;
    const res = await post();
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe("no_grocery_list");
  });

  it("404 for a foreign/unknown list id", async () => {
    hoist.enabled = true;
    hoist.resolveThrows = "not_found";
    const res = await post({ listId: "other-list" });
    expect(res.status).toBe(404);
    expect((await res.json()).error).toBe("not_found");
  });

  it("202 with the approvalId when the card is raised", async () => {
    hoist.enabled = true;
    hoist.registryCall.mockResolvedValue({
      ok: true,
      outcome: "approval_requested",
      approvalId: "ap-9",
      expiresAt: "2026-12-24T00:00:00.000Z",
    });
    const res = await post();
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ approvalId: "ap-9", listId: "list-1", version: 3 });
    expect(hoist.registryCall).toHaveBeenCalledWith(
      "grocery",
      "send_to_instacart",
      { listId: "list-1", version: 3 },
      { runId: "run-1", householdId: "hh-1" },
    );
  });

  it("409 when the registry refuses", async () => {
    hoist.enabled = true;
    hoist.registryCall.mockResolvedValue({ ok: false, error: "no_such_tool" });
    const res = await post();
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe("no_such_tool");
  });
});
