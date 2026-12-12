/**
 * WP-4.1 — Multi-agent runtime: LLMClient, execution context, delegation, limits and budget tracking.
 * Provides the core infrastructure for the seven-agent team.
 * Hub-and-spoke only: Coordinator delegates to specialists via delegate(), max 4 delegations per run.
 * Budget: max 25 tool calls per run, max 3 planner calls per user turn.
 */

import type { AgentToolDefinition, ToolPermissionLevel } from "./tool-registry";

export type AgentRole =
  | "coordinator"
  | "setup"
  | "scout"
  | "planner"
  | "grocery"
  | "activity"
  | "reviewer"
  | "guardian";

export type RunMode = "conversational" | "scheduled" | "event";
export type RunTrigger = "user_message" | "scheduled_weekly" | "meal_skipped" | "import_finished" | "spoilage_alert" | "checkin_due";

/**
 * Result of a delegated task — returned to Coordinator.
 */
export interface DelegationResult {
  success: boolean;
  agentRole: AgentRole;
  taskSummary: string;
  output?: unknown; // Structured result (plan, draft, etc.)
  error?: string;
  toolsCalled: number;
  tokensUsed: number;
}

/**
 * Runtime budget and limits tracking per run.
 */
export interface RuntimeBudget {
  maxToolCalls: number; // 25 per run
  maxDelegations: number; // 4 per run
  maxPlannerCalls: number; // 3 per user turn
  maxTokensPerRun: number; // Per tier, per household

  toolCallsUsed: number;
  delegationsUsed: number;
  plannerCallsThisTurn: number;
  tokensUsed: number;
}

/**
 * Execution context passed to each agent.
 */
export interface AgentExecutionContext {
  runId: string;
  mode: RunMode;
  trigger: RunTrigger;
  householdId: string;
  userId: string;
  timestamp: string; // ISO

  // Current run's budget
  budget: RuntimeBudget;

  // Memory and data accessors (read-only passed to agents via tools)
  memory: Record<string, unknown>;
  household: Record<string, unknown>;

  // Parent run tracking (for delegations)
  parentRunId?: string;
  delegationDepth: number;
}

/**
 * LLM provider configuration.
 */
export interface LLMProviderConfig {
  provider: "openrouter" | "openai" | "anthropic"; // env-configurable
  model: string; // e.g., "anthropic/claude-3.5-sonnet"
  temperature?: number;
  maxTokens?: number;
}

const PROVIDERS: readonly LLMProviderConfig["provider"][] = [
  "openrouter",
  "openai",
  "anthropic",
];

/**
 * Model pinned by ADR-016 (APPROVED, 2026-11-03): OpenRouter + Claude 3.5 Sonnet.
 * Previously the code used the moving alias `anthropic/claude-3.5-sonnet`; the ADR
 * names the dated snapshot, so an unannounced model change could not alter
 * Guardian behaviour while the eval baseline still claimed ADR-016 compliance.
 */
export const DEFAULT_AGENT_MODEL = "anthropic/claude-3.5-sonnet-20241022";

/**
 * PRD §10.4 provider variable.
 *
 * The code used to read `AGENT_LLM_PROVIDER`, which is not in the §10.4 list — so
 * the `LLM_PROVIDER` value set on Vercel was silently ignored and every deploy
 * fell back to the built-in default. The legacy name is still honoured as a
 * fallback so existing shells keep working, but the PRD name wins.
 */
export function llmProvider(): LLMProviderConfig["provider"] {
  return resolveProvider(process.env.LLM_PROVIDER ?? process.env.AGENT_LLM_PROVIDER);
}

/**
 * PRD §10.4 model chain for one agent:
 *   AGENT_MODEL_<NAME>  →  AGENT_MODEL_DEFAULT  →  ADR-016 model
 *
 * `agentKey` is the PRD's <NAME> segment, e.g. "GUARDIAN" for AGENT_MODEL_GUARDIAN.
 * The older `<NAME>_MODEL` spelling is accepted as a fallback for the same reason
 * as above. Callers may pass an explicit fallback for deliberately cheaper
 * agents; that keeps the override working while leaving per-agent cost choices
 * visible at the call site.
 */
export function agentModel(agentKey: string, fallback?: string): string {
  return (
    process.env[`AGENT_MODEL_${agentKey}`] ??
    process.env[`${agentKey}_MODEL`] ??
    process.env.AGENT_MODEL_DEFAULT ??
    fallback ??
    DEFAULT_AGENT_MODEL
  );
}

/**
 * Resolve the configured provider from the environment.
 *
 * Replaces eight `process.env.AGENT_LLM_PROVIDER as any` casts. A cast let a
 * typo'd value through as a valid provider, so the request would fail at call
 * time with an opaque error; anything unrecognised now falls back to the default.
 */
