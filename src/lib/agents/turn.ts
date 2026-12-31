/**
 * runChatTurn — the full chat-turn pipeline, extracted from
 * /api/agents/chat's POST (WP-4.3/4.4) so the team eval suite (WP-4.11)
 * drives the PRODUCTION path, not a copy of it. The route keeps auth
 * (requireUser) and response shaping; everything between "a household sent a
 * message" and "the reply + persisted turn" lives here.
 *
 * Pipeline order is contractual (PRD 7.2-7.5, 7.8; NF-10):
 *   pause guard (AG06) -> record user message -> startRun -> Guardian input
 *   check (may block before any agent sees the text) -> WP-6.1 outcome
 *   statement parse -> Coordinator intent + delegation over the canonical
 *   registry (createTeamDelegate, household autonomy applied) -> Guardian
 *   output check -> record messages / guardian_decision rows -> finishRun
 *   with the honest terminal status.
 */
import type { Db } from "../db";
import { AgentRuntime } from "@/agent/runtime";
import { SafetyGuardian } from "@/agent/safety-guardian";
import { Coordinator } from "@/agent/coordinator";
import type { GuardianDecisionRecord } from "@/agent/safety-rules";
import type { RichCard } from "@/agent/coordinator";
import { trackEventSafe } from "../analytics/track";

// Mirrors CoordinatorResponse's inline shapes (the eval harness asserts on them).
type DelegationSummary = NonNullable<import("@/agent/coordinator").CoordinatorResponse["delegationsSummary"]>;
type BudgetStatus = NonNullable<import("@/agent/coordinator").CoordinatorResponse["budgetStatus"]>;
import { createTeamDelegate } from "./team";
import { autonomyOverridesFrom, loadAgentSettings } from "./settings";
import {
  anyBudgetConfigured,
  BUDGET_REFUSAL_COPY,
  householdBudgetState,
} from "./budget";
import {
  conversationFor,
  finishRun,
  guardianMembersFor,
  listMessages,
  recordGuardianDecision,
  recordMessage,
  startRun,
} from "./persistence";
import { floorsFromSet, loadRuleSet } from "../rules";
import { SG04_REPEAT_WINDOW_MESSAGES } from "@/agent/safety-rules";
import {
  findSlotForOutcome,
  householdToday,
  outcomeReply,
  parseMealOutcomeStatement,
  setSlotOutcome,
} from "../tracking/outcome";

export interface ChatTurnResult {
  runId: string | null;
  message: string;
  cards: RichCard[];
  approvalId: string | null;
  approvalIds: string[];
  blocked: boolean;
  paused?: boolean;
  /** WP-7.2: this month's agent token budget is spent (NF-10 refusal). */
  budgetExceeded?: boolean;
  delegationsSummary: DelegationSummary | null;
  budgetStatus: BudgetStatus | null;
}

export interface ChatTurnContext {
  householdId: string;
  /** Session user; carried into the run context only (never tool input). */
  userId: string;
}

