/**
 * /api/agents/chat — the household's agent conversation (WP-4.3/4.4).
 *
 * POST: send one message to the Coordinator. The household comes from the
 * session (requireUser), never the body, so a client cannot address another
 * household's agents. The run, both chat messages, every Guardian verdict
 * (guardian_decision), and every tool call (agent_action, via the tool
 * registry) are persisted to the agent tables that already exist in
 * db/schema.ts. Delegation runs over the canonical WP-0.5 registry
 * (src/lib/agents/team.ts): permission levels are manifest-fixed, P-level
 * proposals write real approval rows the Inbox decides on, and denied
 * attempts are logged like everything else.
 *
 * GET: the last 50 messages of the household's thread (the chat page's
 * history on load — the thread lives in agent_message, so reload and other
 * devices see the same conversation).
 *
 * Streaming: replies arrive whole. AG01 names "streamed replies" and the
 * runtime is now real, but SSE over serverless is not built in this pass —
 * the user-visible effect is a typing indicator then the full answer. Noted
 * as a known gap for Gate AG rather than quietly claimed.
 */
import { NextResponse } from "next/server";
import { AuthenticationError, requireUser } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { AgentRuntime } from "@/agent/runtime";
import { SafetyGuardian } from "@/agent/safety-guardian";
import { Coordinator } from "@/agent/coordinator";
import type { GuardianDecisionRecord } from "@/agent/safety-rules";
import { createTeamDelegate } from "@/lib/agents/team";
import { autonomyOverridesFrom, loadAgentSettings } from "@/lib/agents/settings";
import {
  conversationFor,
  finishRun,
  guardianMembersFor,
  listMessages,
  recordGuardianDecision,
  recordMessage,
  startRun,
} from "@/lib/agents/persistence";
import {
  findSlotForOutcome,
  householdToday,
  outcomeReply,
  parseMealOutcomeStatement,
  setSlotOutcome,
} from "@/lib/tracking/outcome";
import { serverError } from "../../../../lib/api/errors";

export async function GET() {
  try {
    const { householdId } = await requireUser();
    const messages = await listMessages(getDb(), householdId, 50);
    return NextResponse.json({ messages });
  } catch (e) {
    if (e instanceof AuthenticationError) {
      return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
    }
    return serverError("api/agents/chat GET", e);
  }
}

export async function POST(req: Request) {
  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "invalid_json" }, { status: 400 });
  }

  const message = typeof body.message === "string" ? body.message.trim() : "";
  if (!message) return NextResponse.json({ error: "message_required" }, { status: 400 });

  try {
    const { userId, householdId } = await requireUser();
    const db = getDb();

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
      return NextResponse.json({
        runId: null,
        message: reply,
        cards: [],
        approvalId: null,
        paused: true,
        delegationsSummary: null,
        budgetStatus: null,
      });
    }

    const conversationId = await conversationFor(db, householdId);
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
      return NextResponse.json({
        runId,
        message: reply,
        cards: [],
        approvalId: reflowApprovalId,
        delegationsSummary: null,
        budgetStatus: runtime.getBudgetStatus(context),
      });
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
    const response = await coordinator.handleUserRequest(message, members);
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

    return NextResponse.json({
      runId,
      message: response.message,
      cards: response.cards,
      approvalId,
      approvalIds,
      blocked: response.blocked === true,
      delegationsSummary: response.delegationsSummary ?? null,
      budgetStatus: response.budgetStatus ?? null,
    });
  } catch (e) {
    if (e instanceof AuthenticationError) {
      return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
    }
    return serverError("api/agents/chat", e);
  }
}
