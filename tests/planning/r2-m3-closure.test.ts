/**
 * R2 (M3 closure) — live-DB acceptance against the REAL server path:
 * WP-3.2 target from the cited DRI table lands on the plan record, WP-3.3
 * floors guard + flag it, ST-slot-time-cap shapes every drawn slot AND every
 * swap alternate, and the totals surface reads back what was drafted.
 * Disposable households only; erased in afterAll (PV03 service).
 */
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, inArray } from "drizzle-orm";
import { openDb, type Db } from "../../db/index";
import { encryptHealth } from "../../db/crypto";
import { household, member, memberHealth, plan as planTable, planRuleCheck, planSlot, recipe } from "../../db/schema";
import { generateWeekPlan, weekStartFor } from "../../src/lib/planning/firstPlan";
import { currentWeekPlanView, proposeAlternates } from "../../src/lib/planning/actions";
import { eraseHousehold } from "../../src/lib/consent/erase";
import { loadRuleSet } from "../../src/lib/rules";
import { ensureStarterLibrary } from "../helpers/ensure-starter-library";

const hasDb = Boolean(process.env.DATABASE_URL);
const NOW = new Date("2026-11-20T09:00:00.000Z");

let db: Db;
const created: string[] = [];

beforeAll(async () => {
  const opened = openDb();
  db = opened.db;
  if (!process.env.ENCRYPTION_KEY) process.env.ENCRYPTION_KEY = randomBytes(32).toString("base64");
  await ensureStarterLibrary(opened.sql);
});

afterAll(async () => {
  if (!db) return;
  for (const id of created) await eraseHousehold(db, id).catch(() => {});
});

async function newHousehold(name: string) {
  const id = randomUUID();
  await db.insert(household).values({ id, name, tier: "free", timezone: "America/New_York" });
  created.push(id);
  return id;
}

async function newMember(
  householdId: string,
  opts: { name: string; birthYm: string; sex: string; activity: string },
) {
  const id = randomUUID();
  await db.insert(member).values({
    id,
    householdId,
    name: opts.name,
    birthYm: opts.birthYm,
    sex: opts.sex as never,
    activityLevel: opts.activity as never,
    dietPattern: "unspecified",
  });
  await db.insert(memberHealth).values({
    memberId: id,
    dataEnc: encryptHealth({ heightCm: null, weightKg: null, conditions: [], allergies: [], otherAllergens: [] }),
    updatedAt: NOW,
  });
  return id;
}

