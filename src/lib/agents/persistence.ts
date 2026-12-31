/**
 * Agent-layer persistence (WP-5.5 plumbing).
 *
 * Maps the M4 agent objects onto the tables that already exist in db/schema.ts
 * (agent_conversation, agent_message, agent_run, agent_action, approval).
 * Nothing here invents a new table: the schema aggregate is the source of truth,
 * and every query is scoped by householdId so one household can never read
 * another's rows (tenant isolation comes from the session, not the request body).
 */
import { and, desc, eq, gte, inArray } from "drizzle-orm";
import { createHash } from "node:crypto";
import {
  activityCheckin,
  agentAction,
  agentConversation,
  agentMessage,
  agentRun,
  approval,
  guardianDecision,
  member,
  memberHealth,
  nudge as nudgeTable,
} from "../../../db/schema";
import { decryptHealth } from "../../../db/crypto";
import type { Db } from "../db";
import { trackEventSafe } from "../analytics/track";
import type { ActionLogEntry, AgentRole, ApprovalCard, RunMode } from "@/agent/runtime";
import { revertUpdateScoringWeights, revertWriteMemory } from "./reviewer-tools";

/** agent_run_mode is chat|scheduled|event; the runtime calls the user path "conversational". */
export function toRunMode(mode: RunMode): "chat" | "scheduled" | "event" {
  return mode === "conversational" ? "chat" : mode;
}

/** WP-0.5: sha256 over canonically key-sorted JSON, so equal proposals hash equal. */
export function canonicalProposalHash(proposal: Record<string, unknown>): string {
  const canonical = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(canonical) : v && typeof v === "object"
      ? Object.fromEntries(
          Object.entries(v as Record<string, unknown>)
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
            .map(([k, val]) => [k, canonical(val)]),
        )
      : v;
  return createHash("sha256").update(JSON.stringify(canonical(proposal))).digest("hex");
}

/** The household's chat thread, created on first use. */
export async function conversationFor(db: Db, householdId: string): Promise<string> {
  const [existing] = await db
    .select({ id: agentConversation.id })
    .from(agentConversation)
    .where(eq(agentConversation.householdId, householdId))
    .orderBy(desc(agentConversation.createdAt))
    .limit(1);
  if (existing) return existing.id;

  const [created] = await db
    .insert(agentConversation)
    .values({ householdId })
    .returning({ id: agentConversation.id });
  return created!.id;
}

export async function recordMessage(
  db: Db,
  args: { conversationId: string; householdId: string; role: "user" | "assistant"; content: string },
): Promise<void> {
  await db.insert(agentMessage).values({
    conversationId: args.conversationId,
    householdId: args.householdId,
    role: args.role,
    content: args.content,
  });
}

export async function startRun(
  db: Db,
  args: { householdId: string; agent: AgentRole; mode: RunMode; triggerRef?: string },
): Promise<string> {
  const [row] = await db
    .insert(agentRun)
    .values({
      householdId: args.householdId,
      agent: args.agent,
      mode: toRunMode(args.mode),
      triggerRef: args.triggerRef ?? null,
      status: "running",
    })
    .returning({ id: agentRun.id });
  return row!.id;
}

export async function finishRun(
  db: Db,
  runId: string,
  status: "completed" | "failed" | "blocked",
  tokens = 0,
  toolCalls = 0,
): Promise<void> {
  await db
    .update(agentRun)
    .set({ status, tokens, toolCalls, endedAt: new Date() })
    .where(eq(agentRun.id, runId));
}

/** Persist the proposal the user must decide on. Returns the row id (a UUID), not the card's local id. */
export async function saveApproval(
  db: Db,
  args: { householdId: string; runId: string | null; card: ApprovalCard },
): Promise<string> {
  const proposal = {
    summary: args.card.summary,
    tool: args.card.tool,
    proposedBy: args.card.proposedBy,
    diff: args.card.diff ?? {},
    expiresAt: args.card.expiresAt,
  };
  const [row] = await db
    .insert(approval)
    .values({
      householdId: args.householdId,
      runId: args.runId,
      tool: args.card.tool,
      proposalJson: proposal,
      proposalHash: canonicalProposalHash(proposal),
      status: "pending",
    })
    .returning({ id: approval.id });
  return row!.id;
}

export interface ApprovalView {
  id: string;
  tool: string;
  status: "pending" | "approved" | "declined" | "expired";
  summary: string;
  proposal: Record<string, unknown>;
  createdAt: string;
  decidedAt: string | null;
}

