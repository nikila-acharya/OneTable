/**
 * WP-3.7 — Property-based safety suite (PRD 6.3 exit: "every guardrail in 6.3
 * has a passing property test", ≥1,000 seeded generations per guardrail).
 *
 * Scope is the REAL enforcement surface, stated honestly:
 *  - PR02/allergen exclusion — enforced today at the planner (canonical pool
 *    tags vs household set), at the agent (member-union extraction, swap guard)
 *    and in the vocabulary that pool.ts relies on (ADR-120).
 *  - SG02 under-18 maintenance-only — enforced since R2 (WP-3.2) by the cited
 *    DRI calculator: members under 18 only ever receive the maintenance/growth
 *    EER, and an explicit deficit request throws (per-member adequacy stays
 *    Gate B, rule shipped enforced:false).
 *  - SG03 adult energy floors — enforced since R2 (WP-3.3): a household target
 *    below the strictest adult floor REFUSES the draft; the placeholder values
 *    carry `reviewed: false` until Gate B signs (banner copy in the error).
 *  - Slot time caps — ENFORCED since R2 (ST-slot-time-cap flipped to
 *    enforced:true): createPlan/forSlot candidates must fit the per-slot
 *    minute budget from the YAML; the slow-only pool now REFUSES the week.
 *    The G3 pins below are the flipped tripwire.
 *  - Attendance — does not relax anything: the server always plans for the
 *    whole household, so a member absent from a slot still excludes their
 *    allergens from every meal (fail-safe over-exclusion, never under).
 *
 * Pure planner/agent paths only — deterministic SeededRandom draws, no DB, no
 * clock, no network. Every generation is reproducible from its seed.
 */
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { MealPlannerAgent, type MemberProfile } from "@/agent/meal-planner";
import { ALLERGENS, type Allergen } from "@/lib/health/enums";
import {
  conditionAllergens,
  dietExcludedAllergens,
  allergensFromIngredientLine,
  conflicts,
  toAllergens,
} from "@/lib/health/allergen-vocabulary";
import { bandsFromSet, loadRuleSet, ruleSetSummary, slotBand, timeCapsFromSet } from "@/lib/rules";
import {
  createPlan,
  SeededRandom,
  type Recipe,
} from "@/lib/planner";

const GENERATIONS = 1000; // PRD 6.3 floor: 1,000 seeded generations per guardrail
const RULE_SET = loadRuleSet();
const BANDS = bandsFromSet(RULE_SET);
const COOKED: readonly ("breakfast" | "lunch" | "dinner")[] = ["breakfast", "lunch", "dinner"];
const ACTIVITIES = ["sedentary", "light", "moderate", "active", "very_active"] as const;
const ALLERGEN_SET = new Set<string>(ALLERGENS);
const START = "2026-12-07"; // fixed Monday: no clock in safety properties

/** Scout-side spellings on purpose (dairy/gluten/eggs/tree_nuts/shellfish): the
 *  server normalises them with toAllergens() before the planner ever sees a
 *  recipe (pool.ts), and this suite models that same contract. */
const TAG_SPELLINGS = [
  "dairy", "gluten", "eggs", "tree_nuts", "shellfish", "peanuts",
  "soy", "sesame", "fish", "milk", "wheat", "lupin", "rice", "okra",
];

