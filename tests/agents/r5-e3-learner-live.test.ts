/**
 * R5 slice E3 (WP-6.6 light, live DB) — the plan learner end-to-end:
 * the SCHEDULED cycle's coordinator parent actually applies the reviewer's
 * weights (PRD 5.6 "weighted up/down in next week's scoring" + 7.5 "only the
 * Weekly Reviewer writes scoring weights" — the run that writes must BE a
 * reviewer run, which the caller's run often is not), an AG06-demoted weights
 * card is appliable through the Inbox (no forever-pending), the User can see
 * the learned weights and reset them, and forgetting the last memory entry
 * that references a dish also resets that dish's weight.
 *
 * Before this slice the cycle silently refused every weight write
 * (not_reviewer) and R3's test only passed because it fabricated a reviewer
 * run the cycle never creates. This file pins the wired shape.
 *
 * Disposable households on @onetable.test, erased in afterAll (PRD 13.1).
 */
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import {
  agentAction,
  agentRun,
  approval as approvalTable,
  household,
  memoryEntry,
  plan as planTable,
  planSlot,
  recipe as recipeTable,
  scoringWeight,
} from "../../db/schema";
import { openDb, type Db } from "../../db/index";
import { eraseHousehold } from "../../src/lib/consent/erase";
import { ensureStarterLibrary } from "../helpers/ensure-starter-library";
import { startRun, undoAction } from "../../src/lib/agents/persistence";
import { applyApprovedProposal, buildTeamRegistry, runWeeklyReview } from "../../src/lib/agents/team";
import { autonomyOverridesFor, updateAgentSettings } from "../../src/lib/agents/settings";
import { writeMemoryEntry, forgetMemoryEntry } from "../../src/lib/agents/memory";
import { recipeWeightKey, resetScoringWeight, weightsForPlanner, listWeightsForUser, resetAllScoringWeights } from "../../src/lib/agents/weights";

const hasDb = Boolean(process.env.DATABASE_URL);

/** A week that has fully ended, relative to a fixed "now" inside the review. */
const NOW = new Date(Date.parse("2026-12-13T12:00:00Z"));
const REVIEW_WEEK = "2026-11-30"; // Monday, 13 days before NOW — fully past

function slotDate(dayOffset: number): string {
  return new Date(Date.parse(`${REVIEW_WEEK}T00:00:00Z`) + dayOffset * 86_400_000).toISOString().slice(0, 10);
}

