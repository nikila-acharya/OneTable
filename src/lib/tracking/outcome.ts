/**
 * WP-6.1 — meal check-off (MP02) and the reflow draft it triggers.
 *
 * PRD 5.6 "Meal check-off": each meal or snack can be marked cooked/eaten,
 * skipped, eaten out or moved; dinner is ONE TAP on the week view; breakfast,
 * lunch and snacks check off in bulk for the day; the User can also just tell
 * the agent ("we got takeout tonight"). No guilt or lecture copy — every
 * string this module returns is pinned by a neutrality test.
 *
 * PRD 9 "Meal marked skipped": the reflow is a DRAFT (an approval item), not
 * a write. Nothing touches plan_slot until the User approves, and applying is
 * itself an A-level action with a real undo payload (AG05).
 *
 * Safety boundary (ADR-120): reflow draws come only from the household's
 * planable pool — the same forSlot/band/no-repeat rules the planner uses.
 * Locked slots are never re-drawn by a reflow, even if they were in the draft.
 */
import { and, desc, eq, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { trackEventSafe } from "../analytics/track";
import { agentAction, agentRun, approval, household, plan as planTable, planRuleCheck, planSlot, recipe } from "../../../db/schema";
import type { Db } from "../db";
import { canonicalProposalHash } from "../agents/persistence";
import {
  drawSeed,
  forSlot,
  logAction,
  PlanActionError,
  requireSlot,
  type SlotOutcomeValue,
} from "../planning/actions";
import { bandsFromSet, loadRuleSet, timeCapsFromSet } from "../rules";
import { loadPlanningContext } from "../planning/firstPlan";
import { SeededRandom } from "../planner";

export const SLOT_OUTCOMES = ["cooked", "skipped", "moved", "eaten_out"] as const satisfies readonly SlotOutcomeValue[];

export type OutcomeErrorCode = "not_found" | "unknown_outcome" | "not_approved" | "already_applied" | "empty_day";

export class OutcomeError extends PlanActionError {
  constructor(code: OutcomeErrorCode, message: string) {
    super(code, message);
    this.name = "OutcomeError";
  }
}

/**
 * Neutral chat reply for a recorded outcome (PRD 5.6 "No guilt or lecture
 * copy"); the exact strings are pinned by test.
 */
export function outcomeReply(mealType: string, date: string, outcome: SlotOutcomeValue, reflow: boolean): string {
  const done =
    outcome === "cooked" ? `Marked ${mealType} on ${date} as cooked.` :
    outcome === "eaten_out" ? `Marked ${mealType} on ${date} as eaten out.` :
    outcome === "skipped" ? `Marked ${mealType} on ${date} as skipped.` :
    `Marked ${mealType} on ${date} as moved.`;
  return reflow ? `${done} I drafted new meals for the rest of the day — you'll find them in the approval inbox.` : done;
}

/** User-visible summaries. Neutral by contract: no "missed", no "failed", no advice. */
function outcomeSummary(mealType: string, date: string, outcome: SlotOutcomeValue): string {
  if (outcome === "cooked") return `${mealType} on ${date} marked done`;
  if (outcome === "eaten_out") return `${mealType} on ${date}: eaten out`;
  if (outcome === "skipped") return `${mealType} on ${date} marked skipped`;
  return `${mealType} on ${date} marked moved`;
}

type SlotRow = typeof planSlot.$inferSelect;

/**
 * One tap: record what happened to one slot. Idempotent press (same mark)
 * changes nothing and logs nothing. A "skipped" mark also drafts a reflow of
 * the REST of that day (draft approval only — the week itself is untouched).
 */
export async function setSlotOutcome(
  db: Db,
  householdId: string,
  slotId: string,
  outcome: string,
): Promise<{ actionId: string; outcome: SlotOutcomeValue; reflowApprovalId: string | null }> {
  if (!(SLOT_OUTCOMES as readonly string[]).includes(outcome)) {
    throw new OutcomeError("unknown_outcome", `unknown outcome "${outcome}" — expected ${SLOT_OUTCOMES.join(", ")}`);
  }
  const mark = outcome as SlotOutcomeValue;
  const { slot, weekPlan, siblings } = await requireSlot(db, householdId, slotId);
  if (slot.outcome === mark) return { actionId: "", outcome: mark, reflowApprovalId: null }; // idempotent press

  // Draft the reflow BEFORE the write: pool load can fail (501 pool_blocked)
  // and then the check-off must still land — skipping a meal never depends
  // on the planner being available. So the draft is best-effort and separate.
  let reflow: Awaited<ReturnType<typeof buildDayReflow>> | null = null;
  if (mark === "skipped") {
    try {
      reflow = await buildDayReflow(db, householdId, weekPlan, siblings, slot.date, slotId);
    } catch {
      reflow = null;
    }
  }

  const actionId = await db.transaction(async (tx) => {
    await tx.update(planSlot).set({ outcome: mark }).where(eq(planSlot.id, slotId));
    const id = await logAction(tx, {
      householdId,
      tool: "record_meal_outcome",
      inputs: { slotId, date: slot.date, mealType: slot.mealType, outcome: mark },
      result: { summary: outcomeSummary(slot.mealType, slot.date, mark) },
      undo: { kind: "slot_outcome", slotId, previousOutcome: slot.outcome },
    });
    if (reflow) {
      const [row] = await tx
        .insert(approval)
        .values({
          householdId,
          tool: "reflow_week",
          proposalJson: reflow.proposal,
          proposalHash: canonicalProposalHash(reflow.proposal),
          status: "pending",
        })
        .returning({ id: approval.id });
      reflow.approvalId = row!.id;
    }
    return id;
  });
  // WP-7.4 (§15 "Planned dinners cooked"): one event per recorded mark,
  // AFTER the commit — an idempotent press above returned before this line.
  await trackEventSafe(db, householdId, "slot_outcome", { meal_type: slot.mealType, outcome: mark });
  return { actionId, outcome: mark, reflowApprovalId: reflow ? reflow.approvalId : null };
}

/**
 * Bulk day check-off (MP02): marks the day's breakfast/lunch/snack slots done
 * in one action. Dinner is deliberately excluded — it has its own one-tap —
 * and slots that already carry a mark are left alone. Empty day (or all
 * already marked) changes and logs nothing.
 */
export async function checkoffDay(
  db: Db,
  householdId: string,
  planId: string,
  date: string,
): Promise<{ actionId: string; changed: number }> {
  const [weekPlan] = await db
    .select()
    .from(planTable)
    .where(and(eq(planTable.id, planId), eq(planTable.householdId, householdId)));
  if (!weekPlan) throw new OutcomeError("not_found", "no such plan for this household");
  const slots = await db.select().from(planSlot).where(eq(planSlot.planId, planId));
  const targets = slots.filter((s) => s.date === date && s.mealType !== "dinner" && s.outcome === null);
  if (!targets.length) return { actionId: "", changed: 0 };

  const actionId = await db.transaction(async (tx) => {
    for (const s of targets) await tx.update(planSlot).set({ outcome: "cooked" }).where(eq(planSlot.id, s.id));
    return logAction(tx, {
      householdId,
      tool: "checkoff_day",
      inputs: { planId, date, slotIds: targets.map((s) => s.id) },
      result: { summary: `Checked off ${targets.length} meal(s) on ${date}` },
      undo: { kind: "slot_outcomes", previous: targets.map((s) => ({ slotId: s.id, previousOutcome: s.outcome })) },
    });
  });
  // Bulk marks are one action but real marks: one event per slot keeps the
  // §15 dinner/meal counters exact (the undo restores all slots together).
  for (const s of targets) await trackEventSafe(db, householdId, "slot_outcome", { meal_type: s.mealType, outcome: "cooked" });
  return { actionId, changed: targets.length };
}

interface ReflowDraft {
  proposal: Record<string, unknown>;
  approvalId: string | null;
}

/**
 * Propose new meals for the REMAINDER of a day after a skip: same-date slots
 * that are unlocked, still unmarked and not the skipped meal itself. Draws
 * come from the planable pool with ADR-124 no-repeat honoured against the
 * meals that stay. Deterministic: seed = plan seed + date. Returns null when
 * there is nothing to re-draw. NO WRITE happens here — the caller stores the
 * returned proposal as an approval.
 */
async function buildDayReflow(
  db: Db,
  householdId: string,
  weekPlan: typeof planTable.$inferSelect,
  slots: SlotRow[],
  date: string,
  skipSlotId?: string,
): Promise<ReflowDraft | null> {
  const targets = slots.filter((s) => s.date === date && s.id !== skipSlotId && !s.locked && s.outcome === null && s.sharedRecipeId);
  if (!targets.length) return null;
  const ctx = await loadPlanningContext(db, householdId, new Date(weekPlan.weekStart));
  const ruleSet0 = loadRuleSet();
  const bands = bandsFromSet(ruleSet0);
  // R2: reflow replacements are new meals for the same slots — same caps.
  const caps = timeCapsFromSet(ruleSet0);
  const targetIds = new Set(targets.map((s) => s.id));

  // Meals that stay put that day constrain the no-repeat rule.
  const kept = new Set(
    slots.filter((s) => s.date === date && !targetIds.has(s.id) && s.sharedRecipeId).map((s) => s.sharedRecipeId as string),
  );
  const proposals: Array<{ slotId: string; date: string; mealType: string; fromRecipeId: string; toRecipeId: string; toTitle: string }> = [];
  for (const s of targets) {
    const pool = forSlot(ctx.pool.recipes, s.mealType as "breakfast" | "lunch" | "dinner" | "snack", bands, caps);
    const candidates = pool.filter((r) => r.id !== s.sharedRecipeId && !kept.has(r.id));
    const pickPool = candidates.length ? candidates : pool.filter((r) => r.id !== s.sharedRecipeId);
    if (!pickPool.length) continue;
    const pick = new SeededRandom(drawSeed(weekPlan.seed, "reflow", date, s.id)).choice(pickPool);
    kept.add(pick.id);
    proposals.push({ slotId: s.id, date, mealType: s.mealType, fromRecipeId: s.sharedRecipeId as string, toRecipeId: pick.id, toTitle: pick.name });
  }
  if (!proposals.length) return null;

  const proposal = {
    kind: "reflow_day",
    planId: weekPlan.id,
    date,
    summary: `New meals for the rest of ${date}`,
    slots: proposals,
  };
  return { proposal, approvalId: null };
}

export interface AppliedReflow {
  actionId: string;
  changed: number;
  keptLocked: number;
}

/**
 * Execute an APPROVED reflow draft. Guards: household scoping via the
 * approval row; only tool "reflow_week" with kind "reflow_day"; only status
 * "approved"; double-apply is refused by checking the action log for this
 * approval id (no extra schema). Each slot is re-checked at write time: a slot
 * locked or marked since the draft stays as it is. One action row, undo
 * restores the previous recipes (kind "slot_recipes", AG05).
 */
export async function applyReflowDraft(db: Db, householdId: string, approvalId: string): Promise<AppliedReflow> {
  const [row] = await db
    .select()
    .from(approval)
    .where(and(eq(approval.id, approvalId), eq(approval.householdId, householdId)));
  if (!row || row.tool !== "reflow_week" || row.proposalJson?.kind !== "reflow_day") {
    throw new OutcomeError("not_found", "no reflow proposal with that id");
  }
  if (row.status !== "approved") throw new OutcomeError("not_approved", "the proposal has not been approved");

  const slotsPlan: Array<{ slotId: string; toRecipeId: string }> = Array.isArray(row.proposalJson.slots)
    ? (row.proposalJson.slots as Array<Record<string, unknown>>).map((s) => ({
        slotId: String(s.slotId),
        toRecipeId: String(s.toRecipeId),
      }))
    : [];

  return db.transaction(async (tx) => {
    // Double-apply guard inside the tx so two parallel approvals serialise.
    const applied = await tx
      .select({ id: agentAction.id })
      .from(agentAction)
      .innerJoin(agentRun, eq(agentAction.runId, agentRun.id))
      .where(
        and(
          eq(agentAction.tool, "reflow_week_apply"),
          eq(agentRun.householdId, householdId),
          sqlJsonEq(agentAction.inputsSummary, "approvalId", approvalId),
        ),
      )
      .limit(1);
    if (applied.length) throw new OutcomeError("already_applied", "this reflow has already been applied");

    const previous: Array<{ slotId: string; recipeId: string | null }> = [];
    let changed = 0;
    let keptLocked = 0;
    const titles = new Map<string, string>();
    for (const p of slotsPlan) {
      const [slot] = await tx.select().from(planSlot).where(eq(planSlot.id, p.slotId));
      if (!slot || slot.planId !== String(row.proposalJson.planId)) continue;
      if (slot.locked || slot.outcome !== null) {
        keptLocked += 1;
        continue;
      }
      const [rec] = await tx.select({ id: recipe.id, title: recipe.title }).from(recipe).where(eq(recipe.id, p.toRecipeId));
      if (!rec) continue; // deleted recipe: honest skip, never a null meal
      titles.set(p.slotId, rec.title);
      previous.push({ slotId: p.slotId, recipeId: slot.sharedRecipeId });
      await tx.update(planSlot).set({ sharedRecipeId: p.toRecipeId }).where(eq(planSlot.id, p.slotId));
      changed += 1;
    }
    if (!changed) throw new OutcomeError("empty_day", "nothing left to reflow — the day's meals are locked or already marked");

    const ruleSet = loadRuleSet();
    const actionId = await logAction(tx, {
      householdId,
      tool: "reflow_week_apply",
      inputs: { approvalId, planId: row.proposalJson.planId, date: row.proposalJson.date, changed },
      result: { summary: `Reflowed ${changed} meal(s) on ${String(row.proposalJson.date)}` },
      undo: { kind: "slot_recipes", previous },
    });
    await tx.insert(planRuleCheck).values({
      planId: String(row.proposalJson.planId),
      ruleSetVersion: ruleSet.version,
      detailsJson: { trigger: "reflow_apply", approvalId, changed, keptLocked },
    });
    void titles;
    return { actionId, changed, keptLocked };
  });
}

/**
 * R3 slice C (WP-4.6, registry tool `reflow_week`): draft a reflow for a day
 * the USER named in chat ("we're away on Friday — reflow it") without any
 * check-off. Same generator as the skip path, same storage contract: a PENDING
 * approval row (tool `reflow_week`, kind `reflow_day`) that the existing
 * decision/apply routes already understand. Nothing changes on the plan until
 * the household approves the card. With no skipped anchor the whole day's
 * unlocked, unmarked, filled slots become re-draw targets.
 */
export async function draftReflowForDate(
  db: Db,
  householdId: string,
  date: string,
  runId: string | null,
): Promise<{ approvalId: string; planId: string; changed: number; titles: string[] } | null> {
  const weekPlan = await db
    .select()
    .from(planTable)
    .where(and(eq(planTable.householdId, householdId), sql`${planTable.weekStart} <= ${date}`))
    .orderBy(desc(planTable.weekStart))
    .limit(1)
    .then((rows) => rows[0] ?? null);
  if (!weekPlan) throw new OutcomeError("not_found", "no plan covers that date yet");
  const slots = await db.select().from(planSlot).where(eq(planSlot.planId, weekPlan.id));
  if (!slots.some((s) => s.date === date)) throw new OutcomeError("not_found", "no meals are planned on that date");

  const reflow = await buildDayReflow(db, householdId, weekPlan, slots, date);
  if (!reflow) return null;

  const [row] = await db
    .insert(approval)
    .values({
      householdId,
      runId,
      tool: "reflow_week",
      proposalJson: reflow.proposal,
      proposalHash: canonicalProposalHash(reflow.proposal),
      status: "pending",
    })
    .returning({ id: approval.id });
  const slotsPlan = (reflow.proposal.slots ?? []) as Array<{ toTitle: string }>;
  return {
    approvalId: row!.id,
    planId: weekPlan.id,
    changed: slotsPlan.length,
    titles: slotsPlan.map((s) => s.toTitle),
  };
}

/** findSlotForOutcome / parse helpers back the chat check-off path. */

/**
 * Locate the household's slot for (date, mealType) in whichever stored plan
 * covers that date. Chat statements ("we got takeout tonight") resolve to a
 * real row or to nothing — never to a guessed meal.
 */
export async function findSlotForOutcome(
  db: Db,
  householdId: string,
  date: string,
  mealType: string,
): Promise<SlotRow | null> {
  const rows = await db
    .select({ s: planSlot })
    .from(planSlot)
    .innerJoin(planTable, eq(planSlot.planId, planTable.id))
    .where(and(eq(planTable.householdId, householdId), eq(planSlot.date, date), eq(planSlot.mealType, mealType as SlotRow["mealType"])))
    .orderBy(desc(planTable.weekStart))
    .limit(1);
  return rows[0]?.s ?? null;
}

/** The household's wall-clock today (YYYY-MM-DD) for chat time words. */
export async function householdToday(db: Db, householdId: string): Promise<string> {
  const [hh] = await db.select({ tz: household.timezone }).from(household).where(eq(household.id, householdId));
  const tz = hh?.tz ?? "UTC";
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}

/**
 * Deterministic chat check-off (PRD 5.6: "The User can also just tell the
 * agent"). Pure pattern matching — no LLM, no silent fallback: it either
 * names a meal AND a happening or it returns null and the message stays with
 * the Coordinator. Meal words win over "tonight" only when no explicit meal
 * is present. Day words: last night/yesterday → -1, tomorrow → +1, else today.
 */
export function parseMealOutcomeStatement(
  message: string,
  today: string,
): { date: string; mealType: SlotOutcomeMeal; outcome: SlotOutcomeValue } | null {
  const m = message.toLowerCase();

  let outcome: SlotOutcomeValue | null = null;
  if (/\b(take ?out|takeaway|ate( \w+)? out|eaten( \w+)? out|eating out|ordered in|got (pizza|food)|delivery)\b/.test(m)) outcome = "eaten_out";
  else if (/\b(skip(ped)?|didn'?t (make|cook|eat|have)|no (dinner|lunch|breakfast)|passed on)\b/.test(m)) outcome = "skipped";
  else if (/\b(cooked|made|whipped up|finished|ate|had (dinner|lunch|breakfast|it)|we (did|made|cooked))\b/.test(m)) outcome = "cooked";
  if (!outcome) return null;

  let mealType: SlotOutcomeMeal | null = null;
  if (/\b(dinner|tonight|tea)\b/.test(m)) mealType = "dinner";
  else if (/\b(lunch|midday)\b/.test(m)) mealType = "lunch";
  else if (/\b(breakfast|brekkie|morning)\b/.test(m)) mealType = "breakfast";
  else if (/\bsnack(s)?\b/.test(m)) mealType = "snack";
  if (!mealType) return null;

  let date = today;
  if (/\blast night\b|\byesterday\b/.test(m)) date = shiftDate(today, -1);
  else if (/\btomorrow\b/.test(m)) date = shiftDate(today, 1);
  return { date, mealType, outcome };
}

export type SlotOutcomeMeal = "breakfast" | "lunch" | "snack" | "dinner";

function shiftDate(iso: string, days: number): string {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** jsonb field equality for the apply guard (inputs_summary ->> 'approvalId' = value). */
function sqlJsonEq(col: typeof agentAction.inputsSummary, key: string, value: string): SQL {
  return sql`${col} ->> ${key} = ${value}`;
}