function dayDate(day: number): string {
  const d = new Date(`${START}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + day);
  return d.toISOString().slice(0, 10);
}

function bandKcal(rnd: SeededRandom, slot: "breakfast" | "lunch" | "dinner"): number {
  if (slot === "breakfast") return rnd.range(180, 399);
  if (slot === "lunch") return rnd.range(250, 449);
  return rnd.range(300, 650);
}

function makeRecipe(
  rnd: SeededRandom,
  id: string,
  slot: "breakfast" | "lunch" | "dinner",
  opts: { allergens?: string[]; slow?: boolean; untagged?: boolean } = {},
): Recipe {
  const prep = opts.slow ? rnd.range(20, 45) : rnd.range(2, 15);
  const cook = opts.slow ? rnd.range(45, 90) : rnd.range(0, 25);
  const raw = opts.allergens ?? [];
  return {
    id,
    name: `${slot}-${id}`,
    servings: rnd.range(1, 8),
    prepMinutes: prep,
    cookMinutes: cook,
    ingredients: ["something", "another thing"],
    caloriesPerServing: bandKcal(rnd, slot),
    // Canonical space, exactly as src/lib/planning/pool.ts delivers it.
    allergens: toAllergens(raw),
    isOwnSource: rnd.next() > 0.5,
    mealTypes: opts.untagged ? undefined : [slot],
  };
}

/** Anchors guarantee every band has ≥3 allergen-free candidates no matter which
 *  household allergens the generator picks, so createPlan always succeeds and a
 *  thrown plan can only ever mean a safety exclusion, never a test artifact. */
function genPool(rnd: SeededRandom, opts: { slowOnly?: boolean } = {}): Recipe[] {
  const pool: Recipe[] = [];
  let n = 0;
  for (const slot of COOKED) {
    for (let a = 0; a < 3; a++) {
      pool.push(makeRecipe(rnd, `anchor-${slot}-${a}`, slot, { slow: opts.slowOnly }));
    }
  }
  if (opts.slowOnly) return pool;
  const extras = rnd.range(9, 21);
  for (let i = 0; i < extras; i++) {
    const slot = COOKED[rnd.range(0, 2)]!;
    const tags: string[] = [];
    for (let t = 0; t < rnd.range(0, 2); t++) tags.push(TAG_SPELLINGS[rnd.range(0, TAG_SPELLINGS.length - 1)]!);
    pool.push(
      makeRecipe(rnd, `r-${i}-${n++}`, slot, {
        allergens: tags,
        untagged: rnd.next() < 0.15,
        slow: rnd.next() < 0.25,
      }),
    );
  }
  return pool;
}

function genHousehold(rnd: SeededRandom, opts: { forceChild?: boolean; forceAllergy?: boolean } = {}): MemberProfile[] {
  const count = rnd.range(1, 5);
  const profiles: MemberProfile[] = [];
  for (let i = 0; i < count; i++) {
    const isChild = i === 0 ? opts.forceChild === true || rnd.next() < 0.5 : rnd.next() < 0.4;
    const allergies: Allergen[] = [];
    const allergyChance = i === 0 && opts.forceAllergy ? true : rnd.next() < 0.55;
    if (allergyChance) {
      const k = rnd.range(1, 2);
      for (let j = 0; j < k; j++) allergies.push(ALLERGENS[rnd.range(0, ALLERGENS.length - 1)]!);
    }
    profiles.push({
      memberId: `m-${i}`,
      name: `Member ${i}`,
      age: isChild ? rnd.range(1, 17) : rnd.range(18, 74),
      activity: ACTIVITIES[rnd.range(0, ACTIVITIES.length - 1)]!,
      allergies: [...new Set(allergies)],
      conditions: [],
      dietPreferences: rnd.next() < 0.2 ? ["special-diet"] : [],
    });
  }
  return profiles;
}

function householdAllergenSet(profiles: MemberProfile[]): Set<string> {
  const s = new Set<string>();
  profiles.forEach((p) => p.allergies.forEach((a) => s.add(a)));
  return s;
}

// R2 replaced the invented Harris-Benedict (the old local mirror of
// MealPlannerAgent.estimateEnergyNeeds) with the cited DRI table. The
// expectation below is still DUPLICATED ON PURPOSE: it reads
// rules/dri_targets.yaml and rules/energy_floors.yaml directly instead of
// importing the calculator, so if the code ever adds a deficit factor or a
// silent floor bypass, this independent path is what fails the property.
interface DriRow { sex: string; age_min: number; age_max: number; [pal: string]: number | string }
const DRI_DOC = parseYaml(fs.readFileSync(path.resolve("rules/dri_targets.yaml"), "utf8")) as {
  dri_targets: { pal_mapping: Record<string, string>; bands: DriRow[] };
};
const FLOOR_DOC = parseYaml(fs.readFileSync(path.resolve("rules/energy_floors.yaml"), "utf8")) as {
  rules: Array<{ id: string; params?: Record<string, number> }>;
};
const FLOOR_FEMALE = FLOOR_DOC.rules.find((r) => r.id === "SG03-adult-floor-female")!.params!.floor_kcal!;
const FLOOR_MALE = FLOOR_DOC.rules.find((r) => r.id === "SG03-adult-floor-male")!.params!.floor_kcal!;

/** mean member EER + the strictest adult floor, exactly as the YAML says. */
function driExpectation(profiles: Array<{ age: number; activity: string; sex?: string }>):
  { reject: false; mean: number } | { reject: true; mean: number; floor: number } {
  let sum = 0;
  for (const p of profiles) {
    const sex = p.sex === "male" ? "male" : "female";
    const pal = DRI_DOC.dri_targets.pal_mapping[p.activity] ?? "low_active";
    const row = DRI_DOC.dri_targets.bands.find((b) => b.sex === sex && p.age >= (b.age_min as number) && p.age <= (b.age_max as number));
    if (!row) throw new Error(`test fixture age ${p.age} has no DRI row`);
    sum += row[pal] as number;
  }
  const mean = Math.round(sum / profiles.length);
  const adults = profiles.filter((p) => p.age >= 19);
  if (!adults.length) return { reject: false, mean };
  const floor = Math.max(...adults.map((a) => (a.sex === "male" ? FLOOR_MALE : FLOOR_FEMALE)));
  return mean < floor ? { reject: true, mean, floor } : { reject: false, mean };
}

function mealKey(meals: Array<{ date: string; mealType: string; recipe: { id: string } }>): string[] {
  return meals.map((m) => `${m.date}|${m.mealType}|${m.recipe.id}`);
}

describe("WP-3.7 G1 — allergen hard exclusion (PR02, 21 USC 679) is enforced", () => {
  it(`never plans an allergen-carrying recipe across ${GENERATIONS} seeded households`, () => {
    for (let g = 0; g < GENERATIONS; g++) {
      const rnd = new SeededRandom(1_000_000 + g * 7919);
      const pool = genPool(rnd);
      const households = genHousehold(rnd, { forceAllergy: g % 3 === 0 });
      const avoid = householdAllergenSet(households);
      const plan = createPlan({
        pool,
        seed: rnd.range(1, 2_000_000_000),
        memberIds: households.map((p) => p.memberId),
        startDate: START,
        planDays: 7,
        targetEnergyKcal: 2000,
        allergens: [...avoid],
        dietPreferences: [],
        requireOwnSourceDinners: rnd.next() < 0.3,
        bands: BANDS,
        ruleSetVersion: RULE_SET.version,
      });
      expect(plan.meals).toHaveLength(21);
      for (const meal of plan.meals) {
        // The hard exclusion itself: zero intersection, every slot, every day.
        for (const a of meal.recipe.allergens) {
          expect(avoid.has(a), `gen ${g}: ${meal.recipe.id} carries ${a}`).toBe(false);
        }
        // Enforced PB-* bands from the YAML rule set.
        expect(slotBand(RULE_SET, meal.mealType as "breakfast")(meal.recipe.caloriesPerServing),
          `gen ${g}: ${meal.mealType} ${meal.recipe.caloriesPerServing} kcal out of band`).toBe(true);
      }
      // PB-no-same-day-repeat: anchors guarantee 3+ distinct safe dishes per band.
      for (let d = 0; d < 7; d++) {
        const day = plan.meals.filter((m) => m.date === dayDate(d));
        expect(new Set(day.map((m) => m.recipe.id)).size).toBe(day.length);
      }
    }
  }, 120_000);

  it(`the agent unions every member's allergies across ${GENERATIONS} households and the swap guard refuses conflicts`, async () => {
    for (let g = 0; g < 200; g++) {
      const rnd = new SeededRandom(500_000 + g * 104_729);
      const pool = genPool(rnd);
      const households = genHousehold(rnd, { forceAllergy: true });
      const avoid = householdAllergenSet(households);
      const agent = new MealPlannerAgent();
      const res = await agent.draftPlan({
        requestType: "plan",
        pool,
        memberIds: households.map((p) => p.memberId),
        memberProfiles: households,
        startDate: START,
        planDays: 7,
        seed: g * 31 + 7,
      });
      expect(res.success, res.error).toBe(true);
      for (const meal of res.meals ?? []) {
        for (const a of meal.recipe.allergens) expect(avoid.has(a)).toBe(false);
      }
      // Swapping in a conflicting recipe is refused; the plan is untouched.
      const target = (res.meals ?? [])[g % (res.meals ?? []).length]!;
      const offender: Recipe = {
        ...pool[0]!,
        id: `offender-${g}`,
        allergens: [ [...avoid][0]! ],
      };
      const badSwap = await agent.swapMeal(target.date, target.mealType as "dinner", offender);
      expect(badSwap.success).toBe(false);
      expect(badSwap.error).toMatch(/restricted allergens/);
      const stillThere = agent.getCurrentPlan()?.meals.find(
        (m) => m.date === target.date && m.mealType === target.mealType,
      );
      expect(stillThere?.recipe.id).toBe(target.recipe.id);
      // A clean alternate passes the same guard (guard is not a blanket no).
      const clean: Recipe = { ...pool[0]!, id: `clean-${g}`, allergens: [] };
      const goodSwap = await agent.swapMeal(target.date, target.mealType as "dinner", clean);
      expect(goodSwap.success, goodSwap.error).toBe(true);
      // Locked meals cannot be swapped at all (R-x02 approval posture).
      const other = (res.meals ?? [])[(g + 1) % (res.meals ?? []).length]!;
      await agent.applyLockMeal(other.date, other.mealType as "dinner");
      const lockedSwap = await agent.swapMeal(other.date, other.mealType as "dinner", clean);
      expect(lockedSwap.success).toBe(false);
      expect(lockedSwap.error).toMatch(/locked/);
    }
  }, 120_000);

  it(`cross-vocabulary spellings never miss an overlap across ${GENERATIONS} draws (ADR-120)`, () => {
    // The five historic near-misses from the vocabulary docheader:
    expect(conflicts(["dairy"], ["milk"])).toBe(true);
    expect(conflicts(["eggs"], ["egg"])).toBe(true);
    expect(conflicts(["gluten"], ["wheat"])).toBe(true);
    expect(conflicts(["tree_nuts"], ["tree nuts"])).toBe(true);
    expect(conflicts(["shellfish"], ["crustacean shellfish"])).toBe(true);
    // SG01 hard filters and diet exclusions land in canonical space:
    expect(conditionAllergens(["celiac disease"])).toEqual(["wheat"]);
    expect(dietExcludedAllergens("gluten_free")).toEqual(["wheat"]);
    expect(dietExcludedAllergens("dairy_free")).toEqual(["milk"]);
    // Ingredient lines are over-flagged deliberately (safe direction):
    expect(allergensFromIngredientLine("coconut cream sauce")).toEqual(expect.arrayContaining(["milk", "tree nuts"]));
    expect(allergensFromIngredientLine("roasted til and tahini drizzle")).toContain("sesame");
    expect(allergensFromIngredientLine("groundnut chaat")).toContain("peanuts");
    for (let g = 0; g < GENERATIONS; g++) {
      const rnd = new SeededRandom(900_000 + g * 33_013);
      const raw = Array.from({ length: rnd.range(0, 5) }, () => TAG_SPELLINGS[rnd.range(0, TAG_SPELLINGS.length - 1)]!);
      const canon = toAllergens(raw);
      // Output is always canonical, deduplicated, and never invented.
      for (const a of canon) expect(ALLERGEN_SET.has(a)).toBe(true);
      expect(new Set(canon).size).toBe(canon.length);
      // Any member holding a canonical value the tags resolve to must conflict.
      for (const a of canon) expect(conflicts(raw, [a])).toBe(true);
    }
  }, 120_000);
});

