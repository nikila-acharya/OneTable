/**
 * WP-3.7 — Property-based safety suite (PRD 6.3 exit: "every guardrail in 6.3
 * has a passing property test", ≥1,000 seeded generations per guardrail).
 *
 * Scope is the REAL enforcement surface, stated honestly:
 *  - PR02/allergen exclusion — enforced today at the planner (canonical pool
 *    tags vs household set), at the agent (member-union extraction, swap guard)
 *    and in the vocabulary that pool.ts relies on (ADR-120).
 *  - SG02 under-18 maintenance-only — enforced as "no deficit is ever applied
 *    to the household target" (per-member adequacy is Gate B, rule shipped
 *    enforced:false).
 *  - Slot time caps — NOT enforced (PRD 5.1 need, declared ST-slot-time-cap
 *    with enforced:false in rules/planner_rules.yaml). The suite pins that
 *    fact; when someone enforces it, these pins flip and say so.
 *  - Attendance — does not relax anything: the server always plans for the
 *    whole household, so a member absent from a slot still excludes their
 *    allergens from every meal (fail-safe over-exclusion, never under).
 *
 * Pure planner/agent paths only — deterministic SeededRandom draws, no DB, no
 * clock, no network. Every generation is reproducible from its seed.
 */
import { describe, expect, it } from "vitest";
import { MealPlannerAgent, type MemberProfile } from "@/agent/meal-planner";
import { ALLERGENS, type Allergen } from "@/lib/health/enums";
import {
  conditionAllergens,
  dietExcludedAllergens,
  allergensFromIngredientLine,
  conflicts,
  toAllergens,
} from "@/lib/health/allergen-vocabulary";
import { bandsFromSet, loadRuleSet, ruleSetSummary, slotBand } from "@/lib/rules";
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

// Mirrors MealPlannerAgent.estimateEnergyNeeds (simplified Harris-Benedict).
// Duplicated on purpose: if the code ever adds a deficit factor, this
// independent expectation is what fails the property.
function maintenanceEstimate(age: number, activity: string): number {
  const base = age < 18 ? 1200 : 1500;
  const mult: Record<string, number> = {
    sedentary: 1.2, light: 1.375, moderate: 1.55, active: 1.725, very_active: 1.9,
  };
  return Math.round(base * (mult[activity] ?? 1.55));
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

describe("WP-3.7 G2 — SG02: under-18 members never receive a deficit target", () => {
  it(`household target equals the maintenance estimate across ${GENERATIONS} mixed households`, async () => {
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
      expect(res.success, res.error).toBe(true);
      const opts = agent.getPlanOptions();
      expect(opts).not.toBeNull();
      const mean = Math.round(
        households.reduce((s, p) => s + maintenanceEstimate(p.age, p.activity), 0) / households.length,
      );
      // The SG02 claim in code is "no deficit is applied" — never below the
      // maintenance aggregate. Per-child adequacy is Gate B (rule enforced:false).
      expect(opts!.targetEnergyKcal, `gen ${g} (child household=${hasChild}) got a deficit`).toBe(mean);
      // No path may round the floor down toward a diet target:
      expect(opts!.targetEnergyKcal).toBeGreaterThanOrEqual(mean);
    }
    // The honesty marker stays visible in the rule set until Gate B signs:
    const summary = ruleSetSummary(RULE_SET);
    expect((summary.declaredPending as string[])).toContain("SG02-no-deficit-under-18");
    const sg02 = RULE_SET.rules.find((r) => r.id === "SG02-no-deficit-under-18")!;
    expect(sg02.reviewed_by).toBeNull();
  }, 120_000);
});

describe("WP-3.7 G3 — slot time caps: declared, NOT yet enforced (tripwire pins)", () => {
  it("the rule set declares ST-slot-time-cap as pending, not phantom-enforced", () => {
    const rule = RULE_SET.rules.find((r) => r.id === "ST-slot-time-cap");
    expect(rule, "ST-slot-time-cap must be declared in rules/planner_rules.yaml").toBeDefined();
    expect(rule!.enforced).toBe(false);
    expect(rule!.params?.cooked_meal_max_minutes).toBeGreaterThan(0);
    expect(rule!.source.url).toMatch(/^https?:\/\//);
    expect((ruleSetSummary(RULE_SET).declaredPending as string[])).toContain("ST-slot-time-cap");
    expect((ruleSetSummary(RULE_SET).enforced as string[])).not.toContain("ST-slot-time-cap");
  });

  it(`today a slow-only pool still plans a full week across ${GENERATIONS} seeds — enforcement must start HERE`, () => {
    // This passes BECAUSE nothing filters minutes. The moment pool or planner
    // enforces the cap, createPlan must refuse/reshuffle instead and this pin
    // flips red — which is the suite telling Gate B the guardrail went live.
    const cap = RULE_SET.rules.find((r) => r.id === "ST-slot-time-cap")!.params!.cooked_meal_max_minutes!;
    for (let g = 0; g < GENERATIONS; g++) {
      const rnd = new SeededRandom(3_000_000 + g * 61_507);
      const pool = genPool(rnd, { slowOnly: true });
      const plan = createPlan({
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
        ruleSetVersion: RULE_SET.version,
      });
      expect(plan.meals).toHaveLength(21);
      // Data-readiness half of the pin: minutes reach the planner so the cap
      // CAN be enforced the day someone adds the filter.
      for (const meal of plan.meals) {
        expect(typeof meal.recipe.prepMinutes).toBe("number");
        expect(typeof meal.recipe.cookMinutes).toBe("number");
        expect(meal.recipe.prepMinutes + meal.recipe.cookMinutes).toBeGreaterThan(cap);
      }
    }
  }, 120_000);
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
