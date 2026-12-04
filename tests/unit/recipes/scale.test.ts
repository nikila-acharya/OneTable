/**
 * WP-3.8 close-out: servings scaling maths (RX01). Pure, tabled.
 */
import { describe, expect, it } from "vitest";
import { formatQty, scaleFactor, scaleIngredientText, scaleIngredients } from "@/lib/recipes/scale";

describe("formatQty", () => {
  it("renders kitchen fractions", () => {
    expect(formatQty(0.75)).toBe("3/4");
    expect(formatQty(1.5)).toBe("1 1/2");
    expect(formatQty(1 / 3)).toBe("1/3");
    expect(formatQty(2.25)).toBe("2 1/4");
    expect(formatQty(0.125)).toBe("1/8");
    expect(formatQty(2)).toBe("2");
  });
  it("falls back to plain decimals otherwise", () => {
    expect(formatQty(2.1)).toBe("2.1");
    expect(formatQty(0.03)).toBe("0.03");
    expect(formatQty(6)).toBe("6");
  });
});

describe("scaleFactor", () => {
  it("is the servings ratio", () => {
    expect(scaleFactor(4, 8)).toBe(2);
    expect(scaleFactor(4, 2)).toBe(0.5);
    expect(scaleFactor(4, 4)).toBe(1);
  });
  it("clamps absurd inputs instead of exploding", () => {
    expect(scaleFactor(0, 4)).toBe(4); // base clamped to 1
    expect(scaleFactor(4, 0)).toBeCloseTo(0.25); // target clamped to 1
    expect(scaleFactor(2, 9999)).toBe(32); // target clamped to 64
    expect(scaleFactor(-5, -2)).toBe(1);
  });
});

describe("scaleIngredientText", () => {
  it("scales a parsed line", () => {
    expect(scaleIngredientText({ rawText: "200 g lentils", qty: "200", unit: "g", food: "lentils" }, 1.5)).toBe("300 g lentils");
    expect(scaleIngredientText({ rawText: "1 cup lentils", qty: "1", unit: "cup", food: "lentils" }, 2)).toBe("2 cup lentils");
    expect(scaleIngredientText({ rawText: "1/2 tsp salt", qty: "0.5", unit: "tsp", food: "salt" }, 0.5)).toBe("1/4 tsp salt");
  });
  it("qty NULL or non-numeric keeps the line verbatim (never invent)", () => {
    const loose = { rawText: "a pinch of salt", qty: null, unit: null, food: "salt" };
    expect(scaleIngredientText(loose, 3)).toBe("a pinch of salt");
    const range = { rawText: "1-2 chillies", qty: "1-2", unit: null, food: "chillies" };
    expect(scaleIngredientText(range, 2)).toBe("1-2 chillies");
    const noUnit = { rawText: "3 tomatoes", qty: "3", unit: null, food: "tomatoes" };
    expect(scaleIngredientText(noUnit, 2)).toBe("6 tomatoes");
  });
  it("factor 1 returns the stored text untouched", () => {
    expect(scaleIngredientText({ rawText: "2 onions", qty: "2", unit: null, food: "onions" }, 1)).toBe("2 onions");
  });
});

describe("scaleIngredients", () => {
  const lines = [
    { rawText: "1 cup rice", qty: "1", unit: "cup", food: "rice" },
    { rawText: "to taste", qty: null, unit: null, food: null },
  ];
  it("same servings = identity", () => {
    expect(scaleIngredients(lines, 4, 4)).toEqual(["1 cup rice", "to taste"]);
  });
  it("doubles and halves the parsed lines only", () => {
    expect(scaleIngredients(lines, 8, 4)).toEqual(["2 cup rice", "to taste"]);
    expect(scaleIngredients(lines, 2, 4)).toEqual(["1/2 cup rice", "to taste"]);
  });
});