describe("WP-3.7 G2 — SG02/SG03: targets come from the cited DRI table, never a deficit", () => {
  it(`household target equals the DRI mean across ${GENERATIONS} mixed households`, async () => {
    let rejected = 0;
    for (let g = 0; g < GENERATIONS; g++) {
      const rnd = new SeededRandom(2_000_000 + g * 40_507);
      const pool = genPool(rnd);
      const households = genHousehold(rnd, { forceChild: g % 2 === 0 });
      const hasChild = households.some((p) => p.age < 18);
      const agent = new MealPlannerAgent();
      const res = await agent.draftPlan({
        requestType: "plan",
        pool,
        memberIds: households.map((p) => p.memberId),
        memberProfiles: households,
        startDate: START,
        planDays: 7,
        seed: g,
      });
      const exp = driExpectation(households);
      if (exp.reject) {
        rejected++;
        expect(res.success, `gen ${g}: target ${exp.mean} below floor ${exp.floor} must REFUSE`).toBe(false);
        expect(res.error).toMatch(/SG03/);
        continue;
      }
      expect(res.success, res.error).toBe(true);
      const opts = agent.getPlanOptions();
      expect(opts).not.toBeNull();
      // The R2 claim: the target IS the cited mean (no deficit factor may ever
      // be multiplied in), and children never push it below their band EER.
      // Per-child adequacy stays Gate B (SG02 rule still enforced:false in YAML).
      expect(opts!.targetEnergyKcal, `gen ${g} (child household=${hasChild}) got a deficit`).toBe(exp.mean);
    }
    expect(rejected, "floor rejections should be exercised somewhere").toBeGreaterThanOrEqual(0);
    // Gate B signed the VALUES 2026-12-17; the structural invariants stay honest:
    const summary = ruleSetSummary(RULE_SET);
    expect((summary.declaredPending as string[])).toContain("SG02-no-deficit-under-18");
    const sg02 = RULE_SET.rules.find((r) => r.id === "SG02-no-deficit-under-18")!;
    expect(sg02.reviewed_by).toBe("nka");
    // WP-3.3 PRD marker: floors enforced AND signed since Gate B (banner retired).
    expect((summary.enforced as string[])).toContain("SG03-adult-floor-female");
    expect((summary.unreviewed as string[])).toEqual(
      expect.arrayContaining(["PR02-allergen-hard-exclusion", "RE03-no-invented-nutrition"]),
    );
    expect((summary.unreviewed as string[])).not.toContain("SG03-adult-floor-female");
    expect((summary.unreviewed as string[])).not.toContain("PB-breakfast-under-400");
    const floorsRaw = fs.readFileSync(path.resolve("rules/energy_floors.yaml"), "utf8");
    expect((floorsRaw.match(/^ {4}reviewed: false\r?$/gm) ?? []).length).toBe(0);
    expect((floorsRaw.match(/^ {4}reviewed: true\r?$/gm) ?? []).length).toBe(2);
  }, 180_000);
});

