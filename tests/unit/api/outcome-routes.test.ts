/**
 * WP-6.1 routes: the status mapping is the contract (mirrors the planner
 * action routes). Real handlers, mocked auth/db/service — the point is which
 * failure gets which code, and that nothing becomes a mystery 500.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => ({ householdId: null as string | null }));
const svc = vi.hoisted(() => ({
  setSlotOutcome: vi.fn(),
  checkoffDay: vi.fn(),
  applyReflowDraft: vi.fn(),
  applyApproved: vi.fn(),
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

vi.mock("@/lib/tracking/outcome", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tracking/outcome")>();
  return {
    ...actual,
    setSlotOutcome: svc.setSlotOutcome,
    checkoffDay: svc.checkoffDay,
    applyReflowDraft: svc.applyReflowDraft,
  };
});

// R1: the apply route tries the registry path FIRST, so the reflow tests need
// it to refuse their tool honestly (TeamError apply_not_supported), exactly as
// it does for a reflow_week row in production.
vi.mock("@/lib/agents/team", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/agents/team")>();
  return { ...actual, applyApprovedProposal: svc.applyApproved };
});

const req = (body: unknown) =>
  new Request("http://t/api", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

// The real OutcomeError comes through the partial mock (actual is spread).
// The cast only stands in for the "unknown code -> 409" case; runtime keeps it.
const outcomeErr = async (code: string) => {
  const m = await import("@/lib/tracking/outcome");
  return new m.OutcomeError(code as "unknown_outcome", code);
};

beforeEach(() => {
  auth.householdId = "hh-1";
  svc.setSlotOutcome.mockReset();
  svc.checkoffDay.mockReset();
  svc.applyReflowDraft.mockReset();
  svc.applyApproved.mockReset();
  // Default: not a registry tool — the route falls through to the reflow path.
  svc.applyApproved.mockImplementation(async () => {
    const { TeamError } = await import("@/lib/agents/team");
    throw new TeamError("apply_not_supported", "stand-in fall-through");
  });
});

describe("POST /api/plans/slots/[slotId]/outcome", () => {
  const call = (body: unknown, slotId = "s1") =>
    import("@/app/api/plans/slots/[slotId]/outcome/route").then((m) => m.POST(req(body), { params: Promise.resolve({ slotId }) }));

  it("401 without a session", async () => {
    auth.householdId = null;
    const res = await call({ outcome: "cooked" });
    expect(res.status).toBe(401);
  });

  it("422 when the body has no outcome string", async () => {
    expect((await call({})).status).toBe(422);
    expect((await call({ outcome: 3 })).status).toBe(422);
  });

  it("200 passes the service result through", async () => {
    svc.setSlotOutcome.mockResolvedValue({ actionId: "a1", outcome: "cooked", reflowApprovalId: null });
    const res = await call({ outcome: "cooked" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ actionId: "a1", outcome: "cooked", reflowApprovalId: null });
  });

  it("service errors map: not_found 404, unknown_outcome 422, else 409", async () => {
    svc.setSlotOutcome.mockRejectedValueOnce(await outcomeErr("not_found"));
    expect((await call({ outcome: "cooked" })).status).toBe(404);
    svc.setSlotOutcome.mockRejectedValueOnce(await outcomeErr("unknown_outcome"));
    expect((await call({ outcome: "burnt" })).status).toBe(422);
    svc.setSlotOutcome.mockRejectedValueOnce(await outcomeErr("unexpected"));
    expect((await call({ outcome: "cooked" })).status).toBe(409);
  });
});

describe("POST /api/plans/[planId]/checkoff", () => {
  const call = (body: unknown, planId = "p1") =>
    import("@/app/api/plans/[planId]/checkoff/route").then((m) => m.POST(req(body), { params: Promise.resolve({ planId }) }));

  it("422 without a valid date", async () => {
    expect((await call({})).status).toBe(422);
    expect((await call({ date: "yesterday" })).status).toBe(422);
  });

  it("200 with changed=0 is still a success (idempotent press)", async () => {
    svc.checkoffDay.mockResolvedValue({ actionId: "", changed: 0 });
    const res = await call({ date: "2026-12-04" });
    expect(res.status).toBe(200);
    expect((await res.json()).changed).toBe(0);
  });

  it("404 for another household's plan", async () => {
    svc.checkoffDay.mockRejectedValue(await outcomeErr("not_found"));
    expect((await call({ date: "2026-12-04" })).status).toBe(404);
  });
});

describe("POST /api/approvals/[id]/apply", () => {
  const call = (id: string) =>
    import("@/app/api/approvals/[id]/apply/route").then((m) => m.POST(new Request("http://t/api", { method: "POST" }), { params: Promise.resolve({ id }) }));

  it("a non-UUID id reads as not_found, never as someone else's row", async () => {
    expect((await call("card-1")).status).toBe(404);
  });

  it("200 returns the applied counts", async () => {
    svc.applyReflowDraft.mockResolvedValue({ actionId: "a9", changed: 2, keptLocked: 1 });
    const res = await call("6f9d2a6b-0e3f-4e1c-9a2b-1c2d3e4f5a6b");
    expect(res.status).toBe(200);
    expect((await res.json()).changed).toBe(2);
  });

  it("not_approved / already_applied are 409, not_found is 404", async () => {
    svc.applyReflowDraft.mockRejectedValueOnce(await outcomeErr("not_approved"));
    expect((await call("6f9d2a6b-0e3f-4e1c-9a2b-1c2d3e4f5a6b")).status).toBe(409);
    svc.applyReflowDraft.mockRejectedValueOnce(await outcomeErr("already_applied"));
    expect((await call("6f9d2a6b-0e3f-4e1c-9a2b-1c2d3e4f5a6b")).status).toBe(409);
    svc.applyReflowDraft.mockRejectedValueOnce(await outcomeErr("not_found"));
    expect((await call("6f9d2a6b-0e3f-4e1c-9a2b-1c2d3e4f5a6b")).status).toBe(404);
  });

  it("R1: an approved accept_plan replay passes its result through", async () => {
    svc.applyApproved.mockResolvedValueOnce({
      tool: "accept_plan",
      result: { ok: true, planId: "p-1", actionId: "a-5", status: "accepted" },
    });
    const res = await call("6f9d2a6b-0e3f-4e1c-9a2b-1c2d3e4f5a6b");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      tool: "accept_plan",
      result: { ok: true, planId: "p-1", actionId: "a-5", status: "accepted" },
    });
  });

  it("R1: registry TeamErrors map not_found 404, the rest 409", async () => {
    const { TeamError } = await import("@/lib/agents/team");
    svc.applyApproved.mockRejectedValueOnce(new TeamError("not_found", "gone"));
    expect((await call("6f9d2a6b-0e3f-4e1c-9a2b-1c2d3e4f5a6b")).status).toBe(404);
    svc.applyApproved.mockRejectedValueOnce(new TeamError("not_approved", "pending"));
    expect((await call("6f9d2a6b-0e3f-4e1c-9a2b-1c2d3e4f5a6b")).status).toBe(409);
  });
});
