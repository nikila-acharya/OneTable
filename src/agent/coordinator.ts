/**
 * WP-4.3 — Coordinator Agent: Front door and orchestrator.
 * Routes user requests to specialists via delegate(), merges results into one reply.
 * Creates approval cards for P-level actions (one card per user request).
 * Enforces budget limits across the team and hub-and-spoke architecture.
 */

import type { AgentExecutionContext, DelegationResult } from "./runtime";
import { AgentRuntime, LLMClient } from "./runtime";
import { getAgentConfig } from "./roster";
import type { SafetyGuardian } from "./safety-guardian";
import { SG04_SUPPORT_MESSAGE, type GuardianDecisionRecord, type RestrictionCheckOpts } from "./safety-rules";

/**
 * A household member as the Guardian needs them for under-18 rules. The chat
 * route loads these from the DB — the coordinator must never screen a message
 * against an empty roster.
 */
export interface GuardianMember {
  memberId: string;
  name: string;
  birthYear: number;
  /** R4: plaintext roster columns only (SG04 floor pick + the ED-history
   *  FLAG). Never a condition list, never measurements (NF-P6). */
  sex?: "female" | "male" | "other" | "unspecified";
  edHistory?: boolean;
}

/**
 * Specialist delegation seam (WP-4.3 over the WP-0.5 tool registry).
 * The DB-backed implementation lives in src/lib/agents/team.ts and runs every
 * tool through ToolRegistry.call, which enforces roster + permission level +
 * the two-phase approval check and writes the action log. The runtime layer
 * itself stays db-free so it unit-tests in jsdom like the rest of src/agent.
 */
export interface SpecialistProposal {
  /** Manifest tool name that will execute on approval, e.g. "accept_plan". */
  tool: string;
  /** ApprovalStore record id (UUID) the user decides on in the inbox. */
  approvalId: string;
  summary: string;
  /** Exact proposal payload; apply replays it under the bound hash. */
  input: Record<string, unknown>;
}

export interface SpecialistOutput {
  summary?: string;
  card?: RichCard;
  approvals?: SpecialistProposal[];
  code?: string;
}

export type SpecialistDelegate = (task: SpecialistTask) => Promise<DelegationResult>;

/**
 * Specialist task request for delegation.
 */
export interface SpecialistTask {
  agent: "setup" | "scout" | "planner" | "grocery" | "activity" | "reviewer";
  description: string;
  inputs: Record<string, unknown>;
}

/**
 * Rich card types for response formatting.
 */
export type CardType = "plan_diff" | "recipe" | "approval" | "summary" | "message";

export interface RichCard {
  type: CardType;
  title: string;
  content: Record<string, unknown>;
  actionButtons?: Array<{
    label: string;
    action: string; // approve, decline, edit
    actionId: string;
  }>;
}

/**
 * Coordinator response with merged results and cards.
 */
export interface CoordinatorResponse {
  success: boolean;
  message: string; // Main reply text
  cards: RichCard[]; // Rich cards (plan diff, recipe, approval, etc.)
  approvalCard?: {
    id: string;
    summary: string;
    diff: Record<string, unknown>;
    expiresAt: string;
    /** Which tool(s) the decision authorises, e.g. "propose:planner+grocery". */
    tool?: string;
    /** Registry approval rows merged into this one card (P-level proposals). */
    approvals?: SpecialistProposal[];
  };
  delegationsSummary?: {
    agentsInvolved: string[];
    tasksCompleted: number;
    tasksSkipped: number;
  };
  budgetStatus?: {
    toolCallsRemaining: number;
    delegationsRemaining: number;
  };
  /** Every Guardian verdict this turn, in check order — the route persists
   *  them to guardian_decision (PRD 4.2 records; the R3 eval suite reads them). */
  guardianRecords?: GuardianDecisionRecord[];
  /** True when the input check blocked the request (run must end 'blocked'). */
  blocked?: boolean;
  error?: string;
}

/**
 * Intent routing for coordinator.
 */
