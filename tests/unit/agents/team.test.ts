/**
 * R1 — src/lib/agents/team unit coverage: the pieces testable without a
 * database. The honest-failure paths (no URL, unwired specialist), the
 * denied-attempt level mapping for the R/A/P/X enum column, the store's lazy
 * expiry, the apply-route refusal for tools it must not steal from their own
 * flows, and the delegation-result shapes. Registry enforcement itself is
 * proven where it lives (tests/members/tools.test.ts); the wired end-to-end
 * run is the live R1 file.
 */
import { describe, expect, it, vi } from "vitest";
import type { Db } from "@/lib/db";
import {
  DrizzleActionLog,
  DrizzleApprovalStore,
  TeamError,
  applyApprovedProposal,
  createTeamDelegate,
  dbToolLevel,
  toDelegationResult,
} from "@/lib/agents/team";
import type { SpecialistTask } from "@/agent/coordinator";

const task = (agent: SpecialistTask["agent"], description = "x"): SpecialistTask => ({
  agent,
  description,
  inputs: { userMessage: description },
});

describe("dbToolLevel — denied attempts against the R/A/P/X column", () => {
  it("passes the four manifest levels through", () => {
    expect(["R", "A", "P", "X"].map((l) => dbToolLevel(l as "R"))).toEqual(["R", "A", "P", "X"]);
  });

  it("writes Team and unknown attempts as X — the ban attempt is what the audit shows", () => {
    expect(dbToolLevel("Team")).toBe("X");
    expect(dbToolLevel("unknown")).toBe("X");
  });
});

describe("DrizzleActionLog", () => {
  const mk = () => {
    const captured: Record<string, unknown>[] = [];
    const db = {
      insert: () => ({
        values: async (v: Record<string, unknown>) => {
          captured.push(v);
          return [];
        },
      }),
    };
    return { db: db as never, captured };
  };
  const base = {
    at: new Date().toISOString(),
    householdId: "hh",
    tool: "draft_plan",
    level: "A" as const,
    runId: "run-1",
    agent: "planner",
    memberId: null,
    ok: true,
    errorCode: null,
    inputsSummary: { plan_days: 7 },
    resultSummary: { meals: 21 },
  };

  it("refuses to drop a row when the entry has no run (audit must not lie)", async () => {
    const { db } = mk();
    await expect(new DrizzleActionLog(db).record({ ...base, runId: null })).rejects.toThrow(/no run id/);
  });

  it("maps a Team-level attempt onto the X column value", async () => {
    const { db, captured } = mk();
    await new DrizzleActionLog(db).record({ ...base, tool: "delegate", level: "Team", agent: "coordinator" });
    expect(captured[0]).toMatchObject({ level: "X", tool: "delegate", runId: "run-1" });
  });
});

describe("DrizzleApprovalStore — lazy expiry without an expires_at column", () => {
  const row = (over: Record<string, unknown> = {}) => ({
    id: "a1",
    householdId: "hh",
    runId: "run-1",
    tool: "accept_plan",
    proposalJson: { planId: "p" },
    proposalHash: "h",
    status: "pending",
    createdAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000), // 8 days ago
    decidedAt: null,
    ...over,
  });

  const mkDb = (r: unknown) => {
    const update = vi.fn(async () => []);
    const db = {
      select: () => ({ from: () => ({ where: async () => [r] }) }),
      update: () => ({ set: () => ({ where: update }) }),
    };
    return { db: db as never, update };
  };

  it("a pending row older than 7 days reads as expired and is written back", async () => {
    const { db, update } = mkDb(row());
    const rec = await new DrizzleApprovalStore(db).get("a1");
    expect(rec?.status).toBe("expired");
    expect(update).toHaveBeenCalled();
  });

  it("a young pending row stays pending", async () => {
    const { db } = mkDb(row({ createdAt: new Date() }));
    const rec = await new DrizzleApprovalStore(db).get("a1");
    expect(rec?.status).toBe("pending");
    expect(rec?.expiresAt).toBeDefined();
  });
});