export function resolveProvider(envValue?: string): LLMProviderConfig["provider"] {
  return PROVIDERS.includes(envValue as LLMProviderConfig["provider"])
    ? (envValue as LLMProviderConfig["provider"])
    : "openrouter";
}

/**
 * Whether an LLM key is configured. Read at call time (never module load) so
 * tests and rotation can vary it. When false, LLM advisory checks are skipped —
 * the deterministic guards remain unconditional (PRD 7.3 "deterministic first").
 */
export function llmConfigured(): boolean {
  return Boolean(process.env.LLM_API_KEY?.trim());
}

/** Per-provider endpoint + auth header shapes. One source, tested by name. */
const PROVIDER_REQUESTS: Record<
  LLMProviderConfig["provider"],
  { url: string; auth: (key: string) => Record<string, string> }
> = {
  openrouter: {
    url: "https://openrouter.ai/api/v1/chat/completions",
    auth: (key) => ({ Authorization: `Bearer ${key}` }),
  },
  openai: {
    url: "https://api.openai.com/v1/chat/completions",
    auth: (key) => ({ Authorization: `Bearer ${key}` }),
  },
  anthropic: {
    url: "https://api.anthropic.com/v1/messages",
    auth: (key) => ({ "x-api-key": key, "anthropic-version": "2023-06-01" }),
  },
};

/** Wall-clock cap for a provider call. Serverless routes must not hang on it. */
const LLM_REQUEST_TIMEOUT_MS = 30_000;

/**
 * Native tool call from LLM (structured, not tool_use wrapper).
 */
export interface LLMToolCall {
  toolName: string;
  arguments: Record<string, unknown>;
}

/**
 * LLM message in conversation.
 */
export interface LLMMessage {
  role: "user" | "assistant";
  content: string;
}

/**
 * LLMClient — Provider-agnostic client with native tool calling.
 * Handles OpenRouter, OpenAI, Anthropic with consistent interface.
 */
export class LLMClient {
  private provider: LLMProviderConfig;
  private conversationHistory: LLMMessage[] = [];

  constructor(config?: Partial<LLMProviderConfig>) {
    this.provider = {
      provider: llmProvider(),
      // PRD §10.4 name first; the legacy spelling only as a fallback (same
      // precedence rule as agentModel()/llmProvider() above).
      model: process.env.AGENT_MODEL_DEFAULT ?? process.env.AGENT_LLM_MODEL ?? DEFAULT_AGENT_MODEL,
      temperature: 0.7,
      maxTokens: 2000,
      ...config,
    };
  }

