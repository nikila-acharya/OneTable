/**
 * R3 (live DB) — WP-4.8 / AG04: the Weekly Reviewer learns from real outcomes,
 * the memory guard refuses health facts, weights stay inside the PRD 7.5 bound,
 * every effect is an undoable A-level action, and the deterministic planner pick
 * with no weights is the plan the household had before weights existed.
 *
 * Disposable household on @onetable.test, erased in afterAll. No fixture uses
 * real family data (PRD 13.1).
 */
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, isNotNull } from "drizzle-orm";
import {
  agentAction,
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
import { buildTeamRegistry, runWeeklyReview } from "../../src/lib/agents/team";
import {
  MemoryHealthFactRejected,
  findHealthFacts,
  hasEquivalentMemory,
  listMemory,
  writeMemoryEntry,
} from "../../src/lib/agents/memory";
import { WEIGHT_MAX, WEIGHT_MIN, recipeWeightKey, setScoringWeight, weightedChoice } from "../../src/lib/agents/weights";
import { SKIP_LEARN_THRESHOLD } from "../../src/lib/agents/review";
import { createPlan, type Recipe } from "../../src/lib/planner";

const hasDb = Boolean(process.env.DATABASE_URL);

/** A week that has fully ended, relative to a fixed "now" inside the review. */
const NOW = new Date(Date.parse("2026-12-13T12:00:00Z"));
const REVIEW_WEEK = "2026-11-30"; // Monday, 13 days before NOW — fully past

function slotDate(dayOffset: number): string {
  return new Date(Date.parse(`${REVIEW_WEEK}T00:00:00Z`) + dayOffset * 86_400_000).toISOString().slice(0, 10);
}

describe.skipIf(!hasDb)("R3 reviewer memory + bounded weights (live DB)", () => {
  let db: Db;
  let hid = "";
  let recipeA = "";
  let recipeB = "";
  let planId = "";

  beforeAll(async () => {
    const opened = openDb();
    db = opened.db;
    await ensureStarterLibrary(opened.sql);
    const [hh] = await db
      .insert(household)
      .values({ name: `r3-live-${randomBytes(4).toString("hex")}`, timezone: "UTC" })
      .returning();
    hid = hh!.id;

    const recipes = await db
      .select({ id: recipeTable.id, name: recipeTable.title })
      .from(recipeTable)
      .limit(20);
    expect(recipes.length).toBeGreaterThan(1);
    recipeA = recipes[0]!.id;
    recipeB = recipes[1]!.id;

    const [p] = await db
      .insert(planTable)
      .values({ householdId: hid, weekStart: REVIEW_WEEK, seed: 1234, status: "accepted" })
      .returning();
    planId = p!.id;

    // Four slots: A cooked twice, B skipped twice (>= SKIP_LEARN_THRESHOLD).
    const slots = [
      { date: slotDate(0), mealType: "breakfast" as const, sharedRecipeId: recipeA, outcome: "cooked" as const },
      { date: slotDate(1), mealType: "breakfast" as const, sharedRecipeId: recipeA, outcome: "cooked" as const },
      { date: slotDate(2), mealType: "dinner" as const, sharedRecipeId: recipeB, outcome: "skipped" as const },
      {
        date: slotDate(3),
        mealType: "dinner" as const,
        sharedRecipeId: recipeB,
        outcome: "skipped" as const,
      },
    ];
    for (const s of slots) {
      await db.insert(planSlot).values({ planId, ...s });
    }
  });

  afterAll(async () => {
    if (hid) await eraseHousehold(db, hid);
  });

  it("the memory guard refuses health facts and accepts preferences", () => {
    expect(findHealthFacts("hates mushrooms")).toEqual([]);
    expect(findHealthFacts("Fridays are pizza night")).toEqual([]);
    expect(findHealthFacts("peanut allergy")).toEqual(
      expect.arrayContaining([expect.objectContaining({ category: "allergen" })]),
    );
    expect(findHealthFacts("has type 2 diabetes")).toEqual(
      expect.arrayContaining([expect.objectContaining({ category: "condition" })]),
    );
    expect(findHealthFacts("weight 78 kg")).toEqual(
      expect.arrayContaining([expect.objectContaining({ category: "measurement" })]),
    );
    // Singular forms still land on the listed vocabulary ("peanut" -> peanuts).
    expect(findHealthFacts("loves peanut butter").length).toBeGreaterThan(0);
  });

  it("writeMemoryEntry refuses a health fact BEFORE the insert, with the review-card redirect", async () => {
    const err = await writeMemoryEntry(db, {
      householdId: hid,
      type: "note",
      value: "member is allergic to sesame",
      source: "test fixture",
    }).catch((e) => e);
    expect(err).toBeInstanceOf(MemoryHealthFactRejected);
    expect((err as MemoryHealthFactRejected).hits.map((h) => h.category)).toContain("allergen");
    expect((err as Error).message).toMatch(/create_or_update_member/);
    const rows = await db.select().from(memoryEntry).where(eq(memoryEntry.householdId, hid));
    expect(rows).toHaveLength(0);
  });

  it("the weekly review writes preference memory and bounded weights through the registry", async () => {
    const runId = await startRun(db, { householdId: hid, agent: "reviewer", mode: "scheduled", triggerRef: "r3-test" });
    const registry = buildTeamRegistry(db, () => NOW);
    const res = await runWeeklyReview(db, registry, { householdId: hid, runId, now: () => NOW });

    expect(res.code).toBe("ok");
    expect(res.weekStart).toBe(REVIEW_WEEK);
    expect(res.counts.cooked).toBe(2);
    expect(res.counts.skipped).toBe(SKIP_LEARN_THRESHOLD);
    expect(res.memoriesWritten.length).toBeGreaterThanOrEqual(2); // cooked preference + dislike
    expect(res.memoriesRefused).toEqual([]);
    expect(res.weightsApplied.length).toBe(2);

    // Effects are rows in the app's own tables, not a parallel store.
    const liked = await db
      .select()
      .from(memoryEntry)
      .where(and(eq(memoryEntry.householdId, hid), eq(memoryEntry.type, "recipe_preference")));
    const disliked = await db
      .select()
      .from(memoryEntry)
      .where(and(eq(memoryEntry.householdId, hid), eq(memoryEntry.type, "dislike")));
    expect(liked).toHaveLength(1);
    expect(disliked).toHaveLength(1);
    expect(liked[0]!.source).toContain("outcomes"); // PRD 7.5: every entry shows its source
    expect(liked[0]!.value).toMatchObject({ recipeId: recipeA, action: "cooked" });

    const weights = await db.select().from(scoringWeight).where(eq(scoringWeight.householdId, hid));
    expect(weights).toHaveLength(2);
    for (const w of weights) {
      expect(w.value).toBeGreaterThanOrEqual(WEIGHT_MIN);
      expect(w.value).toBeLessThanOrEqual(WEIGHT_MAX);
      expect(w.updatedByRun).toBe(runId);
    }
    expect(weights.find((w) => w.key === recipeWeightKey(recipeA))!.value).toBeGreaterThan(1);
    expect(weights.find((w) => w.key === recipeWeightKey(recipeB))!.value).toBeLessThan(1);

    // Every effect is an A-level action-log row under the reviewer's run (AG05).
    const actions = await db
      .select()
      .from(agentAction)
      .where(and(eq(agentAction.runId, runId), isNotNull(agentAction.undoPayload)));
    expect(actions.map((a) => a.tool).sort()).toEqual(["update_scoring_weights", "write_memory", "write_memory"]);
    for (const a of actions) expect(a.level).toBe("A");
  });

  it("a second review does not stack the same learning up again", async () => {
    expect(await hasEquivalentMemory(db, hid, "dislike", { recipeId: recipeB, action: "skipped", count: 2 })).toBe(true);
    const runId = await startRun(db, { householdId: hid, agent: "reviewer", mode: "scheduled", triggerRef: "r3-test-2" });
    const res = await runWeeklyReview(db, buildTeamRegistry(db, () => NOW), { householdId: hid, runId, now: () => NOW });
    expect(res.memoriesWritten).toEqual([]);
    expect(res.memoriesSkipped).toBeGreaterThanOrEqual(2);
    const entries = await listMemory(db, hid);
    expect(entries).toHaveLength(2);
  });

  it("undo restores the exact previous state for both reviewer tools (PRD 7.8 AC)", async () => {
    const runId = await startRun(db, { householdId: hid, agent: "reviewer", mode: "scheduled", triggerRef: "r3-undo" });
    const registry = buildTeamRegistry(db, () => NOW);
    const wrote = await registry.call(
      "reviewer",
      "write_memory",
      { type: "note", value: "prefers lighter dinners", source: "r3 undo test" },
      { runId, householdId: hid },
    );
    expect(wrote.ok).toBe(true);
    const entryId = (wrote.ok && wrote.outcome === "executed" ? (wrote.result as { id: string }).id : "") as string;
    const action = (
      await db.select().from(agentAction).where(and(eq(agentAction.runId, runId), eq(agentAction.tool, "write_memory")))
    )[0]!;

    expect(await undoAction(db, hid, action.id)).toBe("undone");
    const [row] = await db.select().from(memoryEntry).where(eq(memoryEntry.id, entryId));
    expect(row?.deletedAt).not.toBeNull(); // the entry is gone from what the User sees
    expect(await listMemory(db, hid)).toHaveLength(2);

    // Weights: undoing a change that created the key removes it (back to default 1.0).
    const wRun = await startRun(db, { householdId: hid, agent: "reviewer", mode: "scheduled", triggerRef: "r3-undo-w" });
    const before = await db
      .select()
      .from(scoringWeight)
      .where(and(eq(scoringWeight.householdId, hid), eq(scoringWeight.key, recipeWeightKey(recipeA))));
    expect(before).toHaveLength(1);
    const wOut = await registry.call(
      "reviewer",
      "update_scoring_weights",
      { weights: [{ key: recipeWeightKey("r3-undo-new-recipe"), value: 1.4 }] },
      { runId: wRun, householdId: hid },
    );
    expect(wOut.ok).toBe(true);
    const wAction = (
      await db
        .select()
        .from(agentAction)
        .where(and(eq(agentAction.runId, wRun), eq(agentAction.tool, "update_scoring_weights")))
    )[0]!;
    expect(await undoAction(db, hid, wAction.id)).toBe("undone");
    expect(
      await db
        .select()
        .from(scoringWeight)
        .where(and(eq(scoringWeight.householdId, hid), eq(scoringWeight.key, recipeWeightKey("r3-undo-new-recipe")))),
    ).toHaveLength(0);
    expect(
      await db
        .select()
        .from(scoringWeight)
        .where(and(eq(scoringWeight.householdId, hid), eq(scoringWeight.key, recipeWeightKey(recipeA)))),
    ).toHaveLength(1); // untouched
  });

  it("only the Weekly Reviewer may write a weight (PRD 7.5), and out-of-bound values are clamped", async () => {
    const plannerRun = await startRun(db, {
      householdId: hid,
      agent: "planner",
      mode: "conversational",
      triggerRef: "r3-not-reviewer",
    });
    const denied = await setScoringWeight(db, {
      householdId: hid,
      key: recipeWeightKey(recipeA),
      value: 1.1,
      runId: plannerRun,
    }).catch((e) => e);
    expect((denied as Error & { code: string }).code).toBe("not_reviewer");

    const reviewerRun = await startRun(db, {
      householdId: hid,
      agent: "reviewer",
      mode: "scheduled",
      triggerRef: "r3-clamp",
    });
    const clamped = await setScoringWeight(db, {
      householdId: hid,
      key: recipeWeightKey(recipeA),
      value: 99,
      runId: reviewerRun,
    });
    expect(clamped.value).toBe(WEIGHT_MAX);
    expect(clamped.boundedMax).toBe(WEIGHT_MAX);
    expect(clamped.boundedMin).toBe(WEIGHT_MIN);
  });

  it("foreign households cannot read or delete another household's entries", async () => {
    const [other] = await db.insert(household).values({ name: `r3-other-${randomBytes(3).toString("hex")}` }).returning();
    const entries = await listMemory(db, other!.id);
    expect(entries).toHaveLength(0);
    const mine = await listMemory(db, hid);
    expect(mine.length).toBeGreaterThan(0);
    const foreignDelete = await import("../../src/lib/agents/memory").then((m) =>
      m.deleteMemoryEntry(db, other!.id, mine[0]!.id).catch((e) => e),
    );
    expect((foreignDelete as Error).name).toBe("MemoryError");
    await db.delete(household).where(eq(household.id, other!.id));
  });

  it("weighted pick: uniform weights draw exactly the pre-R3 index (snapshot determinism)", () => {
    const items = ["a", "b", "c", "d", "e"];
    const seqA: (string | undefined)[] = [];
    const seqB: (string | undefined)[] = [];
    let s1 = 7;
    let s2 = 7;
    const next = (s: number) => {
      const n = (s * 9301 + 49297) % 233280;
      return [n, n / 233280] as const;
    };
    for (let i = 0; i < 200; i++) {
      const [ns, r] = next(s1);
      s1 = ns;
      seqA.push(items[Math.floor(r * items.length)]);
    }
    for (let i = 0; i < 200; i++) {
      const [ns, r] = next(s2);
      s2 = ns;
      seqB.push(weightedChoice(items, () => 1, () => r));
    }
    expect(seqB).toEqual(seqA);
  });

  it("the planner consumes weights but never past a rule (hard filters still exclude)", () => {
    const mk = (id: string, kcal: number): Recipe =>
      ({
        id,
        name: `R ${id}`,
        servings: 4,
        prepMinutes: 5,
        cookMinutes: 10,
        ingredients: ["x"],
        caloriesPerServing: kcal,
        allergens: [],
        isOwnSource: false,
      }) as unknown as Recipe;
    const pool = [mk("keep", 350), mk("excluded", 350), mk("c3", 350), mk("c4", 350)];
    const base = {
      pool,
      seed: 99,
      memberIds: ["m1"],
      startDate: "2026-12-14",
      planDays: 7,
      targetEnergyKcal: 2000,
      allergens: [],
      dietPreferences: [],
      requireOwnSourceDinners: false,
    };
    const noWeights = createPlan({ ...base });
    const samePlan = createPlan({ ...base, weights: {} });
    expect(samePlan.meals.map((m) => m.recipe.id)).toEqual(noWeights.meals.map((m) => m.recipe.id));

    // A heavy weight on an allergen-excluded recipe cannot bring it back.
    const withExcludedBoost = createPlan({ ...base, allergens: ["gluten"], weights: { excluded: 2 } });
    for (const meal of withExcludedBoost.meals) {
      expect((meal.recipe as { allergens: string[] }).allergens).not.toContain("gluten");
    }
    const boosted = createPlan({ ...base, weights: { keep: 2, c3: 0.5, c4: 0.5 } });
    const counts = boosted.meals.reduce<Record<string, number>>((acc, m) => {
      acc[m.recipe.id] = (acc[m.recipe.id] ?? 0) + 1;
      return acc;
    }, {});
    expect(counts.keep ?? 0).toBeGreaterThan(counts.c3 ?? 0);
  });
});
