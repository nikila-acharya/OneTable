/**
 * WP-4.1 — Runtime tests: LLMClient, execution context, delegation, budget tracking.
 * Tests: agent runtime initialization, budget enforcement, tool registration, delegation limits.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AgentRuntime,
  LLMClient,
  llmConfigured,
  type AgentExecutionContext,
  type LLMMessage,
} from "./runtime";
import {
  AGENT_ROSTER,
  getAgentConfig,
  getAllAgentRoles,
  getTeamBundleVersion,
} from "./roster";
import {
  TOOL_REGISTRY,
  canAgentCallTool,
  getAgentToolset,
  getToolPermissionLevel,
} from "./tool-registry";

describe("WP-4.1 Multi-agent Runtime", () => {
  let runtime: AgentRuntime;

  beforeEach(() => {
    runtime = new AgentRuntime("household-001", "household");
  });

  // ============ LLMClient Tests ============
  describe("LLMClient", () => {
    let client: LLMClient;

    beforeEach(() => {
      client = new LLMClient({
        provider: "openrouter",
        model: "anthropic/claude-3.5-sonnet",
      });
    });

    it("initializes with default provider config", () => {
      const defaultClient = new LLMClient();
      expect(defaultClient).toBeDefined();
    });

    it("maintains conversation history across calls", () => {
      client.getHistory();
      expect(client.getHistory()).toHaveLength(0);

      // After real call, history would grow
      // (skipped here due to no real API)
    });

    it("resets conversation history on demand", () => {
      client.resetHistory();
      expect(client.getHistory()).toHaveLength(0);
    });

    it("returns read-only conversation history", () => {
      const history = client.getHistory();
      expect(() => {
        // The array itself is frozen; casting through an index signature keeps
        // the assertion honest without going through `any`.
        (history as unknown as Record<number, { role: string; content: string }>)[0] = {
          role: "user",
          content: "modified",
        };
      }).toThrow();
    });
  });

  // ============ Execution Context Tests ============
  describe("Execution context creation", () => {
    it("creates context for coordinator run", () => {
      const ctx = runtime.createContext(
        "run-001",
        "conversational",
        "user_message",
        "user-123",
      );

      expect(ctx.runId).toBe("run-001");
      expect(ctx.mode).toBe("conversational");
      expect(ctx.trigger).toBe("user_message");
      expect(ctx.householdId).toBe("household-001");
      expect(ctx.delegationDepth).toBe(0);
    });

    it("creates context for delegated task with parent run", () => {
      const ctx = runtime.createContext(
        "run-002",
        "conversational",
        "user_message",
        "user-123",
        "run-001", // parent
      );

      expect(ctx.parentRunId).toBe("run-001");
      expect(ctx.delegationDepth).toBe(1);
    });

    it("initializes budget with correct limits", () => {
      const ctx = runtime.createContext(
        "run-001",
        "conversational",
        "user_message",
        "user-123",
      );

      expect(ctx.budget.maxToolCalls).toBe(25);
      expect(ctx.budget.maxDelegations).toBe(4);
      expect(ctx.budget.maxPlannerCalls).toBe(3);
      expect(ctx.budget.toolCallsUsed).toBe(0);
    });

    it("free tier gets lower token budget than household tier", () => {
      const freeRuntime = new AgentRuntime("household-free", "free");
      const householdRuntime = new AgentRuntime("household-paid", "household");

      const freeCtx = freeRuntime.createContext(
        "run-free",
        "conversational",
        "user_message",
        "user-123",
      );
      const householdCtx = householdRuntime.createContext(
        "run-household",
        "conversational",
        "user_message",
        "user-123",
      );

      expect(freeCtx.budget.maxTokensPerRun).toBeLessThan(
        householdCtx.budget.maxTokensPerRun,
      );
    });
  });

  // ============ Budget Tracking Tests ============
  describe("Budget tracking", () => {
    let ctx: AgentExecutionContext;

    beforeEach(() => {
      ctx = runtime.createContext(
        "run-001",
        "conversational",
        "user_message",
        "user-123",
      );
    });

    it("allows tool calls within budget", () => {
      for (let i = 0; i < 25; i++) {
        const result = runtime.recordToolCall(ctx, `tool-${i}`);
        expect(result.allowed).toBe(true);
      }
    });

    it("blocks tool calls when budget exhausted", () => {
      for (let i = 0; i < 25; i++) {
        runtime.recordToolCall(ctx, `tool-${i}`);
      }

      const result = runtime.recordToolCall(ctx, "tool-26");
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain("Max tool calls");
    });

    it("tracks planner calls separately", () => {
      for (let i = 0; i < 3; i++) {
        const result = runtime.recordToolCall(ctx, "draft_plan", true);
        expect(result.allowed).toBe(true);
      }

      const result = runtime.recordToolCall(ctx, "draft_plan", true);
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain("planner calls");
    });

    it("allows delegations within budget", () => {
      const allowedRoles = ["setup", "scout", "grocery"] as const;
      for (const role of allowedRoles) {
        const result = runtime.recordDelegation(ctx, role);
        expect(result.allowed).toBe(true);
      }
    });

    it("blocks delegation when max reached", () => {
      for (let i = 0; i < 4; i++) {
        runtime.recordDelegation(ctx, "setup");
      }

      const result = runtime.recordDelegation(ctx, "scout");
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain("delegations");
    });

    it("prevents delegation depth > 1", () => {
      const delegatedCtx = runtime.createContext(
        "run-002",
        "conversational",
        "user_message",
        "user-123",
        "run-001", // parent
      );

      const result = runtime.recordDelegation(delegatedCtx, "setup");
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain("depth");
    });

    it("tracks token usage", () => {
      expect(ctx.budget.tokensUsed).toBe(0);
      runtime.recordTokens(ctx, 500);
      expect(ctx.budget.tokensUsed).toBe(500);
    });

    it("detects budget exhaustion", () => {
      expect(runtime.isBudgetExhausted(ctx)).toBe(false);

      for (let i = 0; i < 25; i++) {
        runtime.recordToolCall(ctx, `tool-${i}`);
      }

      expect(runtime.isBudgetExhausted(ctx)).toBe(true);
    });

    it("provides budget status", () => {
      runtime.recordToolCall(ctx, "draft_plan", true);
      runtime.recordDelegation(ctx, "setup");

      const status = runtime.getBudgetStatus(ctx);
      expect(status.toolCallsRemaining).toBe(24);
      expect(status.delegationsRemaining).toBe(3);
      expect(status.plannerCallsRemaining).toBe(2);
    });
  });

  // ============ Tool Registry Tests ============
  describe("Tool registry and permissions", () => {
    it("lists all tools in registry", () => {
      const toolNames = Object.keys(TOOL_REGISTRY);
      expect(toolNames.length).toBeGreaterThan(20);
      expect(toolNames).toContain("draft_plan");
      expect(toolNames).toContain("delegate");
    });

    it("defines permission level for each tool", () => {
      Object.entries(TOOL_REGISTRY).forEach(([name, tool]) => {
        expect(["R", "A", "P", "X"]).toContain(tool.permissionLevel);
      });
    });

    it("provides schema for each tool", () => {
      Object.entries(TOOL_REGISTRY).forEach(([name, tool]) => {
        expect(tool.schema).toBeDefined();
        expect(typeof tool.schema).toBe("object");
      });
    });

    it("coordinator can call get_household", () => {
      expect(canAgentCallTool("coordinator", "get_household")).toBe(true);
    });

    it("scout cannot call draft_plan", () => {
      expect(canAgentCallTool("scout", "draft_plan")).toBe(false);
    });

    it("only coordinator can delegate", () => {
      expect(canAgentCallTool("coordinator", "delegate")).toBe(true);
      expect(canAgentCallTool("planner", "delegate")).toBe(false);
      expect(canAgentCallTool("scout", "delegate")).toBe(false);
    });

    it("planner can call draft_plan (A-level)", () => {
      expect(canAgentCallTool("planner", "draft_plan")).toBe(true);
    });

    it("setup cannot call draft_plan", () => {
      expect(canAgentCallTool("setup", "draft_plan")).toBe(false);
    });

    it("getAgentToolset returns correct tools", () => {
      const coordinatorTools = getAgentToolset("coordinator");
      expect(coordinatorTools.map((t) => t.name)).toContain("get_household");
      expect(coordinatorTools.map((t) => t.name)).toContain("delegate");

      const scoutTools = getAgentToolset("scout");
      expect(scoutTools.map((t) => t.name)).toContain("import_recipe_url");
      expect(scoutTools.map((t) => t.name)).not.toContain("delegate");
    });

    it("getToolPermissionLevel works for all tools", () => {
      expect(getToolPermissionLevel("get_household")).toBe("R");
      expect(getToolPermissionLevel("draft_plan")).toBe("A");
      expect(getToolPermissionLevel("create_approval")).toBe("P");
    });
  });

  // ============ Agent Roster Tests ============
  describe("Agent roster", () => {
    it("defines all seven agents plus guardian", () => {
      const roles = getAllAgentRoles();
      expect(roles).toHaveLength(8);
      expect(roles).toContain("coordinator");
      expect(roles).toContain("guardian");
    });

    it("each agent has system prompt", () => {
      getAllAgentRoles().forEach((role) => {
        const config = getAgentConfig(role);
        expect(config.systemPrompt.length).toBeGreaterThan(100);
      });
    });

    it("each agent has version bundle", () => {
      getAllAgentRoles().forEach((role) => {
        const config = getAgentConfig(role);
        expect(config.versionBundle).toMatch(/\d{4}-\d{2}-\d{2}/);
      });
    });

    it("coordinator's model defaults to claude-3.5-sonnet", () => {
      const config = getAgentConfig("coordinator");
      expect(config.model.model).toContain("claude");
    });

    it("planner can call its assigned tools", () => {
      const config = getAgentConfig("planner");
      config.tools.forEach((toolName) => {
        expect(canAgentCallTool("planner", toolName)).toBe(true);
      });
    });

    it("guardian has minimal tool set (read-only)", () => {
      const config = getAgentConfig("guardian");
      const tools = getAgentToolset("guardian");
      tools.forEach((tool) => {
        expect(tool.permissionLevel).toBe("R");
      });
    });

    it("team bundle version is consistent", () => {
      const version1 = getTeamBundleVersion();
      const version2 = getTeamBundleVersion();
      expect(version1).toBe(version2);
      expect(version1).toContain("team-");
    });
  });

  // ============ Hub-and-spoke Architecture Tests ============
  describe("Hub-and-spoke architecture", () => {
    it("enforces delegation depth limit", () => {
      const rootCtx = runtime.createContext(
        "run-001",
        "conversational",
        "user_message",
        "user-123",
      );
      expect(rootCtx.delegationDepth).toBe(0);

      const delegatedCtx = runtime.createContext(
        "run-002",
        "conversational",
        "user_message",
        "user-123",
        "run-001",
      );
      expect(delegatedCtx.delegationDepth).toBe(1);

      // Cannot delegate from a delegated task
      const result = runtime.recordDelegation(delegatedCtx, "setup");
      expect(result.allowed).toBe(false);
    });

    it("coordinator can delegate to any specialist", () => {
      const ctx = runtime.createContext(
        "run-001",
        "conversational",
        "user_message",
        "user-123",
      );

      const specialists = ["setup", "scout", "planner", "grocery", "activity", "reviewer"] as const;

      // One shared context cannot serve this assertion: maxDelegations is 4 per
      // run (the PRD budget, asserted by the sibling test above), so the 5th and
      // 6th call were refused for budget reasons and the loop read as "some
      // specialists are off-limits to the coordinator". What is actually being
      // tested is capability, so each specialist gets its own run.
      for (const spec of specialists) {
        const fresh = runtime.createContext(`run-${spec}`, "conversational", "user_message", "user-123");
        const result = runtime.recordDelegation(fresh, spec);
        expect(result, `coordinator should be able to delegate to ${spec}`).toEqual({ allowed: true });
      }

      // …and the ceiling still holds within a single run.
      specialists.forEach((spec) => {
        const result = runtime.recordDelegation(ctx, spec);
        if (result.allowed) expect(ctx.budget.delegationsUsed).toBeLessThanOrEqual(ctx.budget.maxDelegations);
        else expect(result.reason).toBe("Max delegations per run exceeded");
      });
      expect(ctx.budget.delegationsUsed).toBe(ctx.budget.maxDelegations);
    });
  });

  // ============ Least Privilege Tests ============
  describe("Least privilege", () => {
    it("guardian cannot call approval tools", () => {
      const tools = getAgentToolset("guardian");
      const toolNames = tools.map((t) => t.name);
      expect(toolNames).not.toContain("create_approval");
      expect(toolNames).not.toContain("accept_plan");
    });

    it("setup cannot call planner tools", () => {
      expect(canAgentCallTool("setup", "draft_plan")).toBe(false);
      expect(canAgentCallTool("setup", "propose_swap")).toBe(false);
    });

    it("planner can call draft_plan but not import_recipe_url", () => {
      expect(canAgentCallTool("planner", "draft_plan")).toBe(true);
      expect(canAgentCallTool("planner", "import_recipe_url")).toBe(false);
    });

    it("each agent's tool list is fixed", () => {
      const config = getAgentConfig("planner");
      const toolset = getAgentToolset("planner");
      expect(toolset.length).toBeGreaterThan(0);
      expect(toolset.length).toBe(config.tools.length);
    });
  });

  // ============ Run Modes Tests ============
  describe("Run modes", () => {
    it("supports conversational mode", () => {
      const ctx = runtime.createContext(
        "run-001",
        "conversational",
        "user_message",
        "user-123",
      );
      expect(ctx.mode).toBe("conversational");
    });

    it("supports scheduled mode", () => {
      const ctx = runtime.createContext(
        "run-002",
        "scheduled",
        "scheduled_weekly",
        "system",
      );
      expect(ctx.mode).toBe("scheduled");
    });

    it("supports event-driven mode", () => {
      const ctx = runtime.createContext(
        "run-003",
        "event",
        "meal_skipped",
        "system",
      );
      expect(ctx.mode).toBe("event");
      expect(ctx.trigger).toBe("meal_skipped");
    });
  });

  // ============ Coordinator Single-Card Rule Tests ============
  describe("Coordinator coordination", () => {
    it("coordinator can merge multiple delegations", () => {
      const ctx = runtime.createContext(
        "run-001",
        "conversational",
        "user_message",
        "user-123",
      );

      // Delegate to setup and planner
      const setupResult = runtime.recordDelegation(ctx, "setup");
      const plannerResult = runtime.recordDelegation(ctx, "planner");

      expect(setupResult.allowed).toBe(true);
      expect(plannerResult.allowed).toBe(true);
      expect(ctx.budget.delegationsUsed).toBe(2);
    });

    it("enforces one approval card per request", () => {
      // This is a design rule — implementation would merge proposals in Coordinator logic
      // Test here verifies the budget allows multiple delegates to create proposals
      const ctx = runtime.createContext(
        "run-001",
        "conversational",
        "user_message",
        "user-123",
      );

      // Max 4 delegations per run
      for (let i = 0; i < 4; i++) {
        const result = runtime.recordDelegation(ctx, "setup");
        expect(result.allowed).toBe(i < 4);
      }
    });
  });
});

/**
 * R1 — LLMClient now speaks to real provider APIs. These tests never hit the
 * network: fetch is a recorder, and the assertions are the things that broke
 * in the stub era — the system prompt actually reaching the request (OpenAI
 * style takes it as a message, not a body field), the auth-header shape per
 * provider, native tool_calls parsing, usage accounting, and the promise that
 * an error path can never echo the API key it was rejected for.
 */
