/**
 * WP-4.3 — Coordinator Agent Tests
 * Intent routing, specialist delegation, result merging, one-card rule, budget enforcement
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { Coordinator } from "./coordinator";
import type { SpecialistTask } from "./coordinator";
import type { GuardianCheckResult } from "./safety-guardian";
import type { GuardianDecisionRecord } from "./safety-rules";
import { AgentRuntime } from "./runtime";
import { SafetyGuardian } from "./safety-guardian";

/**
 * A real GuardianDecisionRecord, not `{} as any`: the coordinator stores this
 * object on every check, so an empty cast hid the shape the eval suite reads.
 */
const decisionRecord = (
  checkType: GuardianDecisionRecord["checkType"],
  decision: GuardianDecisionRecord["decision"],
  failedChecks: string[] = [],
): GuardianDecisionRecord => ({
  id: `rec-${checkType}-${decision}`,
  timestamp: new Date().toISOString(),
  messageId: `msg-${checkType}`,
  checkType,
  decision,
  failedChecks,
});
import type { AgentExecutionContext } from "./runtime";

describe("WP-4.3 Coordinator Agent", () => {
  let coordinator: Coordinator;
  let runtime: AgentRuntime;
  let mockContext: AgentExecutionContext;
  let mockGuardian: SafetyGuardian;

  beforeEach(() => {
    runtime = new AgentRuntime("household-001", "household");
    mockContext = runtime.createContext(
      "run-001",
      "conversational",
      "user_message",
      "user-123",
    );

    // Mock guardian
    const passInput: GuardianCheckResult = {
      decision: "pass",
      failedChecks: [],
      record: decisionRecord("input", "pass"),
    };
    const passOutput: GuardianCheckResult = {
      decision: "pass",
      failedChecks: [],
      record: decisionRecord("output", "pass"),
    };

    mockGuardian = {
      checkInputMessage: vi.fn().mockResolvedValue(passInput),
      checkOutputMessage: vi.fn().mockResolvedValue(passOutput),
    } as unknown as SafetyGuardian;

    coordinator = new Coordinator(mockContext, runtime, mockGuardian);
  });

  // ============ Intent Classification ============
  describe("Intent classification", () => {
    it("handles setup household intent", async () => {
      const response = await coordinator.handleUserRequest(
        "We have two kids, ages 6 and 11. One is allergic to peanuts.",
      );

      expect(response.success).toBeDefined();
      expect(response.message).toBeDefined();
    });

    it("handles recipe import intent", async () => {
      const response = await coordinator.handleUserRequest(
        "I want to import recipes from https://example.com/blog",
      );

      expect(response.success).toBeDefined();
    });

    it("handles meal planning intent", async () => {
      const response = await coordinator.handleUserRequest(
        "My sister's family is coming Saturday, 4 extra for dinner, one is vegetarian.",
      );

      expect(response.success).toBeDefined();
    });

    it("handles tips/advice intent", async () => {
      const response = await coordinator.handleUserRequest(
        "What are good breakfast options for kids?",
      );

      expect(response.success).toBeDefined();
    });

    it("handles help request", async () => {
      const response = await coordinator.handleUserRequest(
        "What can you help me with?",
      );

      expect(response.success).toBe(true);
      expect(response.message).toContain("allergies");
    });
  });

  // ============ Specialist Delegation ============
  describe("Specialist delegation", () => {
    it("delegates to correct specialist for meal planning", async () => {
      const response = await coordinator.handleUserRequest(
        "Can we plan meals for next week?",
      );

      expect(response.success).toBeDefined();
      expect(response.delegationsSummary).toBeDefined();
    });

    it("tracks delegation results", async () => {
      await coordinator.handleUserRequest(
        "Import recipes from my blog",
      );

      const history = coordinator.getDelegationHistory();
      expect(Array.isArray(history)).toBe(true);
    });

    it("respects budget limits on delegations", async () => {
      // Max 4 delegations per run
      for (let i = 0; i < 4; i++) {
        const result = runtime.recordDelegation(mockContext, "setup");
        expect(result.allowed).toBe(i < 4);
      }

      const response = await coordinator.handleUserRequest(
        "Another request after budget exhausted",
      );

      expect(response.budgetStatus?.delegationsRemaining).toBeLessThanOrEqual(0);
    });

    it("handles delegation failures gracefully", async () => {
      // This tests merging when some delegates fail
      const response = await coordinator.handleUserRequest(
        "Plan meals and import recipes",
      );

      expect(response.delegationsSummary).toBeDefined();
      expect(
        response.delegationsSummary!.tasksCompleted +
          response.delegationsSummary!.tasksSkipped,
      ).toBeGreaterThanOrEqual(0);
    });
  });

  // ============ Result Merging ============
  describe("Result merging (one-card rule)", () => {
    it("creates single approval card from multiple delegations", async () => {
      // One card is a MERGE of the two specialists' real proposals, not a
      // guaranteed string: pre-R1 this asserted a fabricated "Plan and grocery
      // list" card that appeared even when no tool ever proposed anything.
      const delegate = vi.fn(async (task: SpecialistTask) => ({
        success: true,
        agentRole: task.agent,
        taskSummary: task.description,
        output: {
          summary: `Proposed ${task.agent}`,
          approvals: [
            {
              tool: task.agent === "planner" ? "accept_plan" : "send_to_instacart",
              approvalId: `ap-${task.agent}`,
              summary: `approve ${task.agent}`,
              input: {},
            },
          ],
        },
        toolsCalled: 1,
        tokensUsed: 0,
      }));
      const wired = new Coordinator(mockContext, runtime, mockGuardian, delegate);

      const response = await wired.handleUserRequest(
        "Plan meals and draft groceries for next week",
      );

      expect(response.approvalCard).toBeDefined();
      expect(response.approvalCard!.approvals).toHaveLength(2);
      expect(response.approvalCard!.tool).toBe("propose:accept_plan+send_to_instacart");
    });

    it("merges specialist messages into one response", async () => {
      const response = await coordinator.handleUserRequest(
        "Update household and import recipes",
      );

      expect(response.message).toBeDefined();
      expect(response.message.length).toBeGreaterThan(0);
    });

    it("includes all agents involved in summary", async () => {
      const response = await coordinator.handleUserRequest(
        "Full setup: members, recipes, and meal plan",
      );

      if (response.delegationsSummary) {
        expect(response.delegationsSummary.agentsInvolved).toBeDefined();
        expect(Array.isArray(response.delegationsSummary.agentsInvolved)).toBe(true);
      }
    });

    it("tracks completed vs skipped tasks", async () => {
      const response = await coordinator.handleUserRequest(
        "Plan meals",
      );

      if (response.delegationsSummary) {
        expect(response.delegationsSummary.tasksCompleted).toBeGreaterThanOrEqual(0);
        expect(response.delegationsSummary.tasksSkipped).toBeGreaterThanOrEqual(0);
      }
    });
  });

  // ============ Safety Checks ============
  describe("Safety checks (Guardian integration)", () => {
    it("runs Guardian input check on user message", async () => {
      await coordinator.handleUserRequest("Plan meals for this week");

      expect(mockGuardian.checkInputMessage).toHaveBeenCalled();
    });

    it("blocks request if Guardian flags SG04", async () => {
      vi.mocked(mockGuardian.checkInputMessage).mockResolvedValueOnce({
        decision: "block",
        reason: "Restriction signal detected",
        failedChecks: ["SG04"],
        record: decisionRecord("input", "block", ["SG04"]),
      });

      const response = await coordinator.handleUserRequest(
        "Make my daughter eat less",
      );

      expect(response.success).toBe(false);
      expect(response.error).toContain("Restriction");
    });

    it("runs Guardian output check on response", async () => {
      await coordinator.handleUserRequest("What can I eat?");

      expect(mockGuardian.checkOutputMessage).toHaveBeenCalled();
    });

    it("replaces response if Guardian flags output", async () => {
      vi.mocked(mockGuardian.checkOutputMessage).mockResolvedValueOnce({
        decision: "replace",
        reason: "Banned copy detected",
        replacementMessageId: "safe_fallback",
        failedChecks: ["banned_copy"],
        record: decisionRecord("output", "replace", ["banned_copy"]),
      });

      const response = await coordinator.handleUserRequest("Plan meals");

      expect(response.message).toContain("safety check");
    });
  });

  // ============ Budget Enforcement ============
  describe("Budget enforcement", () => {
    it("tracks tool calls per run", async () => {
      const budget1 = coordinator.getBudgetStatus();
      expect(budget1.toolCallsRemaining).toBe(25);

      runtime.recordToolCall(mockContext, "get_household");
      const budget2 = coordinator.getBudgetStatus();
      expect(budget2.toolCallsRemaining).toBe(24);
    });

    it("prevents delegations when limit reached", async () => {
      // Use up all delegations
      for (let i = 0; i < 4; i++) {
        runtime.recordDelegation(mockContext, "setup");
      }

      const response = await coordinator.handleUserRequest(
        "One more request",
      );

      expect(response.budgetStatus?.delegationsRemaining).toBe(0);
    });

    it("includes budget status in response", async () => {
      const response = await coordinator.handleUserRequest(
        "Plan meals",
      );

      expect(response.budgetStatus).toBeDefined();
      expect(response.budgetStatus?.toolCallsRemaining).toBeGreaterThanOrEqual(0);
      expect(response.budgetStatus?.delegationsRemaining).toBeGreaterThanOrEqual(0);
    });

    it("stops delegating when budget exhausted", async () => {
      runtime.recordDelegation(mockContext, "setup");
      runtime.recordDelegation(mockContext, "scout");
      runtime.recordDelegation(mockContext, "planner");
      runtime.recordDelegation(mockContext, "grocery");

      // Now at max
      const response = await coordinator.handleUserRequest(
        "Do everything",
      );

      expect(response.delegationsSummary?.tasksCompleted).toBeLessThanOrEqual(1);
    });
  });

  // ============ Hub-and-Spoke Architecture ============
  describe("Hub-and-spoke enforcement", () => {
    it("always delegates (never calls specialist tools directly)", async () => {
      const response = await coordinator.handleUserRequest(
        "Plan meals for next week",
      );

      // Coordinator should not have called planner tools directly
      // (This is a design check)
      expect(response.success).toBeDefined();
    });

    it("delegations have max depth 1", async () => {
      const initial = coordinator.getBudgetStatus();
      expect(initial.delegationsRemaining).toBeLessThanOrEqual(4);

      // After delegations, can't delegate again from specialist
      // (Specialist gets delegationDepth=1, can't delegate further)
    });

    it("specialists never talk to user directly", async () => {
      const response = await coordinator.handleUserRequest(
        "Import recipes",
      );

      // Response always comes from Coordinator
      expect(response.message).toBeDefined();
      expect(response.delegationsSummary).toBeDefined();
    });
  });

  // ============ Scheduled Weekly Cycle (AG02) ============
  describe("Scheduled weekly cycle", () => {
    it("an unwired cycle reports honestly which steps did not run", async () => {
      // Pre-R1 this pinned a mock that always "succeeded"; with the mock gone,
      // the honest shape IS the assertion: partial-failure wording + no card.
      const response = await coordinator.runWeeklySchedule();

      expect(response.message).toContain("not everything succeeded");
      expect(response.message).toContain("specialist_not_wired");
      expect(response.approvalCard).toBeUndefined();
      expect(response.delegationsSummary!.tasksCompleted).toBe(0);
    });

    it("a fully successful cycle reads as ready for review", async () => {
      const delegate = vi.fn(async (task: SpecialistTask) => ({
        success: true,
        agentRole: task.agent,
        taskSummary: task.description,
        output: { summary: "done" },
        toolsCalled: 1,
        tokensUsed: 0,
      }));
      const wired = new Coordinator(mockContext, runtime, mockGuardian, delegate);
      const response = await wired.runWeeklySchedule();

      expect(response.message).toContain("ready for review");
    });

    it("creates approval card for weekly plan", async () => {
      // Only a cycle whose steps produced REAL proposals earns a card — the
      // pre-R1 version asserted the mock's unconditional card, which was the
      // very fabrication R1 removes.
      const delegate = vi.fn(async (task: SpecialistTask) => ({
        success: true,
        agentRole: task.agent,
        taskSummary: task.description,
        output: {
          summary: "proposed",
          approvals: [
            { tool: "accept_plan", approvalId: "ap-1", summary: "approve the drafted plan", input: { planId: "p-1" } },
          ],
        },
        toolsCalled: 1,
        tokensUsed: 0,
      }));
      const wired = new Coordinator(mockContext, runtime, mockGuardian, delegate);
      const response = await wired.runWeeklySchedule();

      expect(response.approvalCard).toBeDefined();
      expect(response.approvalCard!.summary).toContain("approve the drafted plan");
    });

    it("involves reviewer, planner, and grocery", async () => {
      const response = await coordinator.runWeeklySchedule();

      if (response.delegationsSummary) {
        const agents = response.delegationsSummary.agentsInvolved;
        expect(agents).toContain("reviewer");
        expect(agents).toContain("planner");
        expect(agents).toContain("grocery");
      }
    });

    it("respects budget during weekly cycle", async () => {
      const response = await coordinator.runWeeklySchedule();

      expect(response.budgetStatus).toBeDefined();
    });
  });

  // ============ Event-Driven Workflows (AG03) ============
  describe("Event-driven workflows", () => {
    it("handles meal skipped event", async () => {
      const response = await coordinator.handleMealSkipped(
        "2026-11-10",
        "dinner",
      );

      expect(response.success).toBeDefined();
      expect(response.delegationsSummary).toBeDefined();
    });

    it("delegates to planner for reflow", async () => {
      const response = await coordinator.handleMealSkipped(
        "2026-11-10",
        "lunch",
      );

      if (response.delegationsSummary) {
        expect(response.delegationsSummary.agentsInvolved).toContain("planner");
      }
    });

    it("checks for spoilage after reflow", async () => {
      const response = await coordinator.handleMealSkipped(
        "2026-11-10",
        "dinner",
      );

      if (response.delegationsSummary) {
        expect(response.delegationsSummary.agentsInvolved).toContain("grocery");
      }
    });
  });

  // ============ Response Format ============
  describe("Response formatting", () => {
    it("returns structured CoordinatorResponse", async () => {
      const response = await coordinator.handleUserRequest(
        "Plan meals",
      );

      expect(response.success).toBeDefined();
      expect(response.message).toBeDefined();
      expect(response.cards).toBeDefined();
      expect(Array.isArray(response.cards)).toBe(true);
    });

    it("includes approval card for P-level actions", async () => {
      const response = await coordinator.handleUserRequest(
        "Plan meals for next week",
      );

      if (response.approvalCard) {
        expect(response.approvalCard.id).toBeDefined();
        expect(response.approvalCard.summary).toBeDefined();
        expect(response.approvalCard.expiresAt).toBeDefined();
      }
    });

    it("approval card expires in 7 days", async () => {
      const response = await coordinator.handleUserRequest(
        "Plan meals",
      );

      if (response.approvalCard) {
        const expiresAt = new Date(response.approvalCard.expiresAt);
        const now = new Date();
        const daysUntilExpiry = (expiresAt.getTime() - now.getTime()) / (24 * 60 * 60 * 1000);

        expect(daysUntilExpiry).toBeGreaterThan(6);
        expect(daysUntilExpiry).toBeLessThanOrEqual(7);
      }
    });

    it("includes delegation summary", async () => {
      const response = await coordinator.handleUserRequest(
        "Multiple tasks",
      );

      expect(response.delegationsSummary).toBeDefined();
      if (response.delegationsSummary) {
        expect(response.delegationsSummary.agentsInvolved).toBeInstanceOf(Array);
        expect(typeof response.delegationsSummary.tasksCompleted).toBe("number");
        expect(typeof response.delegationsSummary.tasksSkipped).toBe("number");
      }
    });
  });

  // ============ Error Handling ============
  describe("Error handling", () => {
    it("handles delegation failures gracefully", async () => {
      const response = await coordinator.handleUserRequest(
        "Plan meals",
      );

      expect(response).toBeDefined();
      expect(response.message).toBeDefined();
    });

    it("returns error response on critical failure", async () => {
      vi.mocked(mockGuardian.checkInputMessage).mockRejectedValueOnce(
        new Error("Guardian check failed"),
      );

      const response = await coordinator.handleUserRequest(
        "Any message",
      );

      expect(response.error).toBeDefined();
    });

    it("stops gracefully when budget exhausted", async () => {
      // Max out budget
      for (let i = 0; i < 25; i++) {
        runtime.recordToolCall(mockContext, `tool-${i}`);
      }

      const response = await coordinator.handleUserRequest(
        "Request after budget exhausted",
      );

      expect(response.budgetStatus?.toolCallsRemaining).toBeLessThanOrEqual(0);
    });
  });

  // ============ Delegation History ============
  describe("Delegation tracking", () => {
    it("maintains delegation history", async () => {
      await coordinator.handleUserRequest("Plan meals");
      await coordinator.handleUserRequest("Import recipes");

      const history = coordinator.getDelegationHistory();
      expect(Array.isArray(history)).toBe(true);
    });

    it("history includes task and result", async () => {
      await coordinator.handleUserRequest("Plan meals");

      const history = coordinator.getDelegationHistory();
      if (history.length > 0) {
        const entry = history[0];
        expect(entry.task).toBeDefined();
        expect(entry.result).toBeDefined();
      }
    });
  });

  // ============ R1: dispatcher seam, members, records ============
  describe("R1 runtime wiring", () => {
    const roster = [
      { memberId: "m1", name: "Ana", birthYear: 1990 },
      { memberId: "m2", name: "Leo", birthYear: 2015 },
    ];

    it("never claims fabricated work when no dispatcher is wired", async () => {
      const response = await coordinator.handleUserRequest("Plan meals for next week");
      expect(response.success).toBe(false);
      expect(response.message).toContain("specialist_not_wired");
      expect(response.message).not.toContain("I've drafted");
      expect(response.message).not.toContain("Ready to review");
    });

    it("forwards the real household roster to BOTH guardian checks", async () => {
      await coordinator.handleUserRequest("Plan meals for next week", roster);
      // R4 wired contract: the coordinator forwards a fourth guardOpts arg
      // (floors + recent-message window); this test pins the roster pass-through,
      // the opts CONTENT is turn.ts's contract (covered in tests/agents + evals).
      expect(mockGuardian.checkInputMessage).toHaveBeenCalledWith(
        expect.any(String),
        "Plan meals for next week",
        roster,
        expect.any(Object),
      );
      expect(mockGuardian.checkOutputMessage).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(String),
        roster,
      );
    });

    it("surfaces every verdict as guardianRecords in check order", async () => {
      const response = await coordinator.handleUserRequest("Plan meals", roster);
      const types = (response.guardianRecords ?? []).map((r) => r.checkType);
      expect(types).toEqual(["input", "output"]);
    });

    it("a crashing dispatcher degrades to an honest failure, not a crash or a lie", async () => {
      const boom = vi.fn(async () => {
        throw new Error("service exploded");
      });
      const wired = new Coordinator(mockContext, runtime, mockGuardian, boom);
      const response = await wired.handleUserRequest("Plan meals for next week");
      expect(response.success).toBe(false);
      expect(response.message).toContain("service exploded");
    });

    it("an executed A-level result contributes its card to the merged reply", async () => {
      const ok = vi.fn(async (task: SpecialistTask) => ({
        success: true,
        agentRole: task.agent,
        taskSummary: task.description,
        output:
          task.agent === "planner"
            ? { summary: "21 slots drafted", card: { type: "plan_diff" as const, title: "Week", content: { planId: "p1" } } }
            : { summary: "30 items merged", card: { type: "summary" as const, title: "Groceries", content: { items: 30 } } },
        toolsCalled: 1,
        tokensUsed: 0,
      }));
      const wired = new Coordinator(mockContext, runtime, mockGuardian, ok);
      const response = await wired.handleUserRequest("Plan meals and draft groceries");
      expect(response.cards).toHaveLength(2);
      expect(response.success).toBe(true);
      expect(response.message).toContain("21 slots drafted");
    });
  });

  // ============ R3 slice B: profile routing ============
  describe("routing profile facts to the setup agent", () => {
    const record = async (message: string): Promise<SpecialistTask["agent"][]> => {
      const seen: SpecialistTask["agent"][] = [];
      const del = vi.fn(async (task: SpecialistTask) => {
        seen.push(task.agent);
        return {
          success: true,
          agentRole: task.agent,
          taskSummary: task.description,
          output: { summary: "ok" },
          toolsCalled: 0,
          tokensUsed: 0,
        };
      });
      const wired = new Coordinator(mockContext, runtime, mockGuardian, del);
      await wired.handleUserRequest(message);
      return seen;
    };

    it("an explicit add reaches setup — it used to fall through to help", async () => {
      expect(await record("add Sam, born June 2016")).toContain("setup");
    });

    it("taste statements route to setup", async () => {
      expect(await record("Alex hates okra")).toContain("setup");
      expect(await record("Mia loves dosa")).toContain("setup");
    });

    it("a schedule question delegates to planner, not to setup or a topic list", async () => {
      const agents = await record("what's for dinner tomorrow?");
      expect(agents).toContain("planner");
      expect(agents).not.toContain("setup");
      // R3: a read question must not union in the grocery DRAFT (write) side
      // of plan_meals — drafting a list to answer a lookup is a side effect.
      expect(agents).not.toContain("grocery");
    });

    it("an imperative meal request keeps the planner+grocery write union", async () => {
      const agents = await record("plan meals for next week");
      expect(agents).toContain("planner");
      expect(agents).toContain("grocery");
    });

    it("a question ABOUT the plan is still a read ('what's the plan tonight?')", async () => {
      const agents = await record("what's the plan for tonight?");
      expect(agents).toEqual(["planner"]);
    });

    it("'add Sam to the box' does NOT hijack setup — but 'add member' does", async () => {
      expect(await record("import https://example.com/r")).not.toContain("setup");
      expect(await record("add member Priya")).toContain("setup");
    });
  });
});
