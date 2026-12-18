/**
 * WP-5.4 cook mode (RX01) e2e — the D2 hand-off chain in a real browser:
 * /plan slot → Cook link → auto-started cook mode → wake lock requested
 * (a fake navigator.wakeLock counts requests/releases; real Chromium CI has
 * none, so the fake also proves the graceful-absence path by omission) →
 * "add missing items" posts the raw lines → "mark as cooked" posts the exact
 * WP-6.1 outcome body → exit releases the lock.
 *
 * Like plan.spec.ts everything is fed through page.route fixtures: no signup,
 * no planner run, no live DB — the write endpoints only record what the UI
 * sent. No screenshots: this spec asserts roles and text, not pixels, so it
 * has no CI-baseline dependency.
 */

import { expect, test, type Page } from "@playwright/test";

test.use({ locale: "en-US", timezoneId: "UTC" });

const RECIPE_ID = "r-cook-1";
const SLOT_ID = "s-dinner-1";

const PLAN = {
  plan: {
    planId: "plan-cook-1",
    weekStart: "2026-11-30",
    status: "accepted",
    totals: null,
    slots: [
      {
        slotId: SLOT_ID,
        date: "2026-12-02",
        mealType: "dinner",
        locked: false,
        recipeId: RECIPE_ID,
        title: "Paneer tikka wraps",
        kcal: 610,
        memberIds: ["m_maya", "m_leo"],
        outcome: null,
      },
    ],
  },
};

const RECIPE = {
  title: "Paneer tikka wraps",
  author: null,
  sourceUrl: null,
  sourceDomain: null,
  prepMinutes: 10,
  cookMinutes: 10,
  totalMinutes: 20,
  cuisine: "Indian",
  ingredients: ["200 g paneer", "2 tsp tikka masala", "4 rotis"],
  steps: ["Marinate the paneer.", "Grill for 10 minutes."],
  yieldServings: 4,
  scalableIngredients: [
    { rawText: "200 g paneer", qty: "200", unit: "g", food: "paneer" },
    { rawText: "2 tsp tikka masala", qty: "2", unit: "tsp", food: "tikka masala" },
    { rawText: "4 rotis", qty: "4", unit: null, food: "rotis" },
  ],
  method: [
    { position: 1, sectionTitle: null, text: "Marinate the paneer.", timerSeconds: null },
    { position: 2, sectionTitle: null, text: "Grill for 10 minutes.", timerSeconds: 600 },
  ],
  nutrition: null,
};

interface Posts {
  outcome: { url: string; body: unknown }[];
  missing: { url: string; body: unknown }[];
}

async function boot(page: Page, posts: Posts) {
  await page.clock.install({ time: new Date("2026-11-27T15:00:00.000Z") });
  await page.addInitScript(() => {
    const w = window as unknown as { __wake?: { requests: number; releases: number } };
    w.__wake = { requests: 0, releases: 0 };
    Object.defineProperty(navigator, "wakeLock", {
      configurable: true,
      value: {
        request: async (type: string) => {
          w.__wake!.requests += 1;
          void type;
          return {
            release: async () => {
              w.__wake!.releases += 1;
            },
          };
        },
      },
    });
  });
  const json = (body: unknown) => ({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  await page.route("**/api/plans/current", (r) => r.fulfill(json(PLAN)));
  await page.route(`**/api/recipes/${RECIPE_ID}`, (r) => r.fulfill(json(RECIPE)));
  await page.route("**/api/plans/slots/*/outcome", async (r) => {
    posts.outcome.push({ url: r.request().url(), body: r.request().postDataJSON() });
    await r.fulfill(json({ actionId: "act-cook-1", outcome: "cooked", reflowApprovalId: null }));
  });
  await page.route("**/api/grocery/missing", async (r) => {
    posts.missing.push({ url: r.request().url(), body: r.request().postDataJSON() });
    await r.fulfill(json({ listId: "gl-1", version: 1, added: 2, restored: 0, already: 1 }));
  });
}

const wake = (page: Page) => page.evaluate(() => (window as unknown as { __wake: { requests: number } }).__wake.requests);
const releases = (page: Page) => page.evaluate(() => (window as unknown as { __wake: { releases: number } }).__wake.releases);

test("cook hand-off chain: link → wake lock → missing items → mark cooked → release", async ({ page }) => {
  const posts: Posts = { outcome: [], missing: [] };
  await boot(page, posts);

  await page.goto("/plan", { waitUntil: "load" });
  await expect(page.getByRole("region", { name: "This week's plan" })).toBeVisible();
  await page.getByRole("link", { name: "Cook dinner on 2026-12-02" }).click();
  await expect(page).toHaveURL(new RegExp(`/recipes/${RECIPE_ID}\\?slot=${SLOT_ID}`));

  // Arriving with slot context is cook intent: the mode is ALREADY open.
  const cook = page.getByRole("region", { name: "Cook mode" });
  await expect(cook.getByText("Marinate the paneer.")).toBeVisible();
  await expect.poll(() => wake(page)).toBe(1);

  // "Add missing items to groceries" — tap two run-out lines, keep one not.
  await cook.getByRole("checkbox", { name: "200 g paneer" }).check();
  await cook.getByRole("checkbox", { name: "4 rotis" }).check();
  await cook.getByRole("button", { name: "Add 2 missing to groceries" }).click();
  await expect(cook.getByTestId("grocery-confirm")).toContainText("Added 2 items to your grocery list; 1 were already on the list.");
  expect(posts.missing).toHaveLength(1);
  expect(posts.missing[0]!.body).toEqual({ items: ["200 g paneer", "4 rotis"] });

  // "Mark as cooked" — the exact WP-6.1 body and the neutral sentence.
  await cook.getByRole("button", { name: "Mark as cooked" }).click();
  await expect(cook.getByTestId("cooked-confirm")).toContainText("Marked dinner on 2026-12-02 as cooked.");
  expect(posts.outcome).toHaveLength(1);
  expect(posts.outcome[0]!.url).toContain(`/api/plans/slots/${SLOT_ID}/outcome`);
  expect(posts.outcome[0]!.body).toEqual({ outcome: "cooked" });

  // Exiting cook mode releases the wake lock again as many times as it was held.
  await page.getByRole("button", { name: "Exit cook mode" }).click();
  await expect(page.getByText("Marinate the paneer.")).toBeVisible();
  await expect.poll(() => releases(page)).toBe(1);
});

test("cooking from the recipe box has no hand-off (no slot, no cooked button)", async ({ page }) => {
  const posts: Posts = { outcome: [], missing: [] };
  await boot(page, posts);
  await page.goto(`/recipes/${RECIPE_ID}`, { waitUntil: "load" });
  await page.getByRole("button", { name: "Start cooking" }).click();
  await expect(page.getByRole("region", { name: "Cook mode" })).toBeVisible();
  await expect.poll(() => wake(page)).toBe(1);
  await expect(page.getByRole("button", { name: "Mark as cooked" })).toHaveCount(0);
});