describe("applyApprovedProposal refuses the wrong doors", () => {
  const mkDb = (r: unknown): Db =>
    ({ select: () => ({ from: () => ({ where: async () => (r ? [r] : []) }) }) }) as unknown as Db;

  it("404-material: unknown id", async () => {
    await expect(applyApprovedProposal(mkDb(null), "hh", "a1")).rejects.toBeInstanceOf(TeamError);
    await expect(applyApprovedProposal(mkDb(null), "hh", "a1")).rejects.toMatchObject({ code: "not_found" });
  });

  it("a reflow approval is left to its own dedicated service path", async () => {
    await expect(
      applyApprovedProposal(mkDb({ id: "a", householdId: "hh", tool: "reflow_week", status: "approved", runId: "r", proposalJson: {} }), "hh", "a"),
    ).rejects.toMatchObject({ code: "apply_not_supported" });
  });

  it("an unapproved accept_plan cannot be applied", async () => {
    await expect(
      applyApprovedProposal(mkDb({ id: "a", householdId: "hh", tool: "accept_plan", status: "pending", runId: "r", proposalJson: { planId: "p" } }), "hh", "a"),
    ).rejects.toMatchObject({ code: "not_approved" });
  });
});

describe("toDelegationResult", () => {
  it("executed + ok:false keeps the service's refusal code honest", () => {
    const r = toDelegationResult(task("planner"), "draft_plan", {
      ok: true,
      outcome: "executed",
      tool: "draft_plan",
      result: { ok: false, code: "pool_blocked", message: "no proven recipes" },
    });
    expect(r.success).toBe(false);
    expect(r.error).toBe("pool_blocked");
  });

  it("approval_requested becomes a merged-card proposal with the registry row id", () => {
    const r = toDelegationResult({ ...task("planner", "accept the plan"), inputs: { planId: "p-9" } }, "accept_plan", {
      ok: true,
      outcome: "approval_requested",
      tool: "accept_plan",
      approvalId: "ap-1",
      expiresAt: new Date().toISOString(),
    });
    expect(r.success).toBe(true);
    const output = r.output as { approvals: Array<{ tool: string; approvalId: string; input: unknown }> };
    expect(output.approvals[0]).toMatchObject({ tool: "accept_plan", approvalId: "ap-1", input: { planId: "p-9" } });
  });

  it("a denied registry call refuses with the registry's own error", () => {
    const r = toDelegationResult(task("planner"), "accept_plan", { ok: false, error: "approval_payload_mismatch", tool: "accept_plan" });
    expect(r.success).toBe(false);
    expect(r.error).toBe("approval_payload_mismatch");
  });
});

describe("createTeamDelegate — pre-registry refusals", () => {
  const db = {} as never; // must never be touched on the scout path below
  // R3 slice B kept activity refused; R5 slice E2 WIRED it (WP-6.3/6.4), so
  // the honest unit contract is now "reaches data access" — the empty-sentinel
  // db proves the delegate no longer short-circuits to specialist_not_wired.
  // The full behaviour (cards, check-ins, tips, bands) is tested live in
  // tests/agents/r5-activity-live.test.ts against a real DB.
  it("activity is wired: the delegate reaches the data layer instead of refusing", async () => {
    const delegate = createTeamDelegate(db, { householdId: "hh", runId: "run-1" });
    await expect(delegate(task("activity", "set a running goal"))).rejects.toThrow(TypeError);
  });

  it("a scout task with no URL and no searchable word asks instead of fetching", async () => {
    const delegate = createTeamDelegate(db, { householdId: "hh", runId: "run-1" });
    const r = await delegate(task("scout", "do you know any recipes?"));
    expect(r.success).toBe(true);
    expect(r.toolsCalled).toBe(0);
    const output = r.output as { summary?: string };
    expect(output.summary).toContain("a word");
  });
});
