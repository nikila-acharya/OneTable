/**
 * RX01 close-out (WP-3.8 via S6): the recipe screen scales servings, keeps
 * free-text lines verbatim, and the lite cook mode steps through the method
 * with parsed timers ticking client-side. Old payloads (no structured fields)
 * must still render exactly as before.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { axe } from "jest-axe";
import { RecipeDetail, type DetailView } from "../../src/components/recipes/RecipeDetail";

const RECIPE: DetailView = {
  title: "Lentil Dal",
  author: "A. Cook",
  sourceUrl: null,
  sourceDomain: null,
  prepMinutes: 5,
  cookMinutes: 25,
  totalMinutes: 30,
  cuisine: "Indian",
  ingredients: ["200 g lentils", "a pinch of salt"],
  steps: ["Rinse the lentils.", "Simmer for 20 minutes."],
  yieldServings: 4,
  scalableIngredients: [
    { rawText: "200 g lentils", qty: "200", unit: "g", food: "lentils" },
    { rawText: "a pinch of salt", qty: null, unit: null, food: "salt" },
  ],
  method: [
    { position: 1, sectionTitle: null, text: "Rinse the lentils.", timerSeconds: null },
    { position: 2, sectionTitle: "Stove", text: "Simmer for 20 minutes.", timerSeconds: 1200 },
  ],
  nutrition: { kcal: 210, protein_g: 12.5 },
};

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("servings scaling (RX01)", () => {
  it("starts at the stored yield and rescales parsed lines only", () => {
    render(<RecipeDetail recipe={RECIPE} />);
    expect(screen.getByText(/4 servings/)).toBeTruthy();
    const list = screen.getByTestId("scaled-ingredients");
    expect(within(list).getByText("200 g lentils")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "More servings" }));
    expect(screen.getByText(/5 servings/)).toBeTruthy();
    expect(within(list).getByText("250 g lentils")).toBeTruthy();
    expect(within(list).getByText("a pinch of salt")).toBeTruthy(); // verbatim
  });

  it("per-serving nutrition is shown and does not pretend to scale", () => {
    render(<RecipeDetail recipe={RECIPE} />);
    fireEvent.click(screen.getByRole("button", { name: "More servings" }));
    expect(screen.getByTestId("nutrition-line").textContent).toContain("about 210 kcal");
  });

  it("legacy payload: no stepper, verbatim lines", () => {
    render(<RecipeDetail recipe={{ ...RECIPE, yieldServings: undefined, scalableIngredients: undefined, method: undefined, nutrition: null }} />);
    expect(screen.queryByRole("button", { name: "More servings" })).toBeNull();
    expect(screen.queryByTestId("nutrition-line")).toBeNull();
    const list = screen.getByTestId("scaled-ingredients");
    expect(within(list).getByText("200 g lentils")).toBeTruthy();
    expect(within(list).getByText("a pinch of salt")).toBeTruthy();
  });
});

describe("cook mode lite (RX01)", () => {
  it("steps through the method with the parsed timer", () => {
    vi.useFakeTimers();
    render(<RecipeDetail recipe={RECIPE} />);
    fireEvent.click(screen.getByRole("button", { name: "Start cooking" }));
    const region = screen.getByLabelText("Cook mode");
    expect(within(region).getByText("Step 1 of 2")).toBeTruthy();
    expect(within(region).getByText("Rinse the lentils.")).toBeTruthy();
    // step 1 has no timer
    expect(within(region).queryByRole("button", { name: "Start timer" })).toBeNull();

    fireEvent.click(within(region).getByRole("button", { name: "Next step" }));
    expect(within(region).getByText("Stove")).toBeTruthy();
    const timer = within(region).getByRole("timer");
    expect(timer.textContent).toBe("20:00");

    fireEvent.click(within(region).getByRole("button", { name: "Start timer" }));
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(within(region).getByRole("timer").textContent).toBe("19:00");
    act(() => {
      vi.advanceTimersByTime(1_140_000);
    });
    expect(within(region).getByRole("timer").textContent).toBe("0:00");
    expect(within(region).getByText("Time")).toBeTruthy();
  });

  it("Back honours the first step and the tail shows an honest end", () => {
    render(<RecipeDetail recipe={RECIPE} />);
    fireEvent.click(screen.getByRole("button", { name: "Start cooking" }));
    const region = screen.getByLabelText("Cook mode");
    expect((within(region).getByRole("button", { name: "Back" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(region).getByRole("button", { name: "Next step" }));
    fireEvent.click(within(region).getByRole("button", { name: "Back" }));
    expect(within(region).getByText("Step 1 of 2")).toBeTruthy();
    fireEvent.click(within(region).getByRole("button", { name: "Next step" }));
    expect(within(region).getByText("All steps done.")).toBeTruthy();
    // exit restores the full list
    fireEvent.click(screen.getByRole("button", { name: "Exit cook mode" }));
    expect(screen.getByText("Simmer for 20 minutes.")).toBeTruthy();
  });
});

it("the recipe screen has no serious or critical axe violations (§16.7)", async () => {
  const { container } = render(<RecipeDetail recipe={RECIPE} />);
  fireEvent.click(screen.getByRole("button", { name: "Start cooking" }));
  const results = await axe(container);
  expect(results.violations.filter((v) => v.impact === "serious" || v.impact === "critical")).toEqual([]);
});
