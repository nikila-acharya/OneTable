/**
 * S7 (regression) — the /plan Playwright coverage deferred from S2
 * (docs/SPRINT-48H.md S2 line: "Playwright /plan snapshot deferred to S7").
 *
 * The page is a pure client render over GET /api/plans/current, so the week is
 * fed through a FIXED PlanView fixture via page.route — no signup, no planner
 * run, no server date dependence. That keeps these baselines byte-stable
 * (week dates are fixture strings, not "today-derived"), unlike a live-DB
 * snapshot which would drift every Monday. Interaction routes (alternates,
 * swap, outcome, undo) are also stubbed, so nothing writes anywhere.
 *
 * Determinism guards:
 * - locale/timezone pinned so Intl DAY_FMT labels ("Mon, Nov 30") render
 *   identically on the dev box and on ubuntu CI (the live app has no
 *   server-rendered date, so only the browser's locale matters here).
 * - clock frozen for Date.now() (buttons use a nonce only when clicked).
 * - swap sheet closes on backdrop/Escape by design; snapshot is taken with it
 *   open, the state a family actually picks in.
 *
 * Real-planner output and write-path behaviour stay covered by the vitest
 * suites (tests/planning, tests/e2e-api as named in the repo) — a browser
 * snapshot must not depend on seeded RNG or a live database.
 */

import { AxeBuilder } from "@axe-core/playwright";
import { expect, test, type Page, type Route } from "@playwright/test";

test.use({ locale: "en-US", timezoneId: "UTC" });

const PLAN_ID = "plan-snapshot-0001";

interface SlotFix {
  slotId: string;
  date: string;
  mealType: string;
  locked?: boolean;
  title: string;
  kcal?: number;
  memberIds: string[];
  outcome?: string;
}

/** The Rivera week, same cast as e2e/fixtures.ts onboarding seeds. */
function slots(accepted: boolean): SlotFix[] {
  const days = ["2026-11-30", "2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04", "2026-12-05", "2026-12-06"];
  const dishes = [
    ["Masala dosa", "Chana masala bowl", "Paneer tikka wraps"],
    ["Vegetable upma", "Samosa chaat plates", "Dal tadka with rice"],
    ["Poha breakfast", "Rajma chawal", "Aloo gobi rotis"],
    ["Idli sambar", "Mixed veg khichdi", "Chole kulche"],
    ["Oats veggie bowl", "Palak paneer rolls", "Rajma curry with rice"],
    ["Parantha rolls", "Bhindi masala bowl", "Veg jalfrezi"],
    ["Besan chilla", "Curd rice plate", "Paneer bhurji wraps"],
  ];
  const out: SlotFix[] = [];
  days.forEach((date, di) => {
    out.push({
      slotId: `${PLAN_ID}-${di}-b`, date, mealType: "breakfast",
      title: dishes[di][0], kcal: 320 + di * 10, memberIds: ["m_maya", "m_leo", "m_diego"],
    });
    out.push({
      slotId: `${PLAN_ID}-${di}-l`, date, mealType: "lunch",
      title: dishes[di][1], kcal: 450 + di * 5, memberIds: ["m_leo"],
    });
    const dinner: SlotFix = {
      slotId: `${PLAN_ID}-${di}-d`, date, mealType: "dinner",
      title: dishes[di][2], kcal: 620 - di * 8, memberIds: ["m_maya", "m_leo", "m_diego"],
    };
    if (di === 1) dinner.locked = true;      // locked chip
    if (di === 2 && accepted) dinner.outcome = "cooked"; // ✓ done chip on approved week
    out.push(dinner);
    if (di % 2 === 0) {
      out.push({
        slotId: `${PLAN_ID}-${di}-s`, date, mealType: "snack",
        title: di === 0 ? "Mango lassi" : "Fruit chaat", kcal: 140, memberIds: ["m_leo"],
      });
    }
  });
  return out;
}

function planView(accepted: boolean) {
  const slotRows = slots(accepted).map((s) => ({
    recipeId: s.slotId,
    locked: false,
    outcome: null,
    ...s,
  }));
  // R2: the totals the server would compute from this exact week (deterministic
  // because the slot fixture is fixed) — target/floor are the DRI + SG03
  // placeholder snapshot, floorsReviewed:false so the banner is in the baseline.
  const byDate = new Map<string, number>();
  for (const s of slotRows) {
    if (typeof s.kcal === "number") byDate.set(s.date, (byDate.get(s.date) ?? 0) + s.kcal);
  }
  const days = [...byDate.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([date, kcal]) => ({ date, kcal }));
  return {
    plan: {
      planId: PLAN_ID,
      weekStart: "2026-11-30",
      status: accepted ? "accepted" : "draft",
      totals: {
        avgDailyKcal: Math.round(days.reduce((sum, d) => sum + d.kcal, 0) / days.length),
        days,
        targetKcal: 2174,
        floorKcal: 1200,
        floorsReviewed: false,
      },
      slots: slotRows,
    },
  };
}

