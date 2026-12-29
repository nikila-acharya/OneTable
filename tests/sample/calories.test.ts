/**
 * WP-7.1: the only nutrition a stateless page may show is what the SOURCE
 * stated. These tests pin `statedCaloriesPerServing` against the real shapes
 * seen in the wild (number, "540 calories", QuantitativeValue) and the
 * refuse-don't-guess bounds, plus end-to-end extraction through
 * parseSchemaOrgRecipe.
 */
import { describe, expect, it } from "vitest";
import { parseSchemaOrgRecipe, statedCaloriesPerServing } from "../../src/lib/recipes/schema-org";

describe("statedCaloriesPerServing", () => {
  it("reads plain numbers, numeric strings with unit noise, and QuantitativeValue", () => {
    expect(statedCaloriesPerServing({ "@type": "NutritionInformation", calories: 540 })).toBe(540);
    expect(statedCaloriesPerServing({ calories: "540 calories" })).toBe(540);
    expect(statedCaloriesPerServing({ calories: "539.6" })).toBe(540);
    expect(statedCaloriesPerServing({ calories: { "@type": "QuantitativeValue", "@value": "540" } })).toBe(540);
    expect(statedCaloriesPerServing([{ calories: 540 }])).toBe(540);
  });

  it("refuses absence, non-figures and implausible servings instead of inventing", () => {
    expect(statedCaloriesPerServing(undefined)).toBeNull();
    expect(statedCaloriesPerServing({})).toBeNull();
    expect(statedCaloriesPerServing({ calories: "lots" })).toBeNull();
    expect(statedCaloriesPerServing(NaN)).toBeNull();
    // A "35 kcal" serving or a "12000 kcal" whole-tray figure are both unit
    // mistakes at the per-serving level: not usable, not guessed.
    expect(statedCaloriesPerServing({ calories: 35 })).toBeNull();
    expect(statedCaloriesPerServing({ calories: 12000 })).toBeNull();
    // Plausible edges stay.
    expect(statedCaloriesPerServing({ calories: 40 })).toBe(40);
    expect(statedCaloriesPerServing({ calories: 3000 })).toBe(3000);
  });
});

function pageWithNutrition(nutrition: string): string {
  const ld = `{"@context":"https://schema.org","@type":"Recipe","name":"Calorie Test","recipeIngredient":["1 cup rice"],"recipeInstructions":"Cook.","nutrition":${nutrition}}`;
  return `<html><head><script type="application/ld+json">${ld}</script></head><body></body></html>`;
}

describe("parseSchemaOrgRecipe calorie extraction", () => {
  it("surfaces the stated figure on the parsed recipe", () => {
    const r = parseSchemaOrgRecipe(pageWithNutrition('{"@type":"NutritionInformation","calories":"540 kcal"}'), "https://blog.example.test/x");
    expect(r.ok && r.recipe.kcalPerServing).toBe(540);
    expect(r.ok && r.recipe.warnings.filter((w) => w.includes("calorie"))).toEqual([]);
  });

  it("null when the page states nothing, with no scary warning", () => {
    const r = parseSchemaOrgRecipe(pageWithNutrition("{}"), "https://blog.example.test/y");
    expect(r.ok && r.recipe.kcalPerServing).toBeNull();
    expect(r.ok && r.recipe.warnings.some((w) => w.includes("not a readable calorie figure"))).toBe(true);
  });

  it("a page with no nutrition block at all yields null and no warning", () => {
    const ld = `{"@context":"https://schema.org","@type":"Recipe","name":"Bare","recipeIngredient":["flour"]}`;
    const r = parseSchemaOrgRecipe(`<html><script type="application/ld+json">${ld}</script></html>`, "https://blog.example.test/z");
    expect(r.ok && r.recipe.kcalPerServing).toBeNull();
    expect(r.ok && r.recipe.warnings.some((w) => w.includes("calorie"))).toBe(false);
  });
});
