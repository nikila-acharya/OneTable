/**
 * WP-7.1 — POST /api/sample/week is the ONLY product route without
 * requireUser(), so its contract tests pin exactly that: public on a request
 * with no cookie, input validation before any fetch, and a response shape
 * that carries no session/DB handle. DB + fetcher are mocked at the module
 * boundary (same pattern as the cron-route tests): the lib itself has its own
 * pure suite.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Recipe } from "../../src/lib/planner";

const state = vi.hoisted(() => ({
  fetched: [] as string[],
  pages: {} as Record<string, string>,
  starter: [] as Recipe[],
}));

vi.mock("@/lib/db", () => ({ getDb: () => ({}) }));
vi.mock("@/lib/intake/fetcher", () => ({
  createFetcher: () => ({
    fetchPage: async (url: string) => {
      state.fetched.push(url);
      const body = state.pages[url];
      if (body === undefined) {
        return { status: "skipped" as const, url, reason: "network_error" as const, message: "We could not reach this site, so we skipped it." };
      }
      return { status: "ok" as const, url, body };
    },
  }),
}));
vi.mock("@/lib/sample/starter-pool", () => ({
  loadStarterRecipes: async () => ({ recipes: state.starter, skippedNoNutrients: [] }),
}));

function recipe(name: string, kcal: number, slot: "breakfast" | "lunch" | "dinner"): Recipe {
  return {
    id: `st-${name}`, name, servings: 4, prepMinutes: 5, cookMinutes: 10,
    ingredients: ["x"], caloriesPerServing: kcal, allergens: [], isOwnSource: false, mealTypes: [slot],
  };
}

const post = (body: unknown) =>
  import("@/app/api/sample/week/route").then((m) =>
    m.POST(new Request("http://t/api/sample/week", { method: "POST", body: JSON.stringify(body) })),
  );

beforeEach(() => {
  state.fetched = [];
  state.pages = {};
  state.starter = [
    recipe("Oats", 320, "breakfast"), recipe("Yogurt", 250, "breakfast"),
    recipe("Chana", 350, "lunch"), recipe("Salad", 300, "lunch"),
    recipe("Chicken", 520, "dinner"), recipe("Tofu", 610, "dinner"),
  ];
});

describe("POST /api/sample/week", () => {
  // 30s: the FIRST test pays the cold-import cost of the whole planner chain
  // under jsdom (next/server + drizzle + rules); every later call is ~0.3s.
  it("answers an anonymous request — no cookie, no requireUser, 200 with a week", async () => {
    const res = await post({ urls: [] });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.meals.length).toBeGreaterThanOrEqual(21);
    expect(res.headers.get("cache-control")).toBe("no-store");
    // No session identity of any kind leaks into the demo response.
    expect(JSON.stringify(body)).not.toMatch(/userId|householdId|token|cookie/i);
  }, 30_000);

  it("400s malformed bodies before touching the network", async () => {
    const res = await import("@/app/api/sample/week/route").then((m) =>
      m.POST(new Request("http://t/api/sample/week", { method: "POST", body: "not json" })),
    );
    expect(res.status).toBe(400);
    expect(state.fetched).toEqual([]);
    expect((await post({ urls: "https://x.test/one" })).status).toBe(400);
    expect(state.fetched).toEqual([]);
    expect((await post({ urls: ["a", "b", "c", "https://x.test/d"] })).status).toBe(400);
    expect(state.fetched).toEqual([]);
  });

  it("runs one real parse end-to-end through the mocked fetcher and marks the link in the week", async () => {
    const url = "https://blog.example.test/one";
    state.pages[url] = `<script type="application/ld+json">${JSON.stringify({
      "@context": "https://schema.org", "@type": "Recipe", name: "Visitor Casserole",
      recipeIngredient: ["2 cups stew"], recipeInstructions: "Bake.",
      nutrition: { "@type": "NutritionInformation", calories: "620 calories" },
    })}</script>`;
    const res = await post({ urls: [url], seed: 11 });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(state.fetched).toEqual([url]);
    expect(body.links).toEqual([{ url, status: "included", title: "Visitor Casserole", kcalPerServing: 620, author: null, inWeek: true }]);
    expect(body.meals.some((m: { recipe: { name: string } }) => m.recipe.name === "Visitor Casserole")).toBe(true);
  });

  it("planner refusals come back as an honest ok:false payload, not a crash", async () => {
    state.starter = [recipe("Tiny", 120, "breakfast")];
    const res = await post({ urls: [] });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ ok: false, error: "planner_refused" });
    expect(typeof body.detail).toBe("string");
  });

  it("an invalid seed is a 400 that names the problem", async () => {
    const res = await post({ urls: [], seed: -5 });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "invalid_seed" });
  });
});
