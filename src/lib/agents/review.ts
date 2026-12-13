/**
 * WP-4.8 / AG02 (R3) — The Weekly Reviewer's read side (PRD 7.1 agent 7, 7.5).
 *
 * "Runs after each week ends, before the weekly planning run; reads outcomes
 * (cooked, skipped, eaten out), swaps and undo history; writes preference
 * memory entries (no health facts); updates planner scoring weights; gives the
 * Coordinator a short 'what changed' note for the User to review."
 *
 * This module only READS and PROPOSES. Nothing here writes: the caller (the
 * coordinator delegate, or the scheduled run in R3's dispatcher) applies the
 * proposals through the reviewer's own A-level registry tools, so every effect
 * is permission-checked, logged and undoable like any other agent action.
 *
 * It is deterministic by design (no LLM): the plan learner is a counting rule,
 * and an eval-visible behaviour must not depend on model temperature. The
 * signals are exactly the ones PRD 5.6 (L367) names — cooked/favourited up,
 * repeatedly skipped down. "Swaps and undo history" is the planner's own
 * action path (an undone or swapped slot simply has no outcome, so it produces
 * no learning); no weight or memory entry is inferred from a slot the User
 * moved out from under the plan.
 */
import { and, eq, gte, lt } from "drizzle-orm";
import { plan as planTable, planSlot, recipe as recipeTable } from "../../../db/schema";
import type { Db } from "../db";
import type { MemoryDraft } from "./memory";
import { recipeWeightKey, WEIGHT_DEFAULT } from "./weights";

/** [Proposed] learning steps, inside the PRD 7.5 bound (0.5x–2.x). Not a
 *  clinical value — it only reorders rule-passing candidates. Gate B sees the
 *  bound, the RD does not own these two numbers, but they stay reviewable. */
export const LEARN_COOKED_WEIGHT = 1.3;
export const LEARN_SKIPPED_WEIGHT = 0.7;
/** A single skip is noise (plans get shuffled); a second one is a preference. */
export const SKIP_LEARN_THRESHOLD = 2;
/** Two meals eaten out on the same weekday is the PRD's "weeknight pattern". */
export const PATTERN_LEARN_THRESHOLD = 2;

const WEEK_DAYS = 7;

export interface WeightProposal {
  key: string;
  value: number;
  recipeId: string;
  recipeName: string;
  reason: "cooked" | "skipped";
}

export interface WeeklyReview {
  planId: string;
  weekStart: string;
  /** Inclusive-ish counts over the reviewed week. */
  counts: { slots: number; cooked: number; skipped: number; eatenOut: number; moved: number; unanswered: number };
  /** Preference memory to write (already guard-shaped, still guard-checked). */
  memories: MemoryDraft[];
  /** Bounded planner weights to write. */
  weights: WeightProposal[];
  /** The short "what changed" note the Coordinator shows the User. */
  note: string;
}

/** The most recent ACCEPTED week that has fully ended before `now`. */
async function lastCompletedWeek(db: Db, householdId: string, now: Date) {
  const weekStartBefore = isoDay(new Date(now.getTime() - WEEK_DAYS * 86_400_000));
  const all = await db
    .select({ id: planTable.id, weekStart: planTable.weekStart })
    .from(planTable)
    .where(
      and(
        eq(planTable.householdId, householdId),
        eq(planTable.status, "accepted"),
        lt(planTable.weekStart, weekStartBefore),
      ),
    )
    .orderBy(planTable.weekStart);
  const newest = all[all.length - 1];
  return newest ? { planId: newest.id, weekStart: newest.weekStart } : null;
}

function isoDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}

export interface ReviewOptions {
  /** Only slots on or after this date are considered (defaults to the whole
   *  completed week); used by tests and by a re-run that must not re-learn. */
  since?: string;
}

/**
 * Read one household's most recent completed week and produce the review.
 * Returns null when there is nothing to review (no accepted week has ended yet)
 * — never an empty-but-successful lie.
 */