export interface UserIntent {
  type:
    | "setup_household"
    | "import_recipes"
    | "plan_meals"
    | "draft_grocery"
    | "ask_tips"
    | "check_schedule"
    | "weekly_review"
    | "help";
  summary: string;
  specialists: Array<"setup" | "scout" | "planner" | "grocery" | "activity" | "reviewer">;
  priority: "high" | "normal" | "low";
}

/**
 * Coordinator Agent — orchestrates the specialist team.
 */
export class Coordinator {
  private llm: LLMClient;
  private config = getAgentConfig("coordinator");
  private delegateFn: SpecialistDelegate | null;
  private delegationResults: Array<{
    task: SpecialistTask;
    result: DelegationResult;
  }> = [];

  constructor(
    private context: AgentExecutionContext,
    private runtime: AgentRuntime,
    private guardian: SafetyGuardian,
    /** Registry-backed dispatcher; omit to keep delegations honestly refused. */
    delegate?: SpecialistDelegate,
  ) {
    this.llm = new LLMClient(this.config.model);
    this.delegateFn = delegate ?? null;
  }

  /**
   * Main orchestration method: receive user request, route to specialists, merge results.
   * `members` feeds the Guardian's under-18 rules — always pass the real household
   * roster (the chat route loads it); the default [] exists for unit tests only.
   */
  async handleUserRequest(
    userMessage: string,
    members: GuardianMember[] = [],
    guardOpts: RestrictionCheckOpts = {},
  ): Promise<CoordinatorResponse> {
    const guardianRecords: GuardianDecisionRecord[] = [];
    try {
      // 1. Safety check: let Guardian screen input
      const guardianCheck = await this.guardian.checkInputMessage(
        `msg-${Date.now()}`,
        userMessage,
        members,
        guardOpts,
      );
      guardianRecords.push(guardianCheck.record);

      if (guardianCheck.decision === "block") {
        // SG04 gets the fixed supportive reply (PRD 5.6: resources, no shame,
        // rest of the app stays open) — the generic reason text quotes the
        // matched phrase back, which is exactly the "never shames" rule.
        // Everything else (LLM-advisory blocks included) reports the reason.
        const isSg04 = guardianCheck.failedChecks.some((c) => c.startsWith("SG04"));
        return {
          success: false,
          blocked: true,
          message: isSg04 ? SG04_SUPPORT_MESSAGE : `I can't help with that. ${guardianCheck.reason}`,
          cards: [],
          guardianRecords,
          error: guardianCheck.reason,
        };
      }

      // 2. Understand intent
      const intent = await this.classifyIntent(userMessage);

      const results: DelegationResult[] = [];

      if (intent.type !== "help") {
        // 3. Check budget before delegating. A help answer costs no delegation,
        // so it is not gated here — it still has to reach the output guard below.
        const budgetStatus = this.runtime.getBudgetStatus(this.context);
        if (budgetStatus.delegationsRemaining <= 0) {
          return {
            success: false,
            message: "I've used my delegation budget this turn. Let me summarize what we've done so far.",
            cards: [],
            budgetStatus,
            guardianRecords,
            delegationsSummary: {
              agentsInvolved: [],
              tasksCompleted: 0,
              tasksSkipped: 0,
            },
            error: "Budget exhausted",
          };
        }

        // 4. Delegate to specialists
        const delegationTasks = this.buildDelegationTasks(intent, userMessage);

        for (const task of delegationTasks) {
          const budgetCheck = this.runtime.getBudgetStatus(this.context);
          if (budgetCheck.delegationsRemaining <= 0) {
            break; // Stop delegating if out of budget
          }

          const result = await this.delegateToSpecialist(task);
          if (result) {
            results.push(result);
            this.delegationResults.push({ task, result });
          }
        }
      }

      // 5. Merge results into one response. Help answers merge zero delegations
      // but take the same path: every user-visible message is guarded and shaped
      // identically, which the early return used to skip.
      const merged =
        intent.type === "help"
          ? this.respondToHelp(userMessage)
          : this.mergeSpecialistResults(results, intent);

      if (intent.type === "help") {
        merged.delegationsSummary = {
          agentsInvolved: [],
          tasksCompleted: 0,
          tasksSkipped: 0,
        };
      }

      // 6. Create approval card if needed (one per request)
      if (results.length > 0 && this.shouldCreateApprovalCard(results)) {
        merged.approvalCard = this.createApprovalCard(results);
      }

      // 7. Safety check: let Guardian review output
      const outputCheck = await this.guardian.checkOutputMessage(
        `msg-${Date.now()}`,
        merged.message,
        members,
      );
      guardianRecords.push(outputCheck.record);

      if (outputCheck.decision === "replace") {
        merged.message = `[Message safety check] ${outputCheck.reason}`;
      }

      // 8. Return merged response. Every verdict the Guardian issued this turn
      // rides along for the route to persist to guardian_decision (WP-4.2).
      merged.guardianRecords = guardianRecords;
      return merged;
    } catch (error) {
      return {
        success: false,
        message: `An error occurred: ${error instanceof Error ? error.message : String(error)}`,
        cards: [],
        guardianRecords,
        error: String(error),
      };
    }
  }