  /**
   * Call LLM with tool definitions; returns text or tool calls.
   * Provider-agnostic interface normalizes native tool calling across OpenRouter/OpenAI/Anthropic.
   */
  async callWithTools(
    systemPrompt: string,
    userMessage: string,
    tools: AgentToolDefinition[],
  ): Promise<{
    text: string;
    toolCalls: LLMToolCall[];
    inputTokens: number;
    outputTokens: number;
  }> {
    // Add to conversation history
    this.conversationHistory.push({
      role: "user",
      content: userMessage,
    });

    // Build provider-specific request
    const request = this.buildRequest(systemPrompt, tools);

    try {
      // Call provider
      const response = await this.callProvider(request);

      // Parse response (provider-specific)
      const { text, toolCalls, tokens } = this.parseResponse(response);

      // Track conversation
      if (text) {
        this.conversationHistory.push({
          role: "assistant",
          content: text,
        });
      }

      return {
        text,
        toolCalls,
        inputTokens: tokens.input,
        outputTokens: tokens.output,
      };
    } catch (error) {
      throw new Error(
        `LLM call failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * Reset conversation history (for new tasks).
   */
  resetHistory(): void {
    this.conversationHistory = [];
  }

  /**
   * Get current conversation history (read-only).
   */
  getHistory(): readonly LLMMessage[] {
    return Object.freeze([...this.conversationHistory]);
  }

  /**
   * Build the provider-specific HTTP request (URL, headers, JSON body).
   *
   * Message shape differs by family: OpenAI/OpenRouter take the system prompt
   * as the first message in the array; Anthropic takes it as a top-level
   * `system` field. Sending `system` at the top level to OpenAI silently
   * dropped the persona entirely (the key-less stub hid this until real calls).
   */
  private buildRequest(
    systemPrompt: string,
    tools: AgentToolDefinition[],
  ): { url: string; headers: Record<string, string>; body: Record<string, unknown> } {
    const endpoint = PROVIDER_REQUESTS[this.provider.provider];
    const apiKey = process.env.LLM_API_KEY?.trim();
    if (!apiKey) {
      throw new Error("LLM_API_KEY not configured");
    }
    const headers: Record<string, string> = {
      "content-type": "application/json",
      ...endpoint.auth(apiKey),
    };
    const messages = this.conversationHistory.map((m) => ({
      role: m.role,
      content: m.content,
    }));

    switch (this.provider.provider) {
      case "openrouter":
      case "openai":
        return {
          url: endpoint.url,
          headers,
          body: {
            model: this.provider.model,
            messages: [{ role: "system", content: systemPrompt }, ...messages],
            tools: tools.map((t) => ({
              type: "function",
              function: {
                name: t.name,
                description: t.description,
                parameters: t.schema,
              },
            })),
            tool_choice: "auto",
            temperature: this.provider.temperature,
            max_tokens: this.provider.maxTokens,
          },
        };

      case "anthropic":
        return {
          url: endpoint.url,
          headers,
          body: {
            model: this.provider.model,
            system: systemPrompt,
            messages,
            tools: tools.map((t) => ({
              name: t.name,
              description: t.description,
              input_schema: t.schema,
            })),
            temperature: this.provider.temperature,
            max_tokens: this.provider.maxTokens,
          },
        };

      default:
        throw new Error(`Unsupported provider: ${this.provider.provider}`);
    }
  }

  /**
   * Call the configured provider over HTTPS. Errors carry the provider name
   * and status only — never the key, the request body or the response body,
   * so an exception cannot smuggle a secret into a log or a user-visible
   * message (the chat route surfaces error text verbatim).
   */
  private async callProvider(request: {
    url: string;
    headers: Record<string, string>;
    body: Record<string, unknown>;
  }): Promise<unknown> {
    const res = await fetch(request.url, {
      method: "POST",
      headers: request.headers,
      body: JSON.stringify(request.body),
      signal: AbortSignal.timeout(LLM_REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) {
      throw new Error(`${this.provider.provider} request failed with HTTP ${res.status}`);
    }
    return (await res.json()) as unknown;
  }

  /**
   * Parse provider-specific response into the unified format.
   * openrouter/openai: choices[0].message.content + tool_calls[].function.
   * anthropic: content[] blocks (text | tool_use) + usage.input_tokens.
   * Unknown shapes parse defensively (empty text, no calls) — the callers
   * treat an empty reply as "nothing said", never as a crash.
   */
  private parseResponse(response: unknown): {
    text: string;
    toolCalls: LLMToolCall[];
    tokens: { input: number; output: number };
  } {
    const json = (response ?? {}) as Record<string, unknown>;
    const usage = (json.usage ?? {}) as Record<string, unknown>;
    const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

    if (Array.isArray(json.content)) {
      // Anthropic Messages API
      const blocks = json.content as Array<Record<string, unknown>>;
      const text = blocks
        .filter((b) => b.type === "text" && typeof b.text === "string")
        .map((b) => b.text as string)
        .join("\n");
      const toolCalls: LLMToolCall[] = blocks
        .filter((b) => b.type === "tool_use" && typeof b.name === "string")
        .map((b) => ({
          toolName: b.name as string,
          arguments:
            b.input && typeof b.input === "object"
              ? (b.input as Record<string, unknown>)
              : {},
        }));
      return {
        text,
        toolCalls,
        tokens: { input: num(usage.input_tokens), output: num(usage.output_tokens) },
      };
    }

    // OpenAI / OpenRouter chat completions
    const choices = Array.isArray(json.choices) ? json.choices : [];
    const message = (choices[0] as Record<string, unknown> | undefined)?.message as
      | Record<string, unknown>
      | undefined;
    const rawCalls = Array.isArray(message?.tool_calls) ? (message!.tool_calls as unknown[]) : [];
    const toolCalls: LLMToolCall[] = rawCalls
      .map((c) => {
        const fn = (c as Record<string, unknown>)?.function as Record<string, unknown> | undefined;
        if (!fn || typeof fn.name !== "string") return null;
        let args: Record<string, unknown> = {};
        if (typeof fn.arguments === "string" && fn.arguments.length > 0) {
          try {
            const parsed = JSON.parse(fn.arguments) as unknown;
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              args = parsed as Record<string, unknown>;
            }
          } catch {
            // Malformed tool arguments must not crash the turn: the model
            // called something unusable; the registry would reject it anyway.
            args = {};
          }
        } else if (fn.arguments && typeof fn.arguments === "object") {
          args = fn.arguments as Record<string, unknown>;
        }
        return { toolName: fn.name, arguments: args };
      })
      .filter((c): c is LLMToolCall => c !== null);

    return {
      text: typeof message?.content === "string" ? message.content : "",
      toolCalls,
      tokens: { input: num(usage.prompt_tokens), output: num(usage.completion_tokens) },
    };
  }
}

/**
 * Agent runtime — orchestrates execution with delegation, budget tracking, and limits.
 */
export class AgentRuntime {
  private budget: RuntimeBudget;

  constructor(private householdId: string, private tier: "free" | "household") {
    this.budget = {
      maxToolCalls: 25,
      maxDelegations: 4,
      maxPlannerCalls: 3,
      maxTokensPerRun: this.getTokenBudgetForTier(tier),
      toolCallsUsed: 0,
      delegationsUsed: 0,
      plannerCallsThisTurn: 0,
      tokensUsed: 0,
    };
  }

  /**
   * Create execution context for an agent.
   */
  createContext(
    runId: string,
    mode: RunMode,
    trigger: RunTrigger,
    userId: string,
    parentRunId?: string,
  ): AgentExecutionContext {
    return {
      runId,
      mode,
      trigger,
      householdId: this.householdId,
      userId,
      timestamp: new Date().toISOString(),
      budget: { ...this.budget },
      memory: {}, // Populated by caller (read from DB)
      household: {}, // Populated by caller
      parentRunId,
      delegationDepth: parentRunId ? 1 : 0,
    };
  }

  /**
   * Record a tool call and check budget.
   */
  recordToolCall(
    context: AgentExecutionContext,
    toolName: string,
    isPlannerCall: boolean = false,
  ): { allowed: boolean; reason?: string } {
    if (context.budget.toolCallsUsed >= context.budget.maxToolCalls) {
      return { allowed: false, reason: "Max tool calls per run exceeded" };
    }

    if (isPlannerCall) {
      if (context.budget.plannerCallsThisTurn >= context.budget.maxPlannerCalls) {
        return { allowed: false, reason: "Max planner calls per turn exceeded" };
      }
      context.budget.plannerCallsThisTurn++;
    }

    context.budget.toolCallsUsed++;
    return { allowed: true };
  }

  /**
   * Record a delegation and check budget.
   */
  recordDelegation(
    context: AgentExecutionContext,
    targetAgent: AgentRole,
  ): { allowed: boolean; reason?: string } {
    if (context.budget.delegationsUsed >= context.budget.maxDelegations) {
      return { allowed: false, reason: "Max delegations per run exceeded" };
    }

    if (context.delegationDepth >= 1) {
      return {
        allowed: false,
        reason: "Max delegation depth is 1 (hub-and-spoke only)",
      };
    }

    context.budget.delegationsUsed++;
    return { allowed: true };
  }

  /**
   * Record token usage.
   */
  recordTokens(context: AgentExecutionContext, tokens: number): void {
    context.budget.tokensUsed += tokens;
  }

  /**
   * Check if budget is exhausted.
   */
  isBudgetExhausted(context: AgentExecutionContext): boolean {
    return (
      context.budget.toolCallsUsed >= context.budget.maxToolCalls ||
      context.budget.tokensUsed >= context.budget.maxTokensPerRun
    );
  }

  /**
   * Get budget status.
   */
  getBudgetStatus(context: AgentExecutionContext): {
    toolCallsRemaining: number;
    delegationsRemaining: number;
    plannerCallsRemaining: number;
    tokensRemaining: number;
  } {
    return {
      toolCallsRemaining: context.budget.maxToolCalls - context.budget.toolCallsUsed,
      delegationsRemaining: context.budget.maxDelegations - context.budget.delegationsUsed,
      plannerCallsRemaining: context.budget.maxPlannerCalls - context.budget.plannerCallsThisTurn,
      tokensRemaining: context.budget.maxTokensPerRun - context.budget.tokensUsed,
    };
  }

  /**
   * Token budget per tier (per run).
   */
  private getTokenBudgetForTier(tier: "free" | "household"): number {
    return tier === "free" ? 15000 : 50000;
  }
}

/**
 * Action log entry (for AG05 approval inbox, action log, undo).
 */
export interface ActionLogEntry {
  id: string;
  runId: string;
  timestamp: string;
  agentRole: AgentRole;
  tool: string;
  permissionLevel: ToolPermissionLevel;
  inputsSummary: string;
  resultSummary: string;
  tokensUsed: number;
  undoable: boolean; // true for A-level
  undoneAt?: string;
}

/**
 * Approval card (for P-level tools).
 */
export interface ApprovalCard {
  id: string;
  createdAt: string;
  expiresAt: string; // 7 days
  householdId: string;
  proposedBy: AgentRole;
  tool: string;
  summary: string; // Plain text summary
  diff?: Record<string, unknown>; // Before/after
  approvedAt?: string;
  declinedAt?: string;
  declineReason?: string;
}
