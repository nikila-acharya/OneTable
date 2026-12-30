/**
 * WP-7.1 — pre-signup sample week (PRD 5.7, journey stage 1).
 *
 * A visitor pastes up to 3 recipe links and sees a demo week built from them
 * plus the starter library. Contract to hold, in code order:
 *  - NOTHING is stored. No DB write happens on any path: links are fetched and
 *    parsed in memory, the planner is the pure production engine, and the
 *    starter rows are read-only. "Nothing stored after the session" is
 *    satisfied by construction, not by cleanup.
 *  - NO health data is collected. The demo plans for one fixed, neutral adult
 *    profile ("the sample household") — the visitor is never asked about
 *    members, ages, allergies or conditions, and the planner's allergen/floor
 *    maths run against that constant, not visitor input.
 *  - The agent runs REDUCED: this is read-only tools (the fetcher + schema.org
 *    parser) plus the planner. No LLM agent, no registry tools, no approval
 *    cards — there is no household to approve anything.
 *  - Honest outcomes per link: robots/social/network skips carry the fetcher's
 *    own plain-words message; a page whose source states no calorie figure is
 *    reported as unbanded and EXCLUDED from planning rather than given an
 *    invented number (PRD 13.2).
 *  - The week is produced by the same MealPlannerAgent.createPlan pipeline the
 *    product uses, under the same RD-signed rule set (Gate B, #102): signed
 *    bands, signed time caps, no learned weights (a new household has none).
 */
import { MealPlannerAgent, type MemberProfile } from "@/agent/meal-planner";
import type { FetchOutcome } from "@/lib/intake/fetcher";
import type { Recipe } from "@/lib/planner";
import { weekStartFor } from "@/lib/planning/firstPlan";
import { bandsFromSet, loadRuleSet, timeCapsFromSet } from "@/lib/rules";
import { computeHouseholdTarget } from "@/lib/nutrition/targets";
import { allergensFromIngredientLine } from "@/lib/health/allergen-vocabulary";
import { parseSchemaOrgRecipe } from "@/lib/recipes/schema-org";
import { isWebUrl } from "@/lib/recipes/import";

export const SAMPLE_MAX_LINKS = 3;

/** The one fixed profile the demo plans for. Not visitor data — see header. */
export const SAMPLE_PROFILE: MemberProfile = {
  memberId: "sample-guest",
  name: "Sample household",
  age: 35,
  sex: "unspecified",
  activity: "moderate",
  allergies: [],
  conditions: [],
  dietPreferences: [],
};

export type SampleLinkOutcome =
  | { url: string; status: "included"; title: string; kcalPerServing: number; author: string | null; inWeek: boolean }
  | { url: string; status: "skipped"; reason: string }
  | { url: string; status: "unbanded"; title: string; reason: string };

export type SampleWeekResult =
  | {
      ok: true;
      weekStart: string;
      seed: number;
      ruleSetVersion: string;
      floorsReviewed: boolean;
      rationale: string;
      meals: Array<{
        date: string;
        mealType: "breakfast" | "lunch" | "dinner" | "snack";
        recipe: { id: string; name: string; caloriesPerServing: number; allergens: string[]; isOwnSource: boolean };
        locked: boolean;
      }>;
      links: SampleLinkOutcome[];
    }
  | { ok: false; error: SampleWeekError; detail?: string; links: SampleLinkOutcome[] };

export type SampleWeekError =
  | "too_many_links"
  | "invalid_seed"
  | "no_starter_library"
  | "rules_unavailable"
  | "planner_refused";

/**
 * Slot tag for a pasted link. The planner prefers source-tagged candidates per
 * band and only lets untagged recipes fill bands with no tagged ones
 * (ADR-124), so an untagged pasted link would rarely appear next to a fully
 * tagged starter library — and the promise of §5.7 is a week built FROM them.
 * The page's own `recipeCategory` decides where it honestly can; everything
 * else goes to dinner, the slot the journey sells. Combined with the 2x draw
 * weight in buildSampleWeek (the planner's own documented reorder lever), a
 * pasted dish reliably shows up without ever overriding a hard rule.
 */
export function mealTypeForLink(category: string[]): "breakfast" | "lunch" | "dinner" {
  const c = category.join(" ").toLowerCase();
  if (/\b(breakfast|brunch)\b/.test(c)) return "breakfast";
  if (/\blunch\b/.test(c)) return "lunch";
  return "dinner";
}

export interface SampleWeekDeps {
  /** Same fetcher the household import uses: robots + rate limit + social guard. */
  fetchPage: (url: string) => Promise<FetchOutcome>;
  /** Read-only starter-library rows as planner recipes (sample/starter-pool.ts). */
  loadStarterPool: () => Promise<Recipe[]>;
  now: () => Date;
  randomSeed: () => number;
}

function toSampleRecipe(
  link: {
    title: string;
    ingredients: string[];
    prep: number;
    cook: number;
    kcal: number;
    servings: number;
    mealType: "breakfast" | "lunch" | "dinner";
  },
  index: number,
): Recipe {
  // Allergen labels come from the same ingredient-line vocabulary the importer
  // uses, so the demo shows the same "contains gluten" truthfulness; with the
  // fixed empty-allergen profile they never filter, only display.
  return {
    id: `sample-link-${index}`,
    name: link.title,
    servings: link.servings,
    prepMinutes: link.prep,
    cookMinutes: link.cook,
    ingredients: link.ingredients,
    caloriesPerServing: link.kcal,
    allergens: [...new Set(link.ingredients.flatMap((line) => allergensFromIngredientLine(line)))],
    isOwnSource: true,
    mealTypes: [link.mealType],
  };
}