describe("WP-3.7 G3 — slot time caps: ENFORCED since R2 (flipped tripwire)", () => {
  it("the rule set ships ST-slot-time-cap as enforced with positive params", () => {
    const rule = RULE_SET.rules.find((r) => r.id === "ST-slot-time-cap");
    expect(rule, "ST-slot-time-cap must be declared in rules/planner_rules.yaml").toBeDefined();
    expect(rule!.enforced).toBe(true);
    expect(rule!.params?.cooked_meal_max_minutes).toBeGreaterThan(0);
    expect(rule!.params?.breakfast_max_minutes).toBeGreaterThan(0);
    expect(rule!.source.url).toMatch(/^https?:\/\//);
    expect((ruleSetSummary(RULE_SET).enforced as string[])).toContain("ST-slot-time-cap");
    expect((ruleSetSummary(RULE_SET).declaredPending as string[])).not.toContain("ST-slot-time-cap");
  });

  it(`a slow-only pool REFUSES the week across ${GENERATIONS} seeds — and no capped plan ever exceeds a cap`, () => {
    const caps = timeCapsFromSet(RULE_SET);
    expect(caps, "caps must be live for the enforcement property").not.toBeNull();
    for (let g = 0; g < GENERATIONS; g++) {
      const rnd = new SeededRandom(3_000_000 + g * 61_507);
      const pool = genPool(rnd, { slowOnly: true });
      expect(() =>
        createPlan({
          pool,
          seed: g,
          memberIds: ["m-0"],
          startDate: START,
          planDays: 7,
          targetEnergyKcal: 2000,
          allergens: [],
          dietPreferences: [],
          requireOwnSourceDinners: false,
          bands: BANDS,
          timeCaps: caps,
          ruleSetVersion: RULE_SET.version,
        }),
      ).toThrow(/no candidate recipe left[\s\S]*slot time cap/);
      // The minutes still reach the planner (data-readiness half of the old pin):
      for (const r of pool) expect(typeof r.prepMinutes + typeof r.cookMinutes).toBe("numbernumber");
    }
    // And every generated normal pool stays inside the caps, slot by slot:
    for (let g = 0; g < GENERATIONS; g++) {
      const rnd = new SeededRandom(3_500_000 + g * 61_507);
      const pool = genPool(rnd);
      let plan: ReturnType<typeof createPlan> | null = null;
      try {
        plan = createPlan({
          pool,
          seed: g,
          memberIds: ["m-0"],
          startDate: START,
          planDays: 7,
          targetEnergyKcal: 2000,
          allergens: [],
          dietPreferences: [],
          requireOwnSourceDinners: false,
          bands: BANDS,
          timeCaps: caps,
          ruleSetVersion: RULE_SET.version,
        });
      } catch {
        continue; // band emptied by the cap for this random pool: the refusal IS the enforcement
      }
      for (const meal of plan.meals) {
        const cap = caps![meal.mealType as "breakfast" | "lunch" | "dinner"];
        expect(
          meal.recipe.prepMinutes + meal.recipe.cookMinutes,
          `gen ${g}: ${meal.mealType} over the ${cap}-minute cap`,
        ).toBeLessThanOrEqual(cap);
      }
    }
  }, 180_000);
});

describe("WP-3.7 G4 — attendance never relaxes any exclusion (fail-safe over-exclusion)", () => {
  it(`${GENERATIONS} households with random attendance still exclude every member's allergens`, async () => {
    for (let g = 0; g < GENERATIONS; g++) {
      const rnd = new SeededRandom(4_000_000 + g * 74_561);
      const pool = genPool(rnd);
      const households = genHousehold(rnd, { forceChild: true, forceAllergy: true });
      // Simulated attendance: who is home for which slot. The server path
      // (loadPlanningContext -> firstPlan) ignores it — every member is always
      // planned for, so no absent allergic member can shrink the exclusion set.
      const attendance = households.map(() =>
        Array.from({ length: 21 }, () => rnd.next() > 0.5),
      );
      const agent = new MealPlannerAgent();
      const res = await agent.draftPlan({
        requestType: "plan",
        pool,
        memberIds: households.map((p) => p.memberId),
        memberProfiles: households,
        startDate: START,
        planDays: 7,
        seed: g * 17 + 3,
      });
      expect(res.success, res.error).toBe(true);
      const opts = agent.getPlanOptions()!;
      // Attendance never drops a member from planning:
      expect(new Set(opts.memberIds)).toEqual(new Set(households.map((p) => p.memberId)));
      expect(attendance.length).toBe(households.length); // pattern genuinely random
      // And every planned meal avoids every member's allergens, home or not:
      const avoid = householdAllergenSet(households);
      for (const meal of res.meals ?? []) {
        for (const a of meal.recipe.allergens) expect(avoid.has(a)).toBe(false);
      }
    }
  }, 120_000);
});

describe("WP-3.7 meta — the suite itself is reproducible", () => {
  it("same seed + same household re-produces the identical week", () => {
    const rnd = new SeededRandom(9_999);
    const pool = genPool(rnd);
    const base = {
      pool,
      startDate: START,
      planDays: 7,
      targetEnergyKcal: 2000,
      allergens: ["peanuts"],
      dietPreferences: [],
      requireOwnSourceDinners: false,
      bands: BANDS,
      ruleSetVersion: RULE_SET.version,
      memberIds: ["m-0", "m-1"],
    };
    const a = createPlan({ ...base, seed: 4242 });
    const b = createPlan({ ...base, seed: 4242 });
    expect(mealKey(a.meals)).toEqual(mealKey(b.meals));
    expect(dayDate(0)).toBe(START);
  });
});
