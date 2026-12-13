/**
 * WP-4.8 / AG04 (R3) — Bounded planner scoring weights (PRD 7.5, L525).
 *
 * PRD 7.5: "Only the Weekly Reviewer writes scoring weights. Weights are
 * bounded (each between 0.5x and 2x of the default [Proposed]), so learning can
 * shift preferences but never push a recipe past a rule."
 *
 * Two things this file is responsible for, and nothing else:
 *  1. The 0.5x–2x bound lives in the database too (scoring_weight has a CHECK),
 *     so a bug in this module cannot write an out-of-bounds weight.
 *  2. "Only the Weekly Reviewer" is checked from the RUN, not from a parameter
 *     the caller could lie about: the writer passes the agent_run id, and the
 *     run's own `agent` column decides whether the write is allowed.
 *
 * The bound never reaches a rule: weights are consumed by the planner AFTER the
 * hard filters (allergens, diet, bands, floors, time cap) have already run, and
 * they only reorder the survivors — see src/lib/planner/index.ts `pick`.
 *
 * 0.5 / 2.0 are [Proposed] values from the PRD and are listed for Gate B review;
 * until the RD signs, nothing here is a clinical claim.
 */
import { and, eq } from "drizzle-orm";
import { agentRun, scoringWeight } from "../../../db/schema";
import type { Db } from "../db";

export const WEIGHT_DEFAULT = 1.0;
/** PRD 7.5 [Proposed]: each weight stays between 0.5x and 2x of the default. */
export const WEIGHT_MIN = WEIGHT_DEFAULT * 0.5;
export const WEIGHT_MAX = WEIGHT_DEFAULT * 2.0;

export const WEIGHT_KEY_PREFIX = "recipe:";

export function recipeWeightKey(recipeId: string): string {
  return `${WEIGHT_KEY_PREFIX}${recipeId}`;
}

export function recipeIdFromWeightKey(key: string): string | null {
  return key.startsWith(WEIGHT_KEY_PREFIX) ? key.slice(WEIGHT_KEY_PREFIX.length) : null;
}

export class WeightError extends Error {
  constructor(
    readonly code: "not_found" | "not_reviewer" | "out_of_bounds" | "bad_key" | "bad_value",
    message: string,
  ) {
    super(message);
    this.name = "WeightError";
  }
}

export interface WeightView {
  key: string;
  value: number;
  boundedMin: number;
  boundedMax: number;
  updatedByRun: string | null;
}

/**
 * Weighted choice over a rule-filtered candidate list. One draw from the same
 * generator `SeededRandom.choice` uses, so a household with NO learned weights
 * (every weight = default) gets EXACTLY the plan it got before weights existed:
 * with uniform weights the cumulative walk reduces to floor(r * n), the very
 * index `choice()` returns. Determinism and the committed e2e snapshots depend
 * on that; `weights.test.ts` pins it.
 */
export function weightedChoice<T>(
  items: readonly T[],
  weightOf: (item: T) => number,
  draw: () => number,
): T | undefined {
  if (items.length === 0) return undefined;
  const weights = items.map((i) => {
    const w = weightOf(i);
    return Number.isFinite(w) && w > 0 ? w : WEIGHT_DEFAULT;
  });
  const total = weights.reduce((a, b) => a + b, 0);
  const target = draw() * total;
  let acc = 0;
  for (let i = 0; i < items.length; i++) {
    acc += weights[i]!;
    if (target < acc) return items[i];
  }
  return items[items.length - 1];
}

/** The writer. `runId` MUST be the Weekly Reviewer's run (PRD 7.5). */
export async function setScoringWeight(
  db: Db,
  input: { householdId: string; key: string; value: number; runId: string },
): Promise<WeightView> {
  if (typeof input.key !== "string" || input.key.trim().length === 0 || input.key.length > 120) {
    throw new WeightError("bad_key", "weight key must be a short non-empty string");
  }
  if (!Number.isFinite(input.value)) throw new WeightError("bad_value", "weight must be a finite number");
  const [run] = await db
    .select({ agent: agentRun.agent, householdId: agentRun.householdId })
    .from(agentRun)
    .where(eq(agentRun.id, input.runId));
  if (!run) throw new WeightError("not_found", "no agent run to attribute this weight to");
  if (run.householdId !== input.householdId) throw new WeightError("not_found", "that run belongs to another household");
  if (run.agent !== "reviewer") {
    throw new WeightError("not_reviewer", `only the Weekly Reviewer writes scoring weights (this run is ${run.agent})`);
  }
  const clamped = Math.min(WEIGHT_MAX, Math.max(WEIGHT_MIN, input.value));
  const [row] = await db
    .insert(scoringWeight)
    .values({
      householdId: input.householdId,
      key: input.key,
      value: clamped,
      boundedMin: WEIGHT_MIN,
      boundedMax: WEIGHT_MAX,
      updatedByRun: input.runId,
    })
    .onConflictDoUpdate({
      target: [scoringWeight.householdId, scoringWeight.key],
      set: { value: clamped, boundedMin: WEIGHT_MIN, boundedMax: WEIGHT_MAX, updatedByRun: input.runId },
    })
    .returning();
  return toView(row!);
}

function toView(row: typeof scoringWeight.$inferSelect): WeightView {
  return {
    key: row.key,
    value: row.value,
    boundedMin: row.boundedMin,
    boundedMax: row.boundedMax,
    updatedByRun: row.updatedByRun,
  };
}

export async function listScoringWeights(db: Db, householdId: string): Promise<WeightView[]> {
  const rows = await db
    .select()
    .from(scoringWeight)
    .where(eq(scoringWeight.householdId, householdId));
  return rows.map(toView).sort((a, b) => a.key.localeCompare(b.key));
}

/** recipeId -> weight, for the planner's candidate ordering. Absent recipe =
 *  default weight. Weights on unknown recipes simply never match a candidate. */
export async function weightsForPlanner(db: Db, householdId: string): Promise<Record<string, number>> {
  const rows = await listScoringWeights(db, householdId);
  const out: Record<string, number> = {};
  for (const r of rows) {
    const id = recipeIdFromWeightKey(r.key);
    if (id) out[id] = r.value;
  }
  return out;
}