function toApprovalView(row: typeof approval.$inferSelect): ApprovalView {
  return {
    id: row.id,
    tool: row.tool,
    status: row.status,
    summary:
      typeof row.proposalJson.summary === "string" ? row.proposalJson.summary : row.tool,
    proposal: row.proposalJson,
    createdAt: row.createdAt.toISOString(),
    decidedAt: row.decidedAt ? row.decidedAt.toISOString() : null,
  };
}

/** Household-scoped by construction: householdId is part of the WHERE, never trusted from a client filter. */
export async function listApprovals(
  db: Db,
  householdId: string,
  status?: ApprovalView["status"],
): Promise<ApprovalView[]> {
  const rows = await db
    .select()
    .from(approval)
    .where(
      status
        ? and(eq(approval.householdId, householdId), eq(approval.status, status))
        : eq(approval.householdId, householdId),
    )
    .orderBy(desc(approval.createdAt));
  return rows.map(toApprovalView);
}

export type ApprovalOutcome = "approved" | "declined" | "not_found" | "already_decided";

export async function decideApproval(
  db: Db,
  householdId: string,
  approvalId: string,
  decision: "approve" | "decline",
): Promise<ApprovalOutcome> {
  const [row] = await db
    .select({ id: approval.id, status: approval.status, tool: approval.tool })
    .from(approval)
    .where(and(eq(approval.id, approvalId), eq(approval.householdId, householdId)));
  if (!row) return "not_found";
  if (row.status !== "pending") return "already_decided";

  await db
    .update(approval)
    .set({ status: decision === "approve" ? "approved" : "declined", decidedAt: new Date() })
    .where(eq(approval.id, approvalId));
  // WP-7.4 (§15 "accepted with ≤3 edits"): the registry tool id is a
  // manifest name, never proposal content; `edits` is deliberately absent
  // until card editing exists — no fake zeros (§15 wants a baseline, not a
  // flattering 0). See src/lib/analytics/events.ts.
  await trackEventSafe(db, householdId, "approval_decided", { tool: row.tool, decision });
  return decision === "approve" ? "approved" : "declined";
}

export interface ActionView {
  id: string;
  runId: string;
  agent: string;
  tool: string;
  level: "R" | "A" | "P" | "X";
  inputsSummary: Record<string, unknown>;
  resultSummary: Record<string, unknown> | null;
  reversible: boolean;
  undoneAt: string | null;
  createdAt: string;
}

function toActionView(row: typeof agentAction.$inferSelect): ActionView {
  return {
    id: row.id,
    runId: row.runId,
    agent: row.agent,
    tool: row.tool,
    level: row.level,
    inputsSummary: row.inputsSummary,
    resultSummary: row.resultSummary,
    // Only A-level writes carry an undo payload, and only until they are undone.
    reversible: row.level === "A" && row.undoPayload !== null && row.undoneAt === null,
    undoneAt: row.undoneAt ? row.undoneAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
  };
}

export async function recordAction(db: Db, runId: string, entry: ActionLogEntry): Promise<void> {
  await db.insert(agentAction).values({
    runId,
    agent: entry.agentRole,
    tool: entry.tool,
    level: entry.permissionLevel,
    inputsSummary: { summary: entry.inputsSummary, tokensUsed: entry.tokensUsed },
    resultSummary: { summary: entry.resultSummary },
    undoPayload: entry.undoable ? { previousStateRef: entry.id } : null,
  });
}

export async function listActions(
  db: Db,
  householdId: string,
  opts: { level?: "R" | "A" | "P" | "X"; reversibleOnly?: boolean; since?: Date } = {},
): Promise<ActionView[]> {
  // Actions hang off a run, so household scoping is via the join to agent_run.
  const conditions = [eq(agentRun.householdId, householdId)];
  if (opts.level) conditions.push(eq(agentAction.level, opts.level));
  if (opts.since) conditions.push(gte(agentAction.createdAt, opts.since));

  const rows = await db
    .select({ a: agentAction, runId: agentRun.id })
    .from(agentAction)
    .innerJoin(agentRun, eq(agentAction.runId, agentRun.id))
    .where(and(...conditions))
    .orderBy(desc(agentAction.createdAt));

  const views = rows.map((r) => toActionView(r.a));
  return opts.reversibleOnly ? views.filter((v) => v.reversible) : views;
}

export type UndoOutcome = "undone" | "not_found" | "not_reversible" | "window_closed" | "revert_failed";

/** AG05 / PRD: an applied action may be reverted within 7 days. */
const UNDO_WINDOW_DAYS = 7;

/**
 * Per-tool state reverters (PRD 7.8 AC: "undoing an A-level action restores the
 * exact previous state"). Tools that carry an undo payload but have no reverter
 * here can only be marked undone — the inbox shows them as such — so adding a
 * tool without adding its reverter is visible, never silently wrong.
 */