export async function runChatTurn(
  db: Db,
  ctx: ChatTurnContext,
  rawMessage: string,
): Promise<ChatTurnResult> {
  const { householdId, userId } = ctx;
  const message = rawMessage.trim();

  // WP-7.4 (§15): a user turn counts even when paused/over budget — the app
  // still ANSWERED (deterministically), and that engagement is the point of
  // the chat-turn context row. One opt-in read; zero writes when opted out.
  await trackEventSafe(db, householdId, "chat_turn");

  // AG06 (slice C2): the pause switch turns off ALL agent runs, chat
  // included. The reply is deterministic (no run, no LLM, no tool) and
  // lands in the thread so the history shows what happened; every manual
  // surface of the app keeps working — that is the half of the PRD sentence
  // "while the app keeps working by hand".
  const settings = await loadAgentSettings(db, householdId);
  if (settings.agentPaused) {
    const conversationId = await conversationFor(db, householdId);
    await recordMessage(db, { conversationId, householdId, role: "user", content: message });
    const reply =
      "The agents are paused, so I did nothing with that. You can switch them back on in Settings → Agent autonomy. Everything else in the app works as usual.";
    await recordMessage(db, { conversationId, householdId, role: "assistant", content: reply });
    return {
      runId: null,
      message: reply,
      cards: [],
      approvalId: null,
      approvalIds: [],
      blocked: false,
      paused: true,
      delegationsSummary: null,
      budgetStatus: null,
    };
  }

  // WP-7.2 (M7): the monthly per-tier token budget, next to the pause switch
  // for the same NF-10 reason — over budget the app answers WITHOUT the
  // agent and says so, deterministically, before any run or LLM call exists.
  // Env unset (the deployed default) = no cap and no extra query.
  if (anyBudgetConfigured()) {
    const budget = await householdBudgetState(db, householdId);
    if (budget?.exceeded) {
      const conversationId = await conversationFor(db, householdId);
      await recordMessage(db, { conversationId, householdId, role: "user", content: message });
      await recordMessage(db, {
        conversationId,
        householdId,
        role: "assistant",
        content: BUDGET_REFUSAL_COPY,
      });
      return {
        runId: null,
        message: BUDGET_REFUSAL_COPY,
        cards: [],
        approvalId: null,
        approvalIds: [],
        blocked: false,
        budgetExceeded: true,
        delegationsSummary: null,
        budgetStatus: null,
      };
    }
  }

  const conversationId = await conversationFor(db, householdId);
  // SG04 repeated-cut scan reads the PRIOR turns (PRD 5.6 "repeated requests
  // to cut more"); read BEFORE the current message is recorded so the window
  // never self-matches. Floors come from the same SG03 rule data the planner
  // enforces (unreviewed Gate B values still guard here).
  const priorUserMessages = (await listMessages(db, householdId, SG04_REPEAT_WINDOW_MESSAGES + 2))
    .filter((m) => m.role === "user")
    .map((m) => m.content);
  let energyFloors: { female: number; male: number } | null = null;
  try {
    energyFloors = floorsFromSet(loadRuleSet());
  } catch {
    energyFloors = null; // broken/absent rule set: guard falls back to the conservative pre-R4 line
  }
  await recordMessage(db, { conversationId, householdId, role: "user", content: message });

  const runId = await startRun(db, {
    householdId,
    agent: "coordinator",
    mode: "conversational",
    triggerRef: "user_message",
  });

  const runtime = new AgentRuntime(householdId, "household");
  const context = runtime.createContext(runId, "conversational", "user_message", userId);
  const guardian = new SafetyGuardian(context);

  // Persist every verdict the checks below issue — guardian_decision is the
  // record trail WP-4.2 names (the R3 eval suite reads these rows).
  // reasonCode carries only failed-CHECK NAMES, never LLM free text and
  // never message bodies: a blocked message can quote a child's name; the
  // record must not (NF-P6).
  const persistRecords = async (records: GuardianDecisionRecord[]) => {
    for (const rec of records) {
      await recordGuardianDecision(db, {
        runId,
        stage: rec.checkType,
        verdict: rec.decision,
        reasonCode: rec.failedChecks.length > 0 ? rec.failedChecks.join("; ").slice(0, 500) : null,
      });
    }
  };

  // The Guardian's under-18 rules are only as good as the roster they are
  // checked against — load the real members for every turn.
  const members = await guardianMembersFor(db, householdId);

  // WP-6.1 chat check-off (PRD 5.6 "The User can also just tell the agent").
  // A statement of what happened to a planned meal is executed here,
  // deterministically — no LLM in the write path, no silent help fallback,
  // and no delegation budget is spent on it. Everything else continues below.
  const today = await householdToday(db, householdId);
  const statement = parseMealOutcomeStatement(message, today);
  if (statement) {
    const slot = await findSlotForOutcome(db, householdId, statement.date, statement.mealType);
    let reply: string;
    let reflowApprovalId: string | null = null;
    if (!slot) {
      reply = `I could not find a ${statement.mealType} planned on ${statement.date}, so nothing changed.`;
    } else {
      const res = await setSlotOutcome(db, householdId, slot.id, statement.outcome);
      reflowApprovalId = res.reflowApprovalId;
      reply = outcomeReply(statement.mealType, statement.date, res.outcome, reflowApprovalId !== null);
    }
    const outputCheck = await guardian.checkOutputMessage(`msg-${Date.now()}`, reply, members);
    await persistRecords([outputCheck.record]);
    if (outputCheck.decision === "replace") reply = `[Message safety check] ${outputCheck.reason}`;
    await recordMessage(db, { conversationId, householdId, role: "assistant", content: reply });
    await finishRun(db, runId, "completed", context.budget.tokensUsed, context.budget.toolCallsUsed);
    return {
      runId,
      message: reply,
      cards: [],
      approvalId: reflowApprovalId,
      approvalIds: reflowApprovalId ? [reflowApprovalId] : [],
      blocked: false,
      delegationsSummary: null,
      budgetStatus: runtime.getBudgetStatus(context),
    };
  }

  const coordinator = new Coordinator(
    context,
    runtime,
    guardian,
    // AG06 (slice C2): the household's stored demotions are applied to the
    // SAME registry the chat already runs through — a demoted A tool raises
    // an approval card here exactly as it would in the scheduled cycle.
    createTeamDelegate(db, { householdId, runId, autonomy: autonomyOverridesFrom(settings.askFirstTools) }),
  );
  const response = await coordinator.handleUserRequest(message, members, {
    floors: energyFloors,
    recentUserMessages: priorUserMessages,
  });
  await persistRecords(response.guardianRecords ?? []);

  // P-level proposals already exist as approval rows (the registry created
  // them inside the delegation). The reply reports their ids so the chat
  // card can deep-link the Inbox; nothing is inserted a second time here.
  const approvalIds = response.approvalCard?.approvals?.map((a) => a.approvalId) ?? [];
  const approvalId = approvalIds[0] ?? null;

  await recordMessage(db, {
    conversationId,
    householdId,
    role: "assistant",
    content: response.message,
  });
  // Turn outcome → run status: a Guardian block is its own state; a turn
  // where AT LEAST ONE delegation did real work completed (the reply lists
  // whatever honestly failed); only an all-failed/no-work turn is 'failed'.
  const tasksCompleted = response.delegationsSummary?.tasksCompleted ?? 0;
  await finishRun(
    db,
    runId,
    response.blocked ? "blocked" : response.success || tasksCompleted > 0 ? "completed" : "failed",
    context.budget.tokensUsed,
    context.budget.toolCallsUsed,
  );

  return {
    runId,
    message: response.message,
    cards: response.cards,
    approvalId,
    approvalIds,
    blocked: response.blocked === true,
    delegationsSummary: response.delegationsSummary ?? null,
    budgetStatus: response.budgetStatus ?? null,
  };
}
