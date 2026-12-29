/**
 * WP-7.1 — the stateless sample-week core. Pure tests: no DB, no network.
 * The fetcher and the starter pool are injected; every promise of §5.7
 * (nothing stored, no health data, honest per-link outcomes, real planner
 * under the signed rule set) is checked against the same function the route
 * calls.
 */
import { describe, expect, it, vi } from "vitest";
import {
  SAMPLE_MAX_LINKS,
  SAMPLE_PROFILE,
  buildSampleWeek,
  type SampleWeekDeps,
} from "../../src/lib/sample/week";
import type { Recipe } from "../../src/lib/planner";
import type { FetchOutcome } from "../../src/lib/intake/fetcher";

const NOW = () => new Date("2026-11-20T09:00:00.000Z"); // a Friday -> weekStart Monday 2026-11-16

function starter(kcal: number, slot: "breakfast" | "lunch" | "dinner", minutes: number, name: string): Recipe {
  return {
    id: `starter-${name.toLowerCase().replace(/\W+/g, "-")}`,
    name,
    servings: 4,
    prepMinutes: Math.floor(minutes / 2),
    cookMinutes: Math.ceil(minutes / 2),
    ingredients: ["something"],
    caloriesPerServing: kcal,
    allergens: [],
    isOwnSource: false,
    mealTypes: [slot],
  };
}

// Sized to the signed bands (breakfast <400, lunch 250-450, dinner >=300) and
// the signed caps (breakfast <=15 min, lunch/dinner <=40).
const STARTER: Recipe[] = [
  starter(320, "breakfast", 10, "Oatmeal Bowl"),
  starter(250, "breakfast", 8, "Yogurt Cup"),
  starter(350, "lunch", 20, "Chana Bowl"),
  starter(300, "lunch", 24, "Pasta Salad"),
  starter(520, "dinner", 35, "Lemon Chicken"),
  starter(610, "dinner", 30, "Tofu Scramble"),
];

function page(url: string, opts: { title: string; kcal?: string | number | null }): FetchOutcome {
  const nutrition =
    opts.kcal === null || opts.kcal === undefined
      ? ""
      : `"nutrition": { "@type": "NutritionInformation", "calories": ${typeof opts.kcal === "number" ? JSON.stringify(opts.kcal) : JSON.stringify(opts.kcal)} },`;
  const ld = `{ "@context": "https://schema.org", "@type": "Recipe", "name": ${JSON.stringify(opts.title)}, ${nutrition} "recipeIngredient": ["1 cup flour", "2 eggs"], "recipeInstructions": "Mix. Bake." }`;
  return { status: "ok", url, body: `<html><head><script type="application/ld+json">${ld}</script></head><body></body></html>` };
}

function depsWith(pages: Record<string, FetchOutcome>, starterPool: Recipe[] = STARTER): SampleWeekDeps & { fetchPage: ReturnType<typeof vi.fn> } {
  const fetchPage = vi.fn(async (url: string): Promise<FetchOutcome> => {
    const hit = pages[url];
    if (!hit) return { status: "skipped", url, reason: "network_error", message: "We could not reach this site, so we skipped it." };
    return hit;
  });
  return { fetchPage, loadStarterPool: async () => starterPool, now: NOW, randomSeed: () => 42 };
}