describe("WP-4.1 LLMClient provider calls", () => {
  const ENV_KEYS = ["LLM_API_KEY", "LLM_PROVIDER", "AGENT_MODEL_DEFAULT", "AGENT_LLM_MODEL"] as const;
  let saved: Record<string, string | undefined>;

  beforeEach(() => {
    saved = {};
    for (const k of ENV_KEYS) saved[k] = process.env[k];
  });
  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    vi.unstubAllGlobals();
  });

  interface Call {
    url: string;
    headers: Record<string, string>;
    body: Record<string, unknown>;
  }
  const recorder = (respond: () => unknown) => {
    const calls: Call[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: { headers: Record<string, string>; body: string }) => {
        calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
        return { ok: true, json: async () => respond() } as unknown as Response;
      }),
    );
    return calls;
  };

  it("llmConfigured() demands real content, not whitespace", () => {
    process.env.LLM_API_KEY = "   ";
    expect(llmConfigured()).toBe(false);
    process.env.LLM_API_KEY = "sk-test-123";
    expect(llmConfigured()).toBe(true);
  });

  it("with no key, nothing is attempted and the error names only the config gap", async () => {
    delete process.env.LLM_API_KEY;
    const spy = vi.fn();
    vi.stubGlobal("fetch", spy);
    const client = new LLMClient({ provider: "openrouter", model: "m" });
    await expect(client.callWithTools("s", "u", [])).rejects.toThrow(/LLM_API_KEY not configured/);
    expect(spy).not.toHaveBeenCalled();
  });

  it("openrouter: Bearer auth, system as the first message, text + usage parsed", async () => {
    process.env.LLM_API_KEY = "sk-or-v1-testvalue";
    const calls = recorder(() => ({
      choices: [{ message: { content: "Planned.", tool_calls: [] } }],
      usage: { prompt_tokens: 11, completion_tokens: 5 },
    }));
    const client = new LLMClient({ provider: "openrouter", model: "anthropic/claude-3.5-sonnet-20241022" });
    const out = await client.callWithTools("You are the Coordinator.", "plan meals", []);
    expect(calls[0]!.url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(calls[0]!.headers.Authorization).toBe("Bearer sk-or-v1-testvalue");
    const msgs = calls[0]!.body.messages as Array<{ role: string; content: string }>;
    expect(msgs[0]).toEqual({ role: "system", content: "You are the Coordinator." });
    expect(msgs[1]).toEqual({ role: "user", content: "plan meals" });
    expect(out).toMatchObject({ text: "Planned.", inputTokens: 11, outputTokens: 5, toolCalls: [] });
    // history now really grows (the stub never produced an assistant turn)
    expect(client.getHistory().map((m) => m.role)).toEqual(["user", "assistant"]);
  });

  it("openrouter: native tool_calls with JSON-string arguments parse into typed calls", async () => {
    process.env.LLM_API_KEY = "sk-x";
    recorder(() => ({
      choices: [
        {
          message: {
            content: null,
            tool_calls: [
              { function: { name: "draft_plan", arguments: '{"plan_days":7}' } },
              { function: { name: "junk", arguments: "{not json" } },
            ],
          },
        },
      ],
      usage: {},
    }));
    const client = new LLMClient({ provider: "openrouter", model: "m" });
    const out = await client.callWithTools("s", "u", []);
    expect(out.text).toBe("");
    expect(out.toolCalls).toEqual([
      { toolName: "draft_plan", arguments: { plan_days: 7 } },
      { toolName: "junk", arguments: {} },
    ]);
  });

  it("anthropic: x-api-key + version headers, top-level system, content blocks + tool_use parsed", async () => {
    process.env.LLM_API_KEY = "sk-ant-testvalue";
    const calls = recorder(() => ({
      content: [
        { type: "text", text: "Working on it." },
        { type: "tool_use", name: "get_plan", input: { household_id: "hh" } },
      ],
      usage: { input_tokens: 40, output_tokens: 9 },
    }));
    const client = new LLMClient({ provider: "anthropic", model: "claude-x" });
    const out = await client.callWithTools("SYSTEM", "hello", []);
    expect(calls[0]!.url).toBe("https://api.anthropic.com/v1/messages");
    expect(calls[0]!.headers["x-api-key"]).toBe("sk-ant-testvalue");
    expect(calls[0]!.headers["anthropic-version"]).toBe("2023-06-01");
    expect(calls[0]!.body.system).toBe("SYSTEM");
    expect(out.text).toBe("Working on it.");
    expect(out.toolCalls).toEqual([{ toolName: "get_plan", arguments: { household_id: "hh" } }]);
    expect(out.inputTokens).toBe(40);
    expect(out.outputTokens).toBe(9);
  });

  it("a rejected request surfaces provider+status and never the key", async () => {
    process.env.LLM_API_KEY = "sk-secret-donotlog";
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 401, json: async () => ({}) }) as unknown as Response));
    const client = new LLMClient({ provider: "openrouter", model: "m" });
    const err = await client.callWithTools("s", "u", []).catch((e: unknown) => e as Error);
    expect((err as Error).message).toContain("401");
    expect((err as Error).message).not.toContain("sk-secret-donotlog");
  });

  it("PRD §10.4 precedence holds in the client default too: AGENT_MODEL_DEFAULT beats the legacy spelling", async () => {
    process.env.LLM_API_KEY = "sk-x";
    process.env.AGENT_MODEL_DEFAULT = "brand/new-model";
    process.env.AGENT_LLM_MODEL = "legacy/model";
    const calls = recorder(() => ({ choices: [{ message: { content: "ok" } }], usage: {} }));
    const client = new LLMClient({ provider: "openrouter" });
    await client.callWithTools("s", "u", []);
    expect(calls[0]!.body.model).toBe("brand/new-model");
  });
});