async function revertToolState(
  db: Db,
  action: { tool: string; runId: string; undoPayload: unknown },
  householdId: string,
): Promise<boolean> {
  if (action.tool === "write_memory") {
    return revertWriteMemory(db, householdId, action.undoPayload);
  }
  if (action.tool === "update_scoring_weights") {
    return revertUpdateScoringWeights(db, householdId, action.runId, action.undoPayload);
  }
  if (action.tool === "schedule_nudge") {
    // WP-6.2: undo means "the household must never receive it". A PENDING
    // row is deleted outright; a SENT one already reached the chat, and
    // faking its removal would corrupt the thread vs the action log —
    // refuse, and the inbox surfaces the honest outcome.
    const payload = action.undoPayload as { nudgeId?: unknown } | null;
    const id = typeof payload?.nudgeId === "string" ? payload.nudgeId : "";
    if (!id) return false;
    const deleted = await db
      .delete(nudgeTable)
      .where(and(eq(nudgeTable.id, id), eq(nudgeTable.householdId, householdId), eq(nudgeTable.status, "pending")))
      .returning({ id: nudgeTable.id });
    return deleted.length > 0;
  }
  if (action.tool === "record_checkin") {
    // WP-6.3 / EX02: undo restores the EXACT previous this-week state per
    // member — a row that did not exist is deleted, an overwritten answer
    // goes back to its old status. Payload is the tool's own capture, but
    // every delete/update stays tenant-bound through the member join.
    type Entry = { memberId?: unknown; weekStart?: unknown; prevStatus?: unknown; prevNote?: unknown };
    const payload = action.undoPayload as { entries?: Entry[] } | null;
    const entries = Array.isArray(payload?.entries) ? payload!.entries : [];
    if (!entries.length) return false;
    const ownMembers = db
      .select({ id: member.id })
      .from(member)
      .where(eq(member.householdId, householdId));
    for (const e of entries) {
      const memberId = typeof e.memberId === "string" ? e.memberId : "";
      const weekStart = typeof e.weekStart === "string" ? e.weekStart : "";
      if (!memberId || !/^\d{4}-\d{2}-\d{2}$/.test(weekStart)) return false;
      const scope = and(
        eq(activityCheckin.memberId, memberId),
        eq(activityCheckin.weekStart, weekStart),
        inArray(activityCheckin.memberId, ownMembers),
      );
      if (e.prevStatus === null) {
        await db.delete(activityCheckin).where(scope);
      } else if (typeof e.prevStatus === "string") {
        await db
          .update(activityCheckin)
          .set({ status: e.prevStatus as "met", note: typeof e.prevNote === "string" ? e.prevNote : null })
          .where(scope);
      } else {
        return false;
      }
    }
    return true;
  }
  return true;
}

export async function undoAction(db: Db, householdId: string, actionId: string): Promise<UndoOutcome> {
  const [found] = await db
    .select({ a: agentAction, runId: agentRun.id })
    .from(agentAction)
    .innerJoin(agentRun, eq(agentAction.runId, agentRun.id))
    .where(and(eq(agentAction.id, actionId), eq(agentRun.householdId, householdId)));
  if (!found) return "not_found";
  if (found.a.level !== "A" || found.a.undoPayload === null) return "not_reversible";

  const ageDays = (Date.now() - found.a.createdAt.getTime()) / 86_400_000;
  if (ageDays > UNDO_WINDOW_DAYS) return "window_closed";

  // The data first, then the marker: a reverter that throws or refuses must
  // never leave an action logged as undone while its effect still stands.
  const reverted = await revertToolState(db, {
    tool: found.a.tool,
    runId: found.runId,
    undoPayload: found.a.undoPayload,
  }, householdId);
  if (!reverted) return "revert_failed";

  await db
    .update(agentAction)
    .set({ undoneAt: new Date() })
    .where(eq(agentAction.id, actionId));
  // WP-7.4 (§15 undo rate): only a SUCCESSFUL undo ticks — the failed/revert
  // paths returned above, and a refused revert is not user regret.
  await trackEventSafe(db, householdId, "agent_action_undone", { tool: found.a.tool });
  return "undone";
}

export interface InsightMember {
  memberId: string;
  name: string;
  birthYm: string;
  checkins: Array<{ weekStart: string; status: string; note: string | null }>;
}