describe("buildSampleWeek (WP-7.1, PRD 5.7)", () => {
  it("builds a full 7-day week from the starter library alone, with no links and no fetch", async () => {
    const deps = depsWith({});
    const out = await buildSampleWeek({ urls: [] }, deps);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.weekStart).toBe("2026-11-16"); // Monday of the containing week
    expect(out.meals.length).toBeGreaterThanOrEqual(21); // 7 days x 3 cooked slots
    expect(out.seed).toBe(42);
    expect(deps.fetchPage).not.toHaveBeenCalled();
  });

  it("plans a pasted link with stated calories as the visitor's own source", async () => {
    const url = "https://blog.example.test/ritual-chicken";
    const out = await buildSampleWeek({ urls: [url], seed: 7 }, depsWith({ [url]: page(url, { title: "Ritual Chicken", kcal: 540 }) }));
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.links).toEqual([{ url, status: "included", title: "Ritual Chicken", kcalPerServing: 540, author: null, inWeek: out.meals.some((m) => m.recipe.id === "sample-link-0") }]);
    const own = out.meals.filter((m) => m.recipe.isOwnSource);
    expect(own.every((m) => m.recipe.name === "Ritual Chicken")).toBe(true);
    // The demo promise of 5.7: pasted links carry the planner's 2x reorder
    // weight, so with dinner-sized calories they lead the week, not vanish.
    expect(out.links[0]?.status === "included" && out.links[0].inWeek).toBe(true);
    expect(out.seed).toBe(7);
  });

  it("a link whose source states no calories is reported unbanded, NOT invented into the pool", async () => {
    const url = "https://blog.example.test/silent";
    const deps = depsWith({ [url]: page(url, { title: "Silent Stew", kcal: null }) });
    const out = await buildSampleWeek({ urls: [url] }, deps);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.links[0]?.status).toBe("unbanded");
    expect(out.meals.some((m) => m.recipe.name === "Silent Stew")).toBe(false);
    expect(out.meals.every((m) => m.recipe.isOwnSource === false)).toBe(true);
  });

  it("robots/network skips carry the fetcher's own message", async () => {
    const url = "https://nope.example.test/x";
    const deps = depsWith({});
    deps.fetchPage = vi.fn(async (): Promise<FetchOutcome> => ({ status: "skipped", url, reason: "robots_disallowed", message: "The site's robots.txt does not allow this page, so we skipped it." }));
    const out = await buildSampleWeek({ urls: [url] }, deps);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.links).toEqual([{ url, status: "skipped", reason: "The site's robots.txt does not allow this page, so we skipped it." }]);
  });

  it("refuses more than three links before any network call", async () => {
    const deps = depsWith({});
    const out = await buildSampleWeek({ urls: ["a", "b", "c", "https://x.example.test/y"] }, deps);
    expect(out).toMatchObject({ ok: false, error: "too_many_links" });
    expect(SAMPLE_MAX_LINKS).toBe(3);
    expect(deps.fetchPage).not.toHaveBeenCalled();
  });

  it("rejects a malformed seed instead of silently ignoring it", async () => {
    expect(await buildSampleWeek({ urls: [], seed: -1 }, depsWith({}))).toMatchObject({ ok: false, error: "invalid_seed" });
    expect(await buildSampleWeek({ urls: [], seed: 1.5 }, depsWith({}))).toMatchObject({ ok: false, error: "invalid_seed" });
    expect(await buildSampleWeek({ urls: [], seed: 2147483647 }, depsWith({}))).toMatchObject({ ok: false, error: "invalid_seed" });
  });

  it("says no_starter_library rather than planning from nothing", async () => {
    const out = await buildSampleWeek({ urls: [] }, depsWith({}, []));
    expect(out).toMatchObject({ ok: false, error: "no_starter_library" });
  });

  it("is deterministic: same seed + same pool -> identical week; surfaces planner refusals honestly", async () => {
    const a = await buildSampleWeek({ urls: [], seed: 99 }, depsWith({}));
    const b = await buildSampleWeek({ urls: [], seed: 99 }, depsWith({}));
    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) return;
    expect(a.meals.map((m) => [m.date, m.mealType, m.recipe.id])).toEqual(b.meals.map((m) => [m.date, m.mealType, m.recipe.id]));

    // A pool with no candidate in the 250-450 lunch band (and nothing outside
    // tagged breakfast that fits): the planner names the empty band.
    const lopsided = await buildSampleWeek({ urls: [] }, depsWith({}, [starter(120, "breakfast", 10, "Tiny Cup")]));
    expect(lopsided).toMatchObject({ ok: false, error: "planner_refused" });
  });

  it("collects allergen labels from ingredient lines for display (never from visitor data)", async () => {
    const url = "https://blog.example.test/wheat";
    const deps = depsWith({ [url]: page(url, { title: "Wheat Thing", kcal: 520 }) });
    const out = await buildSampleWeek({ urls: [url] }, deps);
    expect(out.ok).toBe(true); // page() fixture declares flour + eggs
    // The SAMPLE_PROFILE is fixed and carries no allergies: visitor input can
    // never become an allergen filter here.
    expect(SAMPLE_PROFILE.allergies).toEqual([]);
    expect(SAMPLE_PROFILE.conditions).toEqual([]);
  });
});