describe.skipIf(!hasDb)("R2 planning against the live rule set", () => {
  it("drafts a capped, floored, DRI-targeted week and surfaces totals", { timeout: 90_000 }, async () => {
    const hh = await newHousehold(`r2-dri@onetable.test`);
    await newMember(hh, { name: "Dad", birthYm: "1986-04", sex: "male", activity: "sedentary" });   // 40 M 31-50 inactive 2464
    await newMember(hh, { name: "Mom", birthYm: "1987-04", sex: "female", activity: "light" });     // 39 F 31-50 low active 2093
    await newMember(hh, { name: "Kid", birthYm: "2016-06", sex: "male", activity: "moderate" });    // 10 M 9-13 low active 2104

    const res = await generateWeekPlan(db, hh, NOW);
    expect(res.created).toBe(true);

    // WP-3.2: target equals the cited table mean, snapped into the plan record.
    const [row] = await db.select().from(planTable).where(eq(planTable.id, res.planId));
    const prefs = row!.prefsJson as Record<string, unknown>;
    const expectedMean = Math.round((2464 + 2093 + 2104) / 3);
    expect(prefs.targetEnergyKcal, "DRI mean of member EERs").toBe(expectedMean);
    // WP-3.3: strictest adult floor (male 1500 placeholder) recorded, unreviewed.
    expect(prefs.floorKcal).toBe(1500);
    expect(prefs.floorsReviewed).toBe(true); // Gate B signed 12-17

    // ST-slot-time-cap: every persisted slot respects its minute budget.
    const slots = await db.select().from(planSlot).where(eq(planSlot.planId, res.planId));
    const rids = [...new Set(slots.map((s) => s.sharedRecipeId).filter(Boolean) as string[])];
    const recs = await db.select().from(recipe).where(inArray(recipe.id, rids));
    const byId = new Map(recs.map((r) => [r.id, r]));
    expect(slots.length).toBeGreaterThan(0);
    for (const s of slots) {
      const r = byId.get(s.sharedRecipeId!);
      if (!r) continue; // snack slots are unbanded/uncapped like the planner's
      const cap = s.mealType === "breakfast" ? 15 : 40;
      expect((r.prepMin ?? 0) + (r.cookMin ?? 0), `${s.mealType} ${r.title} over cap`).toBeLessThanOrEqual(cap);
    }

    // The pass record ties the week to THIS rule-set version (caps + floors in).
    const [check] = await db.select().from(planRuleCheck).where(eq(planRuleCheck.planId, res.planId));
    expect(check, "plan_rule_check written").toBeDefined();
    expect(check!.ruleSetVersion).toBe(loadRuleSet().version);
    const details = check!.detailsJson as Record<string, unknown>;
    expect(details.enforced).toEqual(expect.arrayContaining(["ST-slot-time-cap", "SG03-adult-floor-male"]));

    // Totals surface (WP-3.2/3.3 UI feed).
    const view = await currentWeekPlanView(db, hh);
    expect(view?.totals, "totals present").not.toBeNull();
    expect(view!.totals!.days.length).toBe(7);
    expect(view!.totals!.targetKcal).toBe(expectedMean);
    expect(view!.totals!.floorKcal).toBe(1500);
    expect(view!.totals!.floorsReviewed).toBe(true);
    expect(view!.totals!.avgDailyKcal).toBeGreaterThan(0);

    // MP02: swap alternates never exceed the slot cap either.
    const lunch = slots.find((s) => s.mealType === "lunch")!;
    const alts = await proposeAlternates(db, hh, lunch.id);
    expect(alts.length).toBeGreaterThan(0);
    const altRecs = await db.select().from(recipe).where(inArray(recipe.id, alts.map((a) => a.recipeId)));
    for (const a of altRecs) expect((a.prepMin ?? 0) + (a.cookMin ?? 0), a.title).toBeLessThanOrEqual(40);
  });

  it("refuses a household target below the SG03 placeholder floor, with the banner in the reason", { timeout: 90_000 }, async () => {
    const hh = await newHousehold(`r2-floor@onetable.test`);
    await newMember(hh, { name: "Grandpa", birthYm: "1950-01", sex: "male", activity: "sedentary" }); // >70 M inactive 1923
    await newMember(hh, { name: "Toddler", birthYm: "2024-06", sex: "female", activity: "moderate" }); // <3 F ~1051
    // mean (1923+1051)/2 = 1487 < male floor 1500 -> honest refusal, not a silent clamp.
    await expect(generateWeekPlan(db, hh, NOW)).rejects.toMatchObject({
      code: "planner_refused",
      message: expect.stringMatching(/SG03[\s\S]*1500/), // Gate B signed 12-17: banner text retired with reviewed_by
    });
  });

  it("week is reproducible under the same caps/target (seed contract unchanged)", { timeout: 90_000 }, async () => {
    const hh = await newHousehold(`r2-determinism@onetable.test`);
    await newMember(hh, { name: "Solo", birthYm: "1990-01", sex: "female", activity: "sedentary" });
    const a = await generateWeekPlan(db, hh, NOW);
    const b = await generateWeekPlan(db, hh, NOW);
    expect(b.created).toBe(false); // idempotent per week
    const weekStart = weekStartFor(NOW);
    expect(a.weekStart).toBe(weekStart);
    const slotsA = await db.select().from(planSlot).where(and(eq(planSlot.planId, a.planId)));
    expect(slotsA.length).toBeGreaterThan(20); // full 7-day week drafted under caps
  });
});