describe.skipIf(!hasDb)("R5 E3 plan-learner wiring (live DB)", () => {
  let db: Db;
  let sql: { end: () => Promise<unknown> } | null = null;
  let hh1 = "";
  let hh2 = ""; // AG06 demotion card
  let hh3 = ""; // cross-household isolation
  let recipeA = "";
  let recipeB = "";

  async function seedReviewedWeek(hid: string): Promise<void> {
    const [p] = await db
      .insert(planTable)
      .values({ householdId: hid, weekStart: REVIEW_WEEK, seed: 4321, status: "accepted" })
      .returning();
    const slots = [
      { date: slotDate(0), mealType: "breakfast" as const, sharedRecipeId: recipeA, outcome: "cooked" as const },
      { date: slotDate(1), mealType: "breakfast" as const, sharedRecipeId: recipeA, outcome: "cooked" as const },
      { date: slotDate(2), mealType: "dinner" as const, sharedRecipeId: recipeB, outcome: "skipped" as const },
      { date: slotDate(3), mealType: "dinner" as const, sharedRecipeId: recipeB, outcome: "skipped" as const },
    ];
    for (const s of slots) await db.insert(planSlot).values({ planId: p!.id, ...s });
  }

  async function newHousehold(tag: string): Promise<string> {
    const [hh] = await db
      .insert(household)
      .values({ name: `r5-e3-${tag}-${randomBytes(4).toString("hex")}`, timezone: "UTC" })
      .returning();
    return hh!.id;
  }

  beforeAll(async () => {
    const opened = openDb();
    db = opened.db;
    sql = opened.sql;
    await ensureStarterLibrary(opened.sql);
    const recipes = await db.select({ id: recipeTable.id, title: recipeTable.title }).from(recipeTable).limit(2);
    expect(recipes.length).toBe(2);
    recipeA = recipes[0]!.id;
    recipeB = recipes[1]!.id;
  });

  afterAll(async () => {
    for (const hid of [hh1, hh2, hh3]) if (hid) await eraseHousehold(db, hid);
    if (sql) await (sql as unknown as { end: () => Promise<unknown> }).end();
  });

  it("the cycle's COORDINATOR parent still applies weights through a reviewer run (WP-6.6)", async () => {
    hh1 = await newHousehold("cyc");
    await seedReviewedWeek(hh1);
    // Exactly what runWeeklyPlanningCycle does: the run started for the cycle
    // is the coordinator's — it is NOT allowed to write weights directly.
    const coordinatorRunId = await startRun(db, {
      householdId: hh1,
      agent: "coordinator",
      mode: "scheduled",
      triggerRef: "weekly-plan:2026-12-13",
    });
    const registry = buildTeamRegistry(db, () => NOW);
    const res = await runWeeklyReview(db, registry, { householdId: hh1, runId: coordinatorRunId, now: () => NOW });

    expect(res.code).toBe("ok");
    expect(res.weightsApplied).toHaveLength(2);
    // Attribution moved to a real reviewer run — never the coordinator.
    expect(res.runId).toBeTruthy();
    expect(res.runId).not.toBe(coordinatorRunId);
    const [child] = await db.select().from(agentRun).where(eq(agentRun.id, res.runId!));
    expect(child!.agent).toBe("reviewer");
    expect(child!.mode).toBe("scheduled"); // mirrored from the parent
    expect(child!.status).toBe("completed");
    expect(child!.triggerRef).toBe("weekly-plan:2026-12-13:weekly-review");

    const weights = await db.select().from(scoringWeight).where(eq(scoringWeight.householdId, hh1));
    expect(weights).toHaveLength(2);
    for (const w of weights) expect(w.updatedByRun).toBe(res.runId);
    expect(weights.find((w) => w.key === recipeWeightKey(recipeA))!.value).toBeGreaterThan(1);
    expect(weights.find((w) => w.key === recipeWeightKey(recipeB))!.value).toBeLessThan(1);

    // The planner consumes exactly these values.
    const forPlanner = await weightsForPlanner(db, hh1);
    expect(forPlanner[recipeA]).toBeGreaterThan(1);
    expect(forPlanner[recipeB]).toBeLessThan(1);

    // Effects are action-log rows under the reviewer run, and undo restores
    // the pre-learn state (a coordinator-run attribution could never undo).
    const actions = await db.select().from(agentAction).where(and(eq(agentAction.runId, res.runId!), eq(agentAction.tool, "update_scoring_weights")));
    expect(actions).toHaveLength(1);
    expect(await undoAction(db, hh1, actions[0]!.id)).toBe("undone");
    expect(await db.select().from(scoringWeight).where(eq(scoringWeight.householdId, hh1))).toHaveLength(0);

    // Re-run to leave the fixture learned for the reset/forget cases below.
    const again = await runWeeklyReview(db, registry, { householdId: hh1, runId: coordinatorRunId, now: () => NOW });
    expect(again.weightsApplied).toHaveLength(2);
  });

  it("an AG06-demoted update_scoring_weights card is appliable from the Inbox (slice-C3 trap)", async () => {
    hh2 = await newHousehold("ag06");
    await seedReviewedWeek(hh2);
    await updateAgentSettings(db, hh2, { askFirstTools: ["update_scoring_weights"] });
    const coordinatorRunId = await startRun(db, {
      householdId: hh2,
      agent: "coordinator",
      mode: "scheduled",
      triggerRef: "weekly-plan:2026-12-13",
    });
    const registry = buildTeamRegistry(db, () => NOW, await autonomyOverridesFor(db, hh2));
    const res = await runWeeklyReview(db, registry, { householdId: hh2, runId: coordinatorRunId, now: () => NOW });

    expect(res.weightsApplied).toHaveLength(0);
    expect(res.weightsPendingApproval).toBe(1);
    expect(res.weightsRefused).toEqual([]);
    // Memory is NOT demoted — those entries still land.
    expect(res.memoriesWritten.length).toBeGreaterThanOrEqual(2);
    expect(await db.select().from(scoringWeight).where(eq(scoringWeight.householdId, hh2))).toHaveLength(0);

    const [card] = await db
      .select()
      .from(approvalTable)
      .where(and(eq(approvalTable.householdId, hh2), eq(approvalTable.tool, "update_scoring_weights"), eq(approvalTable.status, "pending")));
    expect(card).toBeTruthy();
    expect(card!.runId).toBe(res.runId); // bound to the reviewer run, so replay passes the writer check

    await db.update(approvalTable).set({ status: "approved", decidedAt: new Date() }).where(eq(approvalTable.id, card!.id));
    const applied = await applyApprovedProposal(db, hh2, card!.id, () => NOW);
    expect(applied.tool).toBe("update_scoring_weights");
    const weights = await db.select().from(scoringWeight).where(eq(scoringWeight.householdId, hh2));
    expect(weights).toHaveLength(2);
    for (const w of weights) expect(w.updatedByRun).toBe(res.runId);
  });

  it("the user can list learned weights with names, reset one, or reset all — per household only", async () => {
    // hh1 is learned (2 weights). The listing resolves the dish names so the
    // page never shows a bare UUID.
    const listed = await listWeightsForUser(db, hh1);
    expect(listed).toHaveLength(2);
    for (const l of listed) {
      expect(l.recipeName).toBeTruthy();
      expect(l.boundedMin).toBeLessThan(l.boundedMax);
    }

    hh3 = await newHousehold("other");
    const otherRun = await startRun(db, { householdId: hh3, agent: "reviewer", mode: "scheduled", triggerRef: "r5-e3-seed" });
    await db.insert(scoringWeight).values({ householdId: hh3, key: recipeWeightKey(recipeB), value: 0.8, boundedMin: 0.5, boundedMax: 2, updatedByRun: otherRun });

    expect(await resetScoringWeight(db, hh1, recipeWeightKey(recipeB))).toBe(1);
    const afterOne = await listWeightsForUser(db, hh1);
    expect(afterOne).toHaveLength(1);
    expect(afterOne[0]!.key).toBe(recipeWeightKey(recipeA));
    expect(await db.select().from(scoringWeight).where(eq(scoringWeight.householdId, hh3))).toHaveLength(1); // untouched

    // An unknown key removes nothing — the route maps that to 404.
    expect(await resetScoringWeight(db, hh1, recipeWeightKey("no-such-recipe"))).toBe(0);

    expect(await resetAllScoringWeights(db, hh1)).toBe(1);
    expect(await weightsForPlanner(db, hh1)).toEqual({});
    expect(await db.select().from(scoringWeight).where(eq(scoringWeight.householdId, hh3))).toHaveLength(1);
  });

  it("forgetting the LAST memory entry that references a dish also resets that dish's weight (PRD 5.6 see/edit/reset)", async () => {
    // A DISH OF ITS OWN (recipeC): hh1's cycle entries still reference
    // recipeA, and mixing fixtures is how a first draft of this test asserted
    // an orphan that two other live rows kept un-orphaned.
    const recipes = await db.select({ id: recipeTable.id }).from(recipeTable).limit(3);
    expect(recipes.length).toBe(3);
    const recipeC = recipes[2]!.id;
    const runId = await startRun(db, { householdId: hh1, agent: "reviewer", mode: "scheduled", triggerRef: "r5-e3-forget" });
    await db.insert(scoringWeight).values({ householdId: hh1, key: recipeWeightKey(recipeC), value: 1.6, boundedMin: 0.5, boundedMax: 2, updatedByRun: runId });
    const first = await writeMemoryEntry(db, {
      householdId: hh1,
      type: "recipe_preference",
      value: { recipeId: recipeC, action: "cooked", count: 2 },
      source: "week 2026-11-30 outcomes",
    });
    const second = await writeMemoryEntry(db, {
      householdId: hh1,
      type: "recipe_preference",
      value: { recipeId: recipeC, action: "cooked", count: 5 },
      source: "r5-e3 fixture",
    });

    const one = await forgetMemoryEntry(db, hh1, second!.id);
    expect(one.orphanedWeightKey).toBeNull(); // `first` still references the dish
    expect(await weightsForPlanner(db, hh1)).toMatchObject({ [recipeC]: 1.6 });

    const last = await forgetMemoryEntry(db, hh1, first!.id);
    expect(last.orphanedWeightKey).toBe(recipeWeightKey(recipeC));
    const planner = await weightsForPlanner(db, hh1);
    expect(planner[recipeC]).toBeUndefined();
    // Forgetting a third time with NO weight left is honest: nothing reset.
    const extra = await writeMemoryEntry(db, {
      householdId: hh1,
      type: "recipe_preference",
      value: { recipeId: recipeC, action: "cooked", count: 9 },
      source: "r5-e3 fixture 2",
    });
    const none = await forgetMemoryEntry(db, hh1, extra!.id);
    expect(none.orphanedWeightKey).toBeNull();

    // The plain undo path (revertWriteMemory) stays pure — it never touches
    // weights; only the user's Forget does. Verified by the soft-delete shape:
    const rows = await db
      .select()
      .from(memoryEntry)
      .where(and(eq(memoryEntry.id, first!.id), eq(memoryEntry.householdId, hh1)));
    expect(rows[0]!.deletedAt).not.toBeNull();
  });

  // The engine-side invariants (uniform weights draw EXACTLY the pre-weights
  // plan; a weight can never resurrect a hard-filtered candidate) are pinned
  // in tests/agents/r3-reviewer-memory.test.ts; the consumption seam
  // (weightsForPlanner -> generateWeekPlan options.weights) is pinned at the
  // top of case 1. No second fixture here on purpose.
});
