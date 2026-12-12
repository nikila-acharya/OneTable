/**
 * R1 — real-browser smoke for the three new pages (docs/SPRINT-2W.md R1:
 * "Inbox UI ... + axe"). No Playwright baselines are added here on purpose
 * (S7 lesson: baselines only ever come from the CI Linux runner — and a new
 * screenshot suite inside a feature PR is a second infra job). These specs
 * prove the pages render their states against the real server bundle and
 * carry zero serious/critical axe violations in the unauthenticated state,
 * which is the only state a logged-out probe can reach.
 */
import { AxeBuilder } from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

const PAGES = [
  { path: "/chat", heading: "sign in" },
  { path: "/inbox", heading: "sign in" },
  { path: "/settings", heading: "sign in" },
] as const;

for (const p of PAGES) {
  test(`${p.path} renders its unauthenticated state and is axe-clean`, async ({ page }) => {
    await page.goto(p.path, { waitUntil: "load" });
    // The client fetch answers 401 -> the sign-in prompt replaces the content.
    await expect(page.getByText(/please sign in/i)).toBeVisible();

    const results = await new AxeBuilder({ page }).analyze();
    const serious = results.violations.filter(
      (v) => v.impact === "serious" || v.impact === "critical",
    );
    expect(serious, JSON.stringify(serious, null, 2)).toEqual([]);
  });
}

test("the home page links the new tabs", async ({ page }) => {
  await page.goto("/", { waitUntil: "load" });
  await expect(page.getByRole("link", { name: /chat with your household agent/i })).toBeVisible();
  await expect(page.getByRole("link", { name: /approvals inbox/i })).toBeVisible();
  await expect(page.getByRole("link", { name: /household settings/i })).toBeVisible();
});
