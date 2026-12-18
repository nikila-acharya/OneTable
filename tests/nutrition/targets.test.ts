/**
 * R2 / WP-3.2 + WP-3.3 acceptance tests (tests-as-AC).
 * Pure unit: no DB, no network. The numbers here are transcribed from
 * rules/dri_targets.yaml (NASEM 2023 Appendix M, U.S. normal weight) — pinned
 * in BOTH directions so neither code nor data can drift silently (PRD 6.2).
 */
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  computeHouseholdTarget,
  computeMemberTarget,
  DeficitUnder18Error,
  EnergyFloorError,
  FLOOR_BANNER_COPY,
  loadDriTargets,
  resetDriTargetsCache,
} from "@/lib/nutrition/targets";
import { floorsFromSet, loadRuleSet, RuleError, timeCapsFromSet } from "@/lib/rules";
import { createPlan, type Recipe } from "@/lib/planner";

describe("WP-3.2 DRI target calculator (cited data, not code)", () => {
  it("adult values match the shipped NASEM 2023 table (spot matrix)", () => {
    const t = (age: number, sex: string, activity: string) =>
      computeMemberTarget({ memberId: "x", age, sex, activity }).kcal;
    // U.S. normal weight, male rows:
    expect(t(25, "male", "sedentary")).toBe(2593);
    expect(t(25, "male", "light")).toBe(2796);    // -> Low Active
    expect(t(25, "male", "moderate")).toBe(2796); // moderate maps to Low Active [Gate B row]
    expect(t(40, "male", "active")).toBe(2848);
    expect(t(60, "male", "very_active")).toBe(2887);
    expect(t(80, "male", "sedentary")).toBe(1923);
    // female rows:
    expect(t(25, "female", "sedentary")).toBe(2015);
    expect(t(40, "female", "active")).toBe(2230);
    expect(t(60, "female", "very_active")).toBe(2298);
    expect(t(80, "female", "sedentary")).toBe(1565);
  });

  it("child values use the maintenance/growth EER bands (SG02 basis)", () => {
    expect(computeMemberTarget({ memberId: "c", age: 10, sex: "male", activity: "light" }).kcal).toBe(2104);
    expect(computeMemberTarget({ memberId: "c", age: 10, sex: "female", activity: "sedentary" }).kcal).toBe(1712);
    expect(computeMemberTarget({ memberId: "c", age: 16, sex: "male", activity: "very_active" }).kcal).toBe(3496);
    // under-3 approximated by the published age-3 row [marked Proposed -> Gate B]:
    expect(computeMemberTarget({ memberId: "c", age: 2, sex: "female", activity: "sedentary" }).kcal).toBe(1031);
  });

  it("sex other/unspecified falls back to the conservative (lower) female column", () => {
    for (const sex of ["other", "unspecified", ""]) {
      const x = computeMemberTarget({ memberId: "s", age: 30, sex, activity: "sedentary" });
      expect(x.kcal).toBe(2015);
    }
  });

  it("an activity the YAML never mapped refuses instead of guessing", () => {
    expect(() => computeMemberTarget({ memberId: "z", age: 30, sex: "male", activity: "marathoner" }))
      .toThrow(/pal_unmapped|no pal_mapping entry/);
  });

  it("the data block carries its citation and agrees with the rules envelope", () => {
    const data = loadDriTargets();
    expect(data.source.url).toMatch(/^https:\/\//);
    expect(data.source.name).toMatch(/NASEM|2023/);
    const set = loadRuleSet();
    const rule = set.rules.find((r) => r.id === "DR01-dri-energy-targets");
    expect(rule, "DR01 must ship alongside the table (CI source gate)").toBeDefined();
    expect(rule!.source.url).toBe(data.source.url);
    expect(rule!.reviewed_by).toBe("nka"); // Gate B SIGNED 2026-12-17 (owner RD sheet; flips only follow signed verdicts)
  });
});

describe("SG02 — the calculator raises an error if asked for a deficit under 18 (PRD AC)", () => {
  it("deficit + child throws DeficitUnder18Error naming the member", () => {
    expect(() =>
      computeHouseholdTarget(
        [
          { memberId: "m1", age: 40, sex: "male", activity: "sedentary" },
          { memberId: "kid", age: 9, sex: "female", activity: "light" },
        ],
        { deficitKcal: 300 },
      ),
    ).toThrowError(DeficitUnder18Error);
    try {
      computeHouseholdTarget([{ memberId: "kid", age: 9, sex: "male", activity: "light" }], { deficitKcal: 1 });
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(DeficitUnder18Error);
      expect((e as DeficitUnder18Error).code).toBe("member_deficit_under_18");
      expect((e as DeficitUnder18Error).memberId).toBe("kid");
    }
  });

  it("adults may hold a deficit — until it would break the SG03 floor", () => {
    const ok = computeHouseholdTarget(
      [{ memberId: "m", age: 40, sex: "male", activity: "sedentary" }],
      { deficitKcal: 200 },
    );
    expect(ok.targetKcal).toBe(2464 - 200);
    expect(() =>
      computeHouseholdTarget(
        [{ memberId: "m", age: 40, sex: "male", activity: "sedentary" }],
        { deficitKcal: 1500 }, // 2964 -> 964 < 1500 male floor placeholder
      ),
    ).toThrowError(EnergyFloorError);
  });
});

describe("SG03 — adult energy floors enforced, placeholders marked (PRD 5.4)", () => {
  it("floors load from the YAML: 1200/1500, enforced, Gate B signed -> no banner flag", () => {
    const floors = floorsFromSet(loadRuleSet());
    expect(floors).not.toBeNull();
    expect(floors!.female).toBe(1200);
    expect(floors!.male).toBe(1500);
    expect(floors!.reviewed).toBe(true); // nka, 2026-12-17 — banner copy retired
  });

  it("a household target below the strictest adult floor REFUSES", () => {
    // toddler + 71+ sedentary man: mean (1031+1923)/2=1477 < male floor 1500.
    try {
      computeHouseholdTarget([
        { memberId: "kid", age: 2, sex: "female", activity: "sedentary" },
        { memberId: "gf", age: 75, sex: "male", activity: "sedentary" },
      ]);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(EnergyFloorError);
      expect((e as EnergyFloorError).floorKcal).toBe(1500);
      expect((e as EnergyFloorError).proposedTarget).toBe(1477);
      expect((e as Error).message).not.toContain(FLOOR_BANNER_COPY); // signed floors: refuse WITHOUT the placeholder banner
    }
  });

  it("child-only households carry no adult floor (maintenance EERs stand)", () => {
    const r = computeHouseholdTarget([
      { memberId: "a", age: 6, sex: "male", activity: "light" },
      { memberId: "b", age: 10, sex: "female", activity: "sedentary" },
    ]);
    expect(r.floorKcal).toBeNull();
    expect(r.targetKcal).toBe(Math.round((1506 + 1712) / 2));
  });

  it("an unenforced floors file switches the guard off (rule data is truth)", () => {
    const dir = mkdtempSync(join(tmpdir(), "ot-floors-"));
    writeFileSync(join(dir, "planner_rules.yaml"), shimPlannerRules());
    writeFileSync(
      join(dir, "energy_floors.yaml"),
      "rules:\n" +
        ["female", "male"].map((sx) =>
          `  - id: SG03-adult-floor-${sx}\n    description: probe\n    type: hard\n    params: { floor_kcal: 1000 }\n    enforced: false\n    reviewed: false\n    source: { name: probe, url: https://e.test }\n    reviewed_by: null\n    reviewed_on: null\n`).join(""),
    );
    const set = loadRuleSet(dir);
    expect(floorsFromSet(set)).toBeNull();
    rmSync(dir, { recursive: true, force: true });
  });
});

/** minimal valid rules dir for the floor switch-off probe (bands must stay
 * enforced for loadRuleSet users; only floors flip here). */
function shimPlannerRules(): string {
  const set = loadRuleSet();
  return "rules:\n" + set.rules
    .filter((r) => !r.id.startsWith("SG03"))
    .map((r) =>
      `  - id: ${r.id}\n    description: ${JSON.stringify(r.description)}\n    type: ${r.type}\n    params: ${JSON.stringify(r.params ?? {})}\n    enforced: ${r.enforced}\n    source: { name: ${JSON.stringify(r.source.name)}, url: ${r.source.url} }\n    reviewed_by: null\n    reviewed_on: null\n`,
    )
    .join("");
}

describe("ST-slot-time-cap — loader + createPlan filter (enforced in R2)", () => {
  it("caps come from the YAML params: breakfast 15, cooked 40", () => {
    expect(timeCapsFromSet(loadRuleSet())).toEqual({ breakfast: 15, lunch: 40, dinner: 40 });
  });

  it("a set that dropped the cap rule is refused outright", () => {
    const dir = mkdtempSync(join(tmpdir(), "ot-caps-"));
    writeFileSync(join(dir, "a.yaml"), "rules:\n  - id: PB-breakfast-x\n    description: probe\n    type: hard\n    applies_to: { slot: breakfast }\n    params: { max_exclusive: 400 }\n    enforced: true\n    source: { name: probe, url: https://e.test }\n    reviewed_by: null\n    reviewed_on: null\n");
    expect(() => timeCapsFromSet(loadRuleSet(dir))).toThrow(RuleError);
    rmSync(dir, { recursive: true, force: true });
  });

  const recipe = (id: string, slot: "breakfast" | "lunch" | "dinner", kcal: number, minutes: number): Recipe => ({
    id, name: id, servings: 2, prepMinutes: Math.floor(minutes / 2), cookMinutes: minutes - Math.floor(minutes / 2),
    ingredients: [], caloriesPerServing: kcal, allergens: [], isOwnSource: false, mealTypes: [slot],
  });
  const base = {
    seed: 7, memberIds: ["m"], startDate: "2026-12-07", planDays: 7, targetEnergyKcal: 2000,
    allergens: [], dietPreferences: [], requireOwnSourceDinners: false,
    bands: { breakfast: { max_exclusive: 400 }, lunch: { min_inclusive: 250, max_exclusive: 450 }, dinner: { min_inclusive: 300 } },
  };

  it("createPlan hard-filters by minutes: only in-cap candidates are ever drawn", () => {
    const pool = [
      recipe("fast-b", "breakfast", 300, 12), recipe("slow-b", "breakfast", 250, 30),
      recipe("fast-l", "lunch", 350, 20), recipe("slow-l", "lunch", 350, 55),
      recipe("fast-d", "dinner", 400, 35), recipe("slow-d", "dinner", 310, 60),
    ];
    const plan = createPlan({ ...base, pool, timeCaps: { breakfast: 15, lunch: 40, dinner: 40 } });
    const ids = new Set(plan.meals.map((m) => m.recipe.id));
    expect(ids.has("slow-b")).toBe(false);
    expect(ids.has("slow-l")).toBe(false);
    expect(ids.has("slow-d")).toBe(false);
    const caps = { breakfast: 15, lunch: 40, dinner: 40 } as Record<string, number>;
    for (const m of plan.meals) {
      expect(m.recipe.prepMinutes + m.recipe.cookMinutes).toBeLessThanOrEqual(caps[m.mealType]!);
    }
  });

  it("a band emptied by the cap REFUSES the week and names the cap", () => {
    // Only a lunch-band kcal exists and it exceeds the cap; the other dishes
    // are outside the 250-449 band so the per-band fallback cannot rescue it.
    const pool = [recipe("fast-b", "breakfast", 200, 10), recipe("slow-l", "lunch", 350, 55), recipe("fast-d", "dinner", 450, 30)];
    expect(() => createPlan({ ...base, pool, timeCaps: { breakfast: 15, lunch: 40, dinner: 40 } }))
      .toThrow(/lunch \(slot time cap: lunch ≤40min\)/);
  });

  it("caps:null / absent = no minute filter (declared-but-off stays honest)", () => {
    const pool = [recipe("slow-b", "breakfast", 300, 40), recipe("fast-l", "lunch", 350, 20), recipe("fast-d", "dinner", 400, 30)];
    const plan = createPlan({ ...base, pool, timeCaps: null });
    expect(plan.meals.some((m) => m.mealType === "breakfast" && m.recipe.id === "slow-b")).toBe(true);
  });
});

describe("resetDriTargetsCache keeps the loader testable", () => {
  it("round-trips", () => {
    resetDriTargetsCache();
    expect(loadDriTargets().bands.length).toBe(16);
  });
});