async function stubRoutes(page: Page, accepted: boolean) {
  const json = (route: Route, body: unknown, status = 200) =>
    route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

  await page.route("**/api/plans/current", (route) => json(route, planView(accepted)));
  await page.route("**/api/plans/slots/*/alternates", (route) =>
    json(route, {
      alternates: [
        { recipeId: "alt-1", title: "Tomato shorba with rice", kcal: 385, isOwnSource: true },
        { recipeId: "alt-2", title: "Vegetable jhal muri", kcal: 360, isOwnSource: false },
        { recipeId: "alt-3", title: "Kadhi pakora bowl", kcal: 410, isOwnSource: false },
      ],
    }),
  );
  await page.route("**/api/plans/slots/*/swap", (route) => json(route, { actionId: "act-swap-1" }));
  await page.route("**/api/plans/slots/*/lock", (route) => json(route, { actionId: "act-lock-1" }));
  await page.route("**/api/plans/slots/*/outcome", (route) => json(route, { actionId: "act-out-1" }));
  await page.route(`**/api/plans/${PLAN_ID}/approve`, (route) => json(route, { actionId: "act-appr-1" }));
  await page.route(`**/api/plans/${PLAN_ID}/checkoff`, (route) => json(route, { actionId: "act-chk-1", changed: 3 }));
  await page.route(`**/api/plans/${PLAN_ID}/regenerate`, (route) => json(route, { actionId: "act-reg-1" }));
  await page.route("**/api/plans/actions/*/undo", (route) => json(route, { undone: true }));
}

async function bootPlan(page: Page, accepted = false) {
  await page.clock.install({ time: new Date("2026-11-27T15:00:00.000Z") });
  await stubRoutes(page, accepted);
  await page.goto("/plan", { waitUntil: "load" });
  await expect(page.getByRole("region", { name: "This week's plan" })).toBeVisible();
}

test("MP02 plan week (draft) visual snapshot", async ({ page }) => {
  await bootPlan(page, false);
  // Proof the fixture rendered, not an error/empty state.
  await expect(page.getByText("Week of Mon, Nov 30")).toBeVisible();
  await expect(page.getByText("locked").first()).toBeVisible();
  await expect(page.getByRole("button", { name: "Approve week" })).toBeVisible();
  await expect(page).toHaveScreenshot("plan-draft-week.png", { fullPage: true });
});

test("MP02 swap sheet (3 pool-safe alternates) visual snapshot", async ({ page }) => {
  await bootPlan(page, false);
  await page.getByRole("button", { name: "Swap", exact: true }).first().click();
  const sheet = page.getByRole("dialog", { name: "Alternates for breakfast" });
  await expect(sheet.getByText("Tomato shorba with rice")).toBeVisible();
  await expect(sheet.getByRole("button", { name: "Choose" })).toHaveCount(3);
  await expect(sheet).toHaveScreenshot("plan-swap-sheet.png");
});

test("MP02 approved week visual snapshot (no Approve button, ✓ done chip)", async ({ page }) => {
  await bootPlan(page, true);
  await expect(page.getByRole("button", { name: "Approve week" })).toHaveCount(0);
  await expect(page.getByText("Approved", { exact: true })).toBeVisible();
  await expect(page.getByText("✓ done").first()).toBeVisible();
  await expect(page).toHaveScreenshot("plan-accepted-week.png", { fullPage: true });
});

for (const [key, accepted] of [["draft", false], ["accepted", true]] as const) {
  test(`MP02 plan (${key}) — axe (incl. real colour-contrast)`, async ({ page }) => {
    await bootPlan(page, accepted);
    const results = await new AxeBuilder({ page }).analyze();
    const digest = results.violations.map(
      (v) => `${v.id} [${v.impact}] x${v.nodes.length}: ` + v.nodes.map((n) => n.target.join(" ")).join(" | "),
    );
    console.log(`[axe:plan:${key}] ${digest.length ? digest.join("\n") : "clean"}`);
    const serious = results.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
    expect(serious, JSON.stringify(serious, null, 2)).toEqual([]);
    // Contrast genuinely computed, same standard as the ON01 axe specs.
    const evaluated = [...results.passes, ...results.violations, ...results.incomplete];
    expect(evaluated.find((r) => r.id === "color-contrast"), "color-contrast rule did not run").toBeTruthy();
  });
}
