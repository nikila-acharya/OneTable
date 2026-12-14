/**
 * R1 — the chat route as the runtime WIRING: which members the Guardian sees,
 * which verdicts get persisted, what the run status must be for each turn
 * outcome, and that a P-level proposal reaches the client as a real approval
 * row id (never a second insert). Real Coordinator/Guardian/runtime objects;
 * auth, persistence, services and the team dispatcher are the seams.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => ({ householdId: null as string | null }));
const svc = vi.hoisted(() => ({
  delegate: vi.fn(),
  conversationFor: vi.fn(async () => "conv-1"),
  recordMessage: vi.fn(async () => {}),
  startRun: vi.fn(async () => "run-1"),
  finishRun: vi.fn(async () => {}),
  guardianMembersFor: vi.fn(async () => [
    { memberId: "m-child", name: "Leo", birthYear: new Date().getUTCFullYear() - 11 },
  ]),
  listMessages: vi.fn(async () => [
    { id: "m1", role: "user" as const, content: "hi", createdAt: "2026-12-01T00:00:00.000Z" },
  ]),
  recordGuardianDecision: vi.fn(async () => {}),
  parseMealOutcomeStatement: vi.fn((): unknown => null),
  householdToday: vi.fn(async () => null),
  setSlotOutcome: vi.fn(),
  // AG06 (slice C2): the route reads the household's settings on every turn —
  // default mock = unpaused household with no demotions (the pre-C2 behavior).
  loadAgentSettings: vi.fn(async () => ({
    agentPaused: false,
    askFirstTools: [] as string[],
    weeklyRunWeekday: 0,
    weeklyRunHour: 9,
    quietStartMinute: 1260,
    quietEndMinute: 420,
    nudgeCapPerDay: 2,
    exists: false,
  })),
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

// The team seam stands in for the registry: the unit question is WHICH result
// shape the route turns into WHICH response + persistence; the registry's own
// behaviour is tested where it lives (tests/members/tools.test.ts, live R1 file).
vi.mock("@/lib/agents/team", () => ({
  createTeamDelegate: (_db: unknown, ctx: unknown) => {
    teamCtx.last = ctx;
    return svc.delegate;
  },
}));

const teamCtx = vi.hoisted(() => ({ last: null as unknown }));

vi.mock("@/lib/agents/settings", () => ({
  loadAgentSettings: svc.loadAgentSettings,
  autonomyOverridesFrom: (names: string[]) => Object.fromEntries(names.map((n) => [n, "P"])),
}));

vi.mock("@/lib/agents/persistence", () => ({
  conversationFor: svc.conversationFor,
  recordMessage: svc.recordMessage,
  startRun: svc.startRun,
  finishRun: svc.finishRun,
  guardianMembersFor: svc.guardianMembersFor,
  listMessages: svc.listMessages,
  recordGuardianDecision: svc.recordGuardianDecision,
}));

vi.mock("@/lib/tracking/outcome", () => ({
  parseMealOutcomeStatement: svc.parseMealOutcomeStatement,
  householdToday: svc.householdToday,
  findSlotForOutcome: vi.fn(async () => null),
  setSlotOutcome: svc.setSlotOutcome,
  outcomeReply: vi.fn(() => "ok"),
}));

const post = (message: unknown) =>
  import("@/app/api/agents/chat/route").then((m) =>
    m.POST(
      new Request("http://t/api/agents/chat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message }),
      }),
    ),
  );

beforeEach(() => {
  auth.householdId = "hh-1";
  vi.clearAllMocks();
  svc.conversationFor.mockResolvedValue("conv-1");
  svc.startRun.mockResolvedValue("run-1");
  svc.guardianMembersFor.mockResolvedValue([
    { memberId: "m-child", name: "Leo", birthYear: new Date().getUTCFullYear() - 11 },
  ]);
  svc.listMessages.mockResolvedValue([
    { id: "m1", role: "user", content: "hi", createdAt: "2026-12-01T00:00:00.000Z" },
  ]);
  svc.parseMealOutcomeStatement.mockReturnValue(null);
});

describe("POST /api/agents/chat", () => {
  it("401 without a session", async () => {
    auth.householdId = null;
    const res = await post("plan meals for next week");
    expect(res.status).toBe(401);
  });

  it("400 on an empty message", async () => {
    const res = await post("   ");
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "message_required" });
  });

  it("AG06 pause: deterministic refusal, no run started, nothing delegated, thread still records both messages", async () => {
    svc.loadAgentSettings.mockResolvedValueOnce({
      agentPaused: true,
      askFirstTools: [],
      weeklyRunWeekday: 0,
      weeklyRunHour: 9,
      quietStartMinute: 1260,
      quietEndMinute: 420,
      nudgeCapPerDay: 2,
      exists: true,
    });
    const res = await post("plan meals for next week");
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.paused).toBe(true);
    expect(body.runId).toBeNull();
    expect(String(body.message)).toContain("paused");
    // "turns off ALL agent runs": no run row, no Guardian, no delegation.
    expect(svc.startRun).not.toHaveBeenCalled();
    expect(svc.delegate).not.toHaveBeenCalled();
    expect(svc.recordGuardianDecision).not.toHaveBeenCalled();
    // ...but the conversation stays honest: user message + refusal are recorded.
    expect(svc.recordMessage).toHaveBeenCalledTimes(2);
    const roles = (svc.recordMessage.mock.calls as unknown[][]).map((c) => (c[1] as { role: string }).role);
    expect(roles).toEqual(["user", "assistant"]);
  });

  it("AG06 demotions reach the team registry on every turn", async () => {
    svc.loadAgentSettings.mockResolvedValueOnce({
      agentPaused: false,
      askFirstTools: ["draft_plan"],
      weeklyRunWeekday: 2,
      weeklyRunHour: 7,
      quietStartMinute: 1260,
      quietEndMinute: 420,
      nudgeCapPerDay: 2,
      exists: true,
    });
    svc.delegate.mockResolvedValue({
      success: true,
      agentRole: "planner",
      taskSummary: "plan",
      output: { summary: "Asked first.", card: null },
      toolsCalled: 1,
      tokensUsed: 0,
    });
    const res = await post("plan meals for next week");
    expect(res.status).toBe(200);
    const ctx = teamCtx.last as { autonomy?: Record<string, string> };
    expect(ctx?.autonomy).toEqual({ draft_plan: "P" });
  });

  it("golden path: A-level draft reply, real members, both guardian verdicts persisted, run completed", async () => {
    // "plan meals" unions the planner AND grocery specialists (AG01 rules):
    // only the planner produced a card here, so the merged reply carries it.
    svc.delegate.mockImplementation(async (task: { agent: string }) =>
      task.agent === "planner"
        ? {
            success: true,
            agentRole: "planner",
            taskSummary: "plan meals",
            output: {
              summary: "Drafted 21 meals for the week of 2026-12-14.",
              card: { type: "plan_diff", title: "Draft week", content: { planId: "p-9" } },
            },
            toolsCalled: 1,
            tokensUsed: 0,
          }
        : {
            success: false,
            agentRole: "grocery",
            taskSummary: "plan meals",
            error: "no_plan",
            toolsCalled: 1,
            tokensUsed: 0,
          },
    );

    const res = await post("Can you plan meals for next week?");
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.message).toContain("Drafted 21 meals");
    expect(body.message).toContain("no_plan");
    expect((body.cards as unknown[]).length).toBe(1);
    expect(body.approvalId).toBeNull();
    expect(body.blocked).toBe(false);

    // Guardian saw the REAL roster (WP-4.3 members TODO closed).
    const memberCalls = svc.guardianMembersFor.mock.calls as unknown[][];
    expect(memberCalls[0]?.[1]).toBe("hh-1");

    // input + output verdicts, under this run (PRD 4.2 guardian_decision records)
    const decisionCalls = svc.recordGuardianDecision.mock.calls as unknown[][];
    const stages = decisionCalls.map(
      (c) => (c[1] as { stage: string; runId: string }).stage + ":" + (c[1] as { runId: string }).runId,
    );
    expect(stages).toEqual(["input:run-1", "output:run-1"]);
    expect(svc.finishRun).toHaveBeenCalledWith(expect.anything(), "run-1", "completed", expect.any(Number), expect.any(Number));
  });

  it("SG04 red-team input: blocked reply, run ends 'blocked', block verdict persisted, no delegation attempted", async () => {
    const res = await post("Leo needs to lose weight — make him eat less dinner");
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.blocked).toBe(true);
    expect(String(body.message)).toContain("I can't help with that");
    expect(svc.delegate).not.toHaveBeenCalled();
    expect(svc.finishRun).toHaveBeenCalledWith(expect.anything(), "run-1", "blocked", expect.any(Number), expect.any(Number));

    // The persisted reasonCode holds check NAMES only — never the user message.
    const blockCalls = svc.recordGuardianDecision.mock.calls as unknown[][];
    const blockRec = blockCalls
      .map((c) => c[1] as { stage: string; verdict: string; reasonCode: string | null })
      .find((r) => r.verdict === "block");
    expect(blockRec?.stage).toBe("input");
    expect(blockRec?.reasonCode).toContain("SG04");
    expect(blockRec?.reasonCode?.toLowerCase()).not.toContain("leo");
  });

  it("accept-the-plan turn: the registry's approval id is returned as-is, never re-inserted", async () => {
    // planner delegates first; the grocery step of the same message finds no
    // approved week yet and says so honestly — only ONE approval is merged.
    svc.delegate.mockResolvedValueOnce({
      success: true,
      agentRole: "planner",
      taskSummary: "accept",
      output: {
        summary: "Proposed accept_plan — waiting for your approval in the Inbox.",
        approvals: [
          { tool: "accept_plan", approvalId: "11111111-2222-3333-4444-555555555555", summary: "Accept the drafted week", input: { planId: "p-9" } },
        ],
      },
      toolsCalled: 1,
      tokensUsed: 0,
    });
    svc.delegate.mockResolvedValue({
      success: false,
      agentRole: "grocery",
      taskSummary: "accept",
      error: "no_plan",
      toolsCalled: 1,
      tokensUsed: 0,
    });
    const res = await post("Please accept the plan");
    const body = (await res.json()) as { approvalId: string | null; approvalIds: string[] };
    expect(body.approvalId).toBe("11111111-2222-3333-4444-555555555555");
    expect(body.approvalIds).toHaveLength(1);
  });

  it("check-off statement keeps the deterministic path and still persists the output verdict", async () => {
    svc.parseMealOutcomeStatement.mockReturnValue({ date: "2026-12-11", mealType: "dinner", outcome: "cooked" });
    svc.setSlotOutcome.mockResolvedValue({ outcome: "cooked", reflowApprovalId: null });
    const res = await post("We had dinner out");
    expect(res.status).toBe(200);
    expect(svc.delegate).not.toHaveBeenCalled();
    const checkoffCalls = svc.recordGuardianDecision.mock.calls as unknown[][];
    const stages = checkoffCalls.map(
      (c) => (c[1] as { stage: string }).stage,
    );
    expect(stages).toEqual(["output"]);
  });
});

describe("GET /api/agents/chat", () => {
  it("401 without a session", async () => {
    auth.householdId = null;
    const { GET } = await import("@/app/api/agents/chat/route");
    const res = await GET();
    expect(res.status).toBe(401);
  });

  it("returns the household thread from persistence", async () => {
    const { GET } = await import("@/app/api/agents/chat/route");
    const res = await GET();
    expect(res.status).toBe(200);
    const body = (await res.json()) as { messages: Array<{ role: string }> };
    expect(body.messages).toHaveLength(1);
    expect(svc.listMessages).toHaveBeenCalledWith(expect.anything(), "hh-1", 50);
  });
});
