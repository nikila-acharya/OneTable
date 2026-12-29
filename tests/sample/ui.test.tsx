/**
 * WP-7.1 UI: the sample page must (a) promise no-account/no-storage in its own
 * words, (b) render the returned week + honest per-link outcomes, and (c) be
 * axe-clean empty and filled (§16.7). fetch is stubbed; this is not a
 * planner test (that suite is pure).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { axe } from "jest-axe";
import SampleApp from "../../src/app/sample/page";

const WEEK = {
  ok: true,
  weekStart: "2026-11-16",
  seed: 42,
  ruleSetVersion: "2026-12-17.1",
  floorsReviewed: true,
  rationale: "Seeded draw inside the reviewed bands.",
  meals: [
    { date: "2026-11-16", mealType: "breakfast", recipe: { id: "a", name: "Oatmeal Bowl", caloriesPerServing: 320, allergens: ["gluten"], isOwnSource: false }, locked: false },
    { date: "2026-11-16", mealType: "lunch", recipe: { id: "b", name: "Chana Bowl", caloriesPerServing: 350, allergens: [], isOwnSource: false }, locked: false },
    { date: "2026-11-16", mealType: "dinner", recipe: { id: "sample-link-0", name: "Ritual Chicken", caloriesPerServing: 540, allergens: [], isOwnSource: true }, locked: false },
    { date: "2026-11-17", mealType: "breakfast", recipe: { id: "c", name: "Yogurt Cup", caloriesPerServing: 250, allergens: [], isOwnSource: false }, locked: false },
    { date: "2026-11-17", mealType: "lunch", recipe: { id: "b", name: "Chana Bowl", caloriesPerServing: 350, allergens: [], isOwnSource: false }, locked: false },
    { date: "2026-11-17", mealType: "dinner", recipe: { id: "d", name: "Tofu Scramble", caloriesPerServing: 610, allergens: ["egg"], isOwnSource: false }, locked: false },
  ],
  links: [{ url: "https://blog.example.test/ritual", status: "included", title: "Ritual Chicken", kcalPerServing: 540, author: null, inWeek: true }],
};

let lastCall: { body: unknown } | null = null;

const seriousAxe = async (container: HTMLElement) => {
  const results = await axe(container, { rules: { "color-contrast": { enabled: false } } });
  const serious = results.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
  expect(serious, JSON.stringify(serious, null, 2)).toEqual([]);
};

beforeEach(() => {
  lastCall = null;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_u: string, init?: RequestInit) => {
      lastCall = { body: JSON.parse(String(init?.body ?? "{}")) };
      return new Response(JSON.stringify(WEEK), { status: 200, headers: { "content-type": "application/json" } });
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("/sample page", () => {
  it("opens with the no-account, no-health-data, nothing-stored promise", async () => {
    const { container } = render(<SampleApp />);
    expect(screen.getByText(/No account needed/i)).toBeTruthy();
    expect(screen.getByText(/nothing about this visit is saved/i)).toBeTruthy();
    expect(screen.getAllByPlaceholderText(/https:\/\/example\.com\/recipe/i)).toHaveLength(3);
    await seriousAxe(container);
  });

  it("submits typed links and renders the week with the own-source marker", async () => {
    render(<SampleApp />);
    const [first, , third] = screen.getAllByRole("textbox");
    fireEvent.change(first!, { target: { value: "https://blog.example.test/ritual" } });
    fireEvent.change(third!, { target: { value: "https://blog.example.test/other" } });
    fireEvent.click(screen.getByRole("button", { name: /build my sample week/i }));
    await waitFor(() => expect(screen.getByLabelText(/sample week meals/i)).toBeTruthy());
    // Blanks are dropped; order preserved.
    expect(lastCall!.body).toEqual({ urls: ["https://blog.example.test/ritual", "https://blog.example.test/other"] });
    // The link outcome list and the dinner cell both name it.
    expect(screen.getAllByText(/Ritual Chicken/).length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText(/· your link/)).toBeTruthy();
    expect(screen.getByText(/contains gluten/)).toBeTruthy();
    expect(screen.getByText(/Rules: 2026-12-17\.1/)).toBeTruthy();
  });

  it("an unbanded link gets its honest sentence, not a fake meal", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ ...WEEK, meals: WEEK.meals.filter((m) => !m.recipe.isOwnSource), links: [{ url: "u", status: "unbanded", title: "Silent Stew", reason: "The source does not state calories per serving, so this dish has no invented number and is not planned." }] }), { status: 200 }),
      ),
    );
    render(<SampleApp />);
    fireEvent.click(screen.getByRole("button", { name: /build my sample week/i }));
    await waitFor(() => expect(screen.getByText(/no invented number/i)).toBeTruthy());
    expect(screen.queryByText(/· your link/)).toBeNull();
  });

  it("planner refusals surface as copy, and axe stays clean on the filled page", async () => {
    const { container } = render(<SampleApp />);
    fireEvent.click(screen.getByRole("button", { name: /build my sample week/i }));
    await waitFor(() => expect(screen.getByLabelText(/sample week meals/i)).toBeTruthy());
    await seriousAxe(container);

    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ ok: false, error: "planner_refused", detail: "no candidate recipe left for lunch", links: [] }), { status: 200 })));
    fireEvent.click(screen.getByRole("button", { name: /try another sample week/i }));
    await waitFor(() => expect(screen.getByText(/no candidate recipe left for lunch/i)).toBeTruthy());
  });
});