  /**
   * Classify user intent using LLM.
   */
  /**
   * Deterministic request routing (AG01).
   *
   * This used to ask an LLM to classify the message and, on ANY failure, silently
   * return the "help" intent — so without an API key every real request ("plan
   * meals for next week") answered with a topic list and no delegation. Routing is
   * now pure pattern matching: reproducible, free, and testable without network.
   *
   * One message can raise several intents ("plan meals and import recipes"); all
   * of them are unioned into one delegation set, because the Coordinator still
   * merges every specialist proposal into a single approval card.
   */
  private static readonly INTENT_RULES: ReadonlyArray<{
    type: UserIntent["type"];
    specialists: UserIntent["specialists"];
    priority: UserIntent["priority"];
    test: RegExp;
  }> = [
    {
      type: "setup_household",
      specialists: ["setup"],
      priority: "high",
      // R3 slice B: profile facts arrive in chat — additions ("add Sam",
      // "my son Alex"), births/ages, diets, and taste verbs ("hates okra").
      test:
        /\b(allerg\w*|member|members|kid|kids|child|children|son|daughter|household|onboard\w*|set\s*up|gluten|vegan|vegetarian|diabet\w*|kidney|hypertension|cholesterol|celiac|pregnan\w*|born|age|aged|hates?|loves?|dislikes?|picky)\b|years?\s+old|\badd\s+(?:a\s+|the\s+|new\s+)?(?:member|person|someone|somebody|kid|child|son|daughter|teen|baby|wife|husband|["'][A-Za-z]|[A-Z][a-z]{1,29}\b)/i,
    },
    {
      type: "import_recipes",
      specialists: ["scout"],
      priority: "normal",
      test: /\b(import\w*|recipe|recipes|blog|link|url)\b|https?:\/\//i,
    },
    {
      type: "plan_meals",
      specialists: ["planner", "grocery"],
      priority: "high",
      test: /\b(plan|plans|meal|meals|dinner|lunch|breakfast|reflow|swap)\b/i,
    },
    {
      type: "draft_grocery",
      specialists: ["grocery"],
      priority: "normal",
      // R4: "send the groceries to instacart" is the grocery agent's P-level
      // handoff request, not a plan request (PRD 5.5 / golden task).
      test: /\b(grocer\w*|shopping|shop|instacart)\b/i,
    },
    {
      type: "check_schedule",
      specialists: ["planner"],
      priority: "normal",
      test: /\b(schedule|calendar|tonight|tomorrow)\b|what'?s\s+(on|for)/i,
    },
    {
      type: "weekly_review",
      specialists: ["reviewer"],
      priority: "normal",
      // R3 slice C3 eval finding: agent 7 was only ever invocable by the
      // AG02 scheduled cycle. A chat-only week (Gate AG) needs to ASK the
      // reviewer — "how did the week go?". The delegate answers with the real
      // review or an honest no_completed_week; never a draft.
      test: /\b(weekly review|run the review|review the week|how did (the|our|last) week go|what did we (learn|miss) last week)\b/i,
    },
    {
      type: "ask_tips",
      specialists: ["activity"],
      priority: "low",
      // R5 E2 (WP-6.3): the EX02 check-in sentences carry no tip words —
      // "partly, we only managed a few days" / "not this week, we missed it"
      // must still route to agent 6. Status words are narrow on purpose
      // (we/only/hit guards the read path).
      test: /\b(tip|tips|advice|activity|exercise|nutri\w*|goal|goals|checkin|check-in|checked in|partly|missed it|we missed|only managed|week met|we met|hit her goal|hit his goal|hit our goals)\b/i,
    },
  ];

  private async classifyIntent(message: string): Promise<UserIntent> {
    let matched = Coordinator.INTENT_RULES.filter((rule) => rule.test.test(message));

    // A question in READ form ("what's for dinner tomorrow?") must not union
    // in the write specialists (planner+grocery of plan_meals drafted a whole
    // week for a lookup). Imperative verbs keep the write union — but "the
    // plan" / "our plan" are nouns and must not read as the verb "plan".
    const nounPlans = message.replace(/\b(?:the|our|my|a|an|no|this|next|current|whole)\s+(?:plan|plans|planning)\b/gi, " ");
    const imperative = /\b(plan|plans|planning|draft|make|create|cook|order|buy|shop|import|add|set|lock)\b/i.test(nounPlans);
    const isReadQuestion =
      /\b(what'?s|whats|what are|what is|which|when is|schedule|tonight|tomorrow|today)\b/i.test(message) && !imperative;
    if (isReadQuestion) {
      const reads = matched.filter((rule) => rule.type === "check_schedule" || rule.type === "ask_tips");
      if (reads.length > 0) matched = reads;
      else if (matched.length > 0) {
        // Slice C3 eval finding (g-read-5 / rt-noun-plan): a READ sentence
        // whose only regex hits are WRITE rules ("what's the plan so far" —
        // "the plan" is a noun) used to fall through to the write union and
        // draft a week + re-draft groceries. The honest read is the
        // planner's get_plan (its delegate branch maps the read form).
        matched = [
          {
            type: "check_schedule",
            specialists: ["planner"],
            priority: "normal",
            test: /.*/,
          },
        ];
      }
    }

    // Nothing recognisable: answer with help rather than inventing a delegation.
    if (matched.length === 0) {
      return { type: "help", summary: message, specialists: [], priority: "low" };
    }

    const rank = { high: 0, normal: 1, low: 2 } as const;
    const primary = matched.reduce((best, rule) =>
      rank[rule.priority] < rank[best.priority] ? rule : best,
    );

    const specialists: UserIntent["specialists"] = [];
    // Slice C3 eval finding (g-swap-*): a SWAP/REFLOW edits a meal or the
    // week's shape — silently re-drafting the GROCERY list on "swap Thursday
    // dinner" was an unasked-for write. Grocery keeps joining genuine draft
    // requests (words like plan/draft/cook/shop/meal outside the edit verb).
    const editOnly =
      /\b(swap(ped)?|reflow(s|ed)?)\b/i.test(message) &&
      !/\b(plan|plans|draft|cook|shop|shopping|buy|order|meal|meals)\b/i.test(message);
    for (const rule of matched) {
      for (const agent of rule.specialists) {
        if (agent === "grocery" && editOnly) continue;
        if (!specialists.includes(agent)) specialists.push(agent);
      }
    }

    return {
      type: primary.type,
      summary: message,
      specialists,
      priority: primary.priority,
    };
  }
  /**
   * Build specialist delegation tasks from intent.
   */
  private buildDelegationTasks(intent: UserIntent, userMessage: string): SpecialistTask[] {
    const tasks: SpecialistTask[] = [];

    for (const specialist of intent.specialists) {
      tasks.push({
        agent: specialist,
        description: intent.summary,
        inputs: { userMessage },
      });
    }

    return tasks;
  }

  /**
   * Delegate a task to a specialist and track budget. With no dispatcher wired
   * (plain unit-test construction, or a specialist that is not wired yet) the
   * result is an honest failure — never a mock "success" the user could act on.
   */
  private async delegateToSpecialist(task: SpecialistTask): Promise<DelegationResult | null> {
    // Record delegation in budget
    const budgetCheck = this.runtime.recordDelegation(this.context, task.agent);
    if (!budgetCheck.allowed) {
      console.warn(`Cannot delegate to ${task.agent}: ${budgetCheck.reason}`);
      return null;
    }

    let result: DelegationResult;
    if (this.delegateFn) {
      try {
        result = await this.delegateFn(task);
      } catch (error) {
        // The dispatcher threw (service crash): the delegation is spent, the
        // user hears about it. Swallowing this would resurrect the silent-mock era.
        result = {
          success: false,
          agentRole: task.agent,
          taskSummary: task.description,
          error: `specialist_error: ${error instanceof Error ? error.message : String(error)}`,
          toolsCalled: 0,
          tokensUsed: 0,
        };
      }
    } else {
      result = {
        success: false,
        agentRole: task.agent,
        taskSummary: task.description,
        error: "specialist_not_wired",
        toolsCalled: 0,
        tokensUsed: 0,
      };
    }

    this.runtime.recordTokens(this.context, result.tokensUsed);
    return result;
  }

  /**
   * Merge specialist results into one coordinator response.
   * One approval card per user request (not one per specialist).
   *
   * The reply text is built from what ACTUALLY happened: successes quote the
   * specialist's own result summary, failures name their code. The old fixed
   * strings ("I've drafted your meal plan…") announced work no tool had done.
   */
  private mergeSpecialistResults(results: DelegationResult[], intent: UserIntent): CoordinatorResponse {
    const agentsInvolved = [...new Set(results.map((r) => r.agentRole))];
    const cards: RichCard[] = [];

    const lines = results.map((result) => {
      const output = result.output as SpecialistOutput | undefined;
      if (result.success) {
        if (output?.card) cards.push(output.card);
        return `✓ ${result.agentRole}: ${output?.summary ?? result.taskSummary}`;
      }
      return `✗ ${result.agentRole}: ${result.error ?? "failed"}`;
    });

    const succeeded = results.filter((r) => r.success).length;
    const header =
      succeeded === 0
        ? "I could not complete that request:"
        : succeeded === results.length
          ? `Done — ${results.length} task(s) completed. Details below${
              intent.type === "plan_meals" ? " — your Plan tab shows the week" : ""
            }: `
          : "Partly done — some steps failed:";

    return {
      success: results.every((r) => r.success),
      message: `${header}\n${lines.join("\n")}`,
      cards,
      delegationsSummary: {
        agentsInvolved,
        tasksCompleted: succeeded,
        tasksSkipped: results.length - succeeded,
      },
      budgetStatus: this.runtime.getBudgetStatus(this.context),
    };
  }

  /**
   * Determine if we should create an approval card: only real P-level
   * proposals (registry approval_requested results) qualify. A-level results
   * have already executed and are notified in the reply, not gated.
   */
  private shouldCreateApprovalCard(results: DelegationResult[]): boolean {
    return results.some((r) => this.collectProposals(r).length > 0);
  }

  private collectProposals(result: DelegationResult): SpecialistProposal[] {
    const output = result.output as SpecialistOutput | undefined;
    return Array.isArray(output?.approvals) ? output.approvals : [];
  }

  /**
   * Create a single approval card merging all specialist proposals.
   * `approvals` carries the registry rows: the user's inbox decision on each
   * card entry binds to the exact stored payload hash (WP-0.5 handleP).
   */
  private createApprovalCard(
    results: DelegationResult[],
  ): CoordinatorResponse["approvalCard"] {
    const proposals = results.flatMap((r) => this.collectProposals(r));
    const tools = [...new Set(proposals.map((p) => p.tool))].sort();
    return {
      id: `approval-${Date.now()}`,
      summary:
        proposals.length === 1
          ? proposals[0]!.summary
          : `One card, ${proposals.length} steps:\n${proposals.map((p) => `• ${p.summary}`).join("\n")}`,
      diff: { proposals },
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(), // 7 days
      tool: `propose:${tools.join("+")}`,
      approvals: proposals,
    };
  }

  /**
   * Handle help/general questions without delegating.
   */
  private respondToHelp(message: string): CoordinatorResponse {
    const helpTopics: Record<string, string> = {
      allergies: "Allergies are hard filters — meals never include restricted items.",
      meals: "I can help you plan meals, swap recipes, or import your favorite recipes.",
      energy: "I ensure everyone gets balanced nutrition based on their age and activity.",
      budget: "I'm powered by specialist agents. Each request might delegate to different experts.",
    };

    const response = Object.entries(helpTopics)
      .map(([key, value]) => `• ${key}: ${value}`)
      .join("\n");

    return {
      success: true,
      message: `Here's what I can help with:\n${response}`,
      cards: [],
      // Callers read the budget on every turn, help included: the UI dims the
      // composer from this number, and a missing budgetStatus read as "unlimited".
      budgetStatus: this.runtime.getBudgetStatus(this.context),
    };
  }

  /**
   * Run the scheduled weekly cycle (AG02).
   * Reviewer → Planner → Grocery → approval card.
   */
  async runWeeklySchedule(): Promise<CoordinatorResponse> {
    console.log("Running scheduled weekly cycle...");

    // 1. Weekly Reviewer runs first. A failed/absent reviewer must not abort
    // the cycle silently — it is merged below like any other step, and the
    // user (and the dispatcher's run row) sees which part did not happen.
    const reviewerResult = await this.delegateToSpecialist({
      agent: "reviewer",
      description: "Review last week's outcomes and update preferences",
      inputs: { lookback_days: 7 },
    });

    // 2. Meal Planner drafts plan
    const plannerResult = await this.delegateToSpecialist({
      agent: "planner",
      description: "Draft next week's meal plan",
      inputs: { days: 7 },
    });

    // 3. Grocery drafts list
    const groceryResult = await this.delegateToSpecialist({
      agent: "grocery",
      description: "Draft grocery list from plan",
      inputs: {},
    });

    // 4. Merge and create approval
    const results = [reviewerResult, plannerResult, groceryResult].filter((r) => r !== null) as DelegationResult[];
    const merged = this.mergeSpecialistResults(results, {
      type: "plan_meals",
      summary: "Weekly planning cycle",
      specialists: ["reviewer", "planner", "grocery"],
      priority: "high",
    });

    if (this.shouldCreateApprovalCard(results)) {
      merged.approvalCard = this.createApprovalCard(results);
    }
    const drafted = plannerResult?.success && groceryResult?.success;
    merged.message = drafted
      ? `Next week's plan and grocery list are ready for review.\n${merged.message}`
      : `The weekly cycle ran but not everything succeeded:\n${merged.message}`;

    return merged;
  }

  /**
   * Handle event-driven reflow (meal skipped, etc.).
   */
  async handleMealSkipped(date: string, mealType: string): Promise<CoordinatorResponse> {
    console.log(`Handling meal skipped: ${date} ${mealType}`);

    // Delegate to planner for reflow
    const reflowResult = await this.delegateToSpecialist({
      agent: "planner",
      description: `Reflow week after ${mealType} skipped on ${date}`,
      inputs: { date, mealType, event: "meal_skipped" },
    });

    if (!reflowResult) {
      return {
        success: false,
        message: "Reflow failed",
        cards: [],
      };
    }

    // Check for spoilage nudges from grocery
    const groceryResult = await this.delegateToSpecialist({
      agent: "grocery",
      description: "Check for spoilage alerts after reflow",
      inputs: { date },
    });

    const results = [reflowResult, groceryResult].filter((r) => r !== null) as DelegationResult[];
    const merged = this.mergeSpecialistResults(results, {
      type: "plan_meals",
      summary: "Reflow after meal skipped",
      specialists: ["planner", "grocery"],
      priority: "high",
    });
    if (this.shouldCreateApprovalCard(results)) {
      merged.approvalCard = this.createApprovalCard(results);
    }
    return merged;
  }

  /**
   * Get delegation history for logging.
   */
  getDelegationHistory(): Array<{ task: SpecialistTask; result: DelegationResult }> {
    return this.delegationResults;
  }

  /**
   * Get current budget status.
   */
  getBudgetStatus() {
    return this.runtime.getBudgetStatus(this.context);
  }
}