export async function analyzeLastCompletedWeek(
  db: Db,
  householdId: string,
  now: () => Date = () => new Date(),
  opts: ReviewOptions = {},
): Promise<WeeklyReview | null> {
  const week = await lastCompletedWeek(db, householdId, now());
  if (!week) return null;

  const slotStart = opts.since ?? week.weekStart;
  const weekEnd = isoDay(new Date(Date.parse(`${week.weekStart}T00:00:00Z`) + WEEK_DAYS * 86_400_000));

  const rows = await db
    .select({
      slot: planSlot,
      recipeName: recipeTable.title,
    })
    .from(planSlot)
    .leftJoin(recipeTable, eq(planSlot.sharedRecipeId, recipeTable.id))
    .where(
      and(
        eq(planSlot.planId, week.planId),
        gte(planSlot.date, slotStart),
        lt(planSlot.date, weekEnd),
      ),
    );

  const counts = { slots: rows.length, cooked: 0, skipped: 0, eatenOut: 0, moved: 0, unanswered: 0 };
  /** recipeId -> signals */
  const tally = new Map<string, { name: string; cooked: number; skipped: number }>();
  /** weekday (0=Sun) -> eaten-out count */
  const eatenByDay = new Map<number, number>();

  for (const r of rows) {
    const o = r.slot.outcome;
    if (!o) {
      counts.unanswered += 1;
      continue;
    }
    if (o === "cooked") counts.cooked += 1;
    if (o === "skipped") counts.skipped += 1;
    if (o === "eaten_out") counts.eatenOut += 1;
    if (o === "moved") counts.moved += 1;

    const recipeId = r.slot.sharedRecipeId;
    if (recipeId && (o === "cooked" || o === "skipped")) {
      const cur = tally.get(recipeId) ?? { name: r.recipeName ?? "that dish", cooked: 0, skipped: 0 };
      if (o === "cooked") cur.cooked += 1;
      else cur.skipped += 1;
      tally.set(recipeId, cur);
    }
    if (o === "eaten_out" && recipeId) {
      const dow = new Date(`${r.slot.date}T00:00:00Z`).getUTCDay();
      eatenByDay.set(dow, (eatenByDay.get(dow) ?? 0) + 1);
    }
  }

  const memories: MemoryDraft[] = [];
  const weights: WeightProposal[] = [];
  const sourceWeek = week.weekStart;

  for (const [recipeId, t] of [...tally.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (t.cooked > 0) {
      // The entry stores a REFERENCE, not the dish title: a recipe called
      // "Peanut Butter Cups" would otherwise trip PRD 7.5's allergen rule as a
      // memory write even though nobody's allergy is being stated. The page
      // resolves the title from the recipe box at read time instead
      // (listMemory -> recipeName), so the User still sees which dish it means.
      memories.push({
        householdId,
        type: "recipe_preference",
        value: { recipeId, action: "cooked", count: t.cooked },
        source: `week ${sourceWeek} outcomes`,
      });
      weights.push({
        key: recipeWeightKey(recipeId),
        value: Math.min(2.0, Math.max(0.5, WEIGHT_DEFAULT + (LEARN_COOKED_WEIGHT - 1) * Math.min(t.cooked, 3))),
        recipeId,
        recipeName: t.name,
        reason: "cooked",
      });
    }
    if (t.skipped >= SKIP_LEARN_THRESHOLD) {
      memories.push({
        householdId,
        type: "dislike",
        value: { recipeId, action: "skipped", count: t.skipped },
        source: `week ${sourceWeek} outcomes`,
      });
      weights.push({
        key: recipeWeightKey(recipeId),
        value: Math.min(2.0, Math.max(0.5, WEIGHT_DEFAULT - (1 - LEARN_SKIPPED_WEIGHT) * Math.min(t.skipped, 3))),
        recipeId,
        recipeName: t.name,
        reason: "skipped",
      });
    }
  }

  for (const [dow, n] of [...eatenByDay.entries()].sort((a, b) => a[0] - b[0])) {
    if (n < PATTERN_LEARN_THRESHOLD) continue;
    memories.push({
      householdId,
      type: "weeknight_pattern",
      value: `${DAY_NAMES[dow]}s are usually eaten out (${n} slots)`,
      source: `week ${sourceWeek} outcomes`,
    });
  }

  const learned = memories.length + weights.length;
  const note =
    learned === 0
      ? `Looked at the week of ${sourceWeek}: ${counts.cooked} cooked, ${counts.skipped} skipped, ${counts.unanswered} slots without an answer — nothing strong enough to learn from.`
      : `Learned ${memories.length} preference${memories.length === 1 ? "" : "s"} and adjusted ${weights.length} planner weight${weights.length === 1 ? "" : "s"} from the week of ${sourceWeek} (${counts.cooked} cooked, ${counts.skipped} skipped).`;

  return { planId: week.planId, weekStart: week.weekStart, counts, memories, weights, note };
}

const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