/** Aggregate for the dashboard. Health values are never read here (NF-P6). */
export async function householdInsights(db: Db, householdId: string): Promise<InsightMember[]> {
  const members = await db
    .select({ id: member.id, name: member.name, birthYm: member.birthYm })
    .from(member)
    .where(eq(member.householdId, householdId));

  const checkins = await db
    .select({
      memberId: activityCheckin.memberId,
      weekStart: activityCheckin.weekStart,
      status: activityCheckin.status,
      note: activityCheckin.note,
    })
    .from(activityCheckin)
    .innerJoin(member, eq(activityCheckin.memberId, member.id))
    .where(eq(member.householdId, householdId));

  return members.map((m) => ({
    memberId: m.id,
    name: m.name,
    birthYm: m.birthYm,
    checkins: checkins
      .filter((c) => c.memberId === m.id)
      .map((c) => ({ weekStart: String(c.weekStart), status: c.status, note: c.note })),
  }));
}

// ---------- WP-4.3/4.4 chat + inbox additions --------------------------------

export interface MessageView {
  id: string;
  role: "user" | "assistant";
  content: string;
  createdAt: string;
}

/** Last `limit` messages of the household's thread, oldest first. The chat
 *  page needs history on load (the thread lives in agent_message, so a reload
 *  or a second device shows the same conversation). */
export async function listMessages(
  db: Db,
  householdId: string,
  limit = 50,
): Promise<MessageView[]> {
  const [conversation] = await db
    .select({ id: agentConversation.id })
    .from(agentConversation)
    .where(eq(agentConversation.householdId, householdId))
    .orderBy(desc(agentConversation.createdAt))
    .limit(1);
  if (!conversation) return [];

  const rows = await db
    .select({
      id: agentMessage.id,
      role: agentMessage.role,
      content: agentMessage.content,
      createdAt: agentMessage.createdAt,
    })
    .from(agentMessage)
    .where(eq(agentMessage.conversationId, conversation.id))
    .orderBy(desc(agentMessage.createdAt), desc(agentMessage.id))
    .limit(Math.max(1, Math.min(limit, 200)));

  return rows
    .reverse()
    .map((r) => ({
      id: r.id,
      // The enum has user|assistant|tool|system; the chat thread renders every
      // non-user role as an assistant turn (tool/system rows never come from this app).
      role: r.role === "user" ? ("user" as const) : ("assistant" as const),
      content: r.content,
      createdAt: r.createdAt.toISOString(),
    }));
}

/** The household roster in the shape the Guardian's under-18 rules read.
 *  birthYm is "YYYY-MM"; only the year is needed here and it never leaves
 *  the server-side check (SG04 uses it to find children, nothing else).
 *  R4 adds two flag columns for the remaining SG04 bullets: `sex` picks the
 *  SG03 floor a numeric target is judged against (plaintext member column,
 *  not a health fact), and `edHistory` is derived here from the ENCRYPTED
 *  conditions blob and returned as a boolean ONLY — the condition list,
 *  measurements and allergies never leave this function (NF-P6: the guard
 *  may know a member has a flag; the payload/log/LLM layers may not know
 *  what it is). */
export async function guardianMembersFor(
  db: Db,
  householdId: string,
): Promise<Array<{ memberId: string; name: string; birthYear: number; sex: "female" | "male" | "other" | "unspecified"; edHistory: boolean }>> {
  const rows = await db
    .select({
      id: member.id,
      name: member.name,
      birthYm: member.birthYm,
      sex: member.sex,
      dataEnc: memberHealth.dataEnc,
    })
    .from(member)
    .leftJoin(memberHealth, eq(memberHealth.memberId, member.id))
    .where(eq(member.householdId, householdId));
  return rows.map((r) => ({
    memberId: r.id,
    name: r.name,
    birthYear: Number(r.birthYm.slice(0, 4)) || new Date().getUTCFullYear(),
    sex: r.sex,
    edHistory: r.dataEnc
      ? decryptHealth(r.dataEnc).conditions.includes("eating-disorder history")
      : false,
  }));
}

/**
 * Persist one Guardian verdict (WP-4.2 "guardian_decision records"). The run
 * owns the row, so PV03 erasure and household scoping come free. `reasonCode`
 * carries the failed-check text; never the message body (NF-P6 discipline:
 * a blocked message can quote a child's name, the code must not).
 */
export async function recordGuardianDecision(
  db: Db,
  args: {
    runId: string;
    stage: "input" | "output" | "proposal" | "tip";
    verdict: "pass" | "block" | "replace";
    reasonCode?: string | null;
    fixedMessageId?: string | null;
  },
): Promise<void> {
  await db.insert(guardianDecision).values({
    runId: args.runId,
    stage: args.stage,
    verdict: args.verdict,
    reasonCode:
      args.reasonCode != null ? args.reasonCode.slice(0, 500) : null,
    fixedMessageId: args.fixedMessageId ?? null,
  });
}