function servingsFromYield(yieldText: string | null, fallback: number): number {
  const m = yieldText ? /(\d+)/.exec(yieldText) : null;
  const n = m ? Number(m[1]) : NaN;
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export async function buildSampleWeek(
  input: { urls: unknown; seed?: unknown },
  deps: SampleWeekDeps,
): Promise<SampleWeekResult> {
  const raw = Array.isArray(input.urls) ? input.urls : [];
  if (raw.length > SAMPLE_MAX_LINKS) {
    return { ok: false, error: "too_many_links", detail: `up to ${SAMPLE_MAX_LINKS} links`, links: [] };
  }
  if (input.seed !== undefined && (typeof input.seed !== "number" || !Number.isInteger(input.seed) || input.seed < 0 || input.seed > 2147483646)) {
    return { ok: false, error: "invalid_seed", links: [] };
  }

  const links: SampleLinkOutcome[] = [];
  const imported: Recipe[] = [];
  const importedIds = new Map<string, string>();
  const seen = new Set<string>();
  let n = 0;
  for (const item of raw) {
    if (typeof item !== "string" || item.length > 2048 || !isWebUrl(item)) {
      links.push({ url: typeof item === "string" ? item.slice(0, 200) : String(item), status: "skipped", reason: "That is not a web address we can read." });
      continue;
    }
    if (seen.has(item)) continue; // the same page twice would be one dish planned twice
    seen.add(item);
    const page = await deps.fetchPage(item);
    if (page.status !== "ok") {
      links.push({ url: item, status: "skipped", reason: page.message });
      continue;
    }
    const parsed = parseSchemaOrgRecipe(page.body, page.url);
    if (!parsed.ok) {
      links.push({ url: item, status: "skipped", reason: "We found no recipe data this page publishes. In a real household this link would go to a review form instead." });
      continue;
    }
    const r = parsed.recipe;
    if (r.kcalPerServing === null) {
      links.push({
        url: item,
        status: "unbanded",
        title: r.title,
        reason: "The source does not state calories per serving, so this dish has no invented number and is not planned.",
      });
      continue;
    }
    imported.push(
      toSampleRecipe(
        {
          title: r.title,
          ingredients: r.ingredients,
          prep: r.prepMinutes ?? 0,
          cook: r.cookMinutes ?? 0,
          kcal: r.kcalPerServing,
          servings: servingsFromYield(r.yieldText, 4),
          mealType: mealTypeForLink(r.category),
        },
        n,
      ),
    );
    importedIds.set(item, `sample-link-${n}`);
    n++;
    links.push({ url: item, status: "included", title: r.title, kcalPerServing: r.kcalPerServing, author: r.author, inWeek: false });
  }

  const starter = await deps.loadStarterPool();
  if (starter.length === 0) {
    // Should be impossible: migration 0008 ships the library everywhere the
    // schema exists. Say so honestly instead of planning from nothing.
    return { ok: false, error: "no_starter_library", links };
  }

  let ruleSet;
  try {
    ruleSet = loadRuleSet();
  } catch (e) {
    return { ok: false, error: "rules_unavailable", detail: e instanceof Error ? e.message : String(e), links };
  }

  const seed = typeof input.seed === "number" ? input.seed : deps.randomSeed();
  // Demo "your links lead the week": the planner's documented weight lever
  // (reorders survivors of the hard filters, never admits an ineligible dish —
  // same contract the learner uses, values in the 0.5-2x range). Nothing is
  // persisted; this map lives for exactly one in-memory draw.
  const weights: Record<string, number> = {};
  for (const r of imported) weights[r.id] = 2;
  const agent = new MealPlannerAgent();
  const response = await agent.draftPlan({
    requestType: "plan",
    pool: [...imported, ...starter],
    memberIds: [SAMPLE_PROFILE.memberId],
    memberProfiles: [SAMPLE_PROFILE],
    startDate: weekStartFor(deps.now()),
    planDays: 7,
    seed,
    bands: bandsFromSet(ruleSet),
    timeCaps: timeCapsFromSet(ruleSet),
    weights,
    ruleSetVersion: ruleSet.version,
  });

  if (!response.success || !response.meals) {
    return { ok: false, error: "planner_refused", detail: response.error ?? "the planner refused this pool", links };
  }

  // "included" must answer the visitor's real question — did MY dish make the
  // week — not just "did it survive parsing". Bands/caps can still leave a
  // source-declared breakfast out of a <15-minute breakfast band; say so.
  const planned = new Set(response.meals.map((m) => m.recipe.id));
  for (const l of links) {
    if (l.status === "included") l.inWeek = planned.has(importedIds.get(l.url) ?? "");
  }

  // Report the ACTUAL review state from the same calculator the product uses
  // (it reads the signed rule set), never a hard-coded claim.
  let floorsReviewed = true;
  try {
    floorsReviewed = computeHouseholdTarget([
      { memberId: SAMPLE_PROFILE.memberId, age: SAMPLE_PROFILE.age, sex: SAMPLE_PROFILE.sex ?? "unspecified", activity: SAMPLE_PROFILE.activity },
    ]).floorsReviewed;
  } catch {
    // target computation already ran inside draftPlan; if this second read
    // fails, the default above errs toward showing the unreviewed banner.
    floorsReviewed = false;
  }
  return {
    ok: true,
    weekStart: weekStartFor(deps.now()),
    seed,
    ruleSetVersion: ruleSet.version,
    floorsReviewed,
    rationale: response.rationale ?? "",
    meals: response.meals,
    links,
  };
}
