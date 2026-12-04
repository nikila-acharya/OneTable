/**
 * WP-5.1 acceptance (pure): the merge is deterministic, converts only where
 * safe, keeps unsafe units on separate lines, scales by who eats, groups by
 * the eight PRD aisles, and never drops a line. Tests-as-AC for GL01.
 */
import { describe, expect, it } from "vitest";
import {
  GROCERY_AISLES,
  aisleFor,
  formatLine,
  groupByAisle,
  mergeGroceryLines,
  parseIngredient,
  renderShoppingText,
  type PlannedRecipeInput,
  type RawIngredientInput,
} from "@/lib/grocery/merge";

function ing(recipeId: string, rawText: string, over: Partial<RawIngredientInput> = {}): RawIngredientInput {
  return { recipeId, food: null, qty: null, unit: null, rawText, ...over };
}

function one(recipeId: string, ingredients: RawIngredientInput[], yieldServings = 4, eating = 4): PlannedRecipeInput[] {
  return [{ recipeId, yieldServings, eating, ingredients }];
}

describe("parseIngredient (structured-column fallback)", () => {
  it("reads quantities, ranges (top of range), fractions and units", () => {
    expect(parseIngredient("2 onions")).toEqual({ qty: 2, unit: null, food: "onions" });
    expect(parseIngredient("1-2 green chillies")).toEqual({ qty: 2, unit: null, food: "green chillies" });
    expect(parseIngredient("1 to 3 cups flour")).toEqual({ qty: 3, unit: "cups", food: "flour" });
    expect(parseIngredient("½ kg paneer")).toEqual({ qty: 0.5, unit: "kg", food: "paneer" });
    expect(parseIngredient("3 medium onions")).toEqual({ qty: 3, unit: "medium", food: "onions" });
    expect(parseIngredient("1 1/2 cups rice")).toEqual({ qty: 1.5, unit: "cups", food: "rice" });
    // No leading number at all → unquantified shopping line, not a lost line.
    expect(parseIngredient("salt to taste")).toEqual({ qty: null, unit: null, food: "salt to taste" });
    expect(parseIngredient("fresh coriander")).toEqual({ qty: null, unit: null, food: "fresh coriander" });
  });
});

describe("aisle mapping (GL01: produce, meat & seafood, dairy & eggs, bakery, pantry, frozen, spices, other)", () => {
  it("classifies the common conflicts toward the shelf they sit on", () => {
    expect(aisleFor("frozen peas")).toBe("frozen");
    expect(aisleFor("chicken broth")).toBe("pantry"); // ambient aisle, not the fish counter
    expect(aisleFor("coconut milk")).toBe("pantry"); // canned goods, not dairy
    expect(aisleFor("bell pepper")).toBe("produce"); // not the spice aisle
    expect(parseIngredient("2 bell peppers").food && aisleFor(parseIngredient("2 bell peppers").food)).toBeTruthy();
    expect(aisleFor("coriander leaves")).toBe("produce");
    expect(aisleFor("ground coriander")).toBe("spices");
    expect(aisleFor("black pepper")).toBe("spices");
    expect(aisleFor("salmon fillet")).toBe("meat & seafood");
    expect(aisleFor("sourdough bread")).toBe("bakery");
    expect(aisleFor("paneer")).toBe("dairy & eggs");
    expect(aisleFor("basmati rice")).toBe("pantry");
    expect(aisleFor("chia seeds")).toBe("other"); // unmapped: still ON the list
  });
});

describe("mergeGroceryLines (unit normalization + scaling + merging)", () => {
  it("converts only safe units and sums them into one line", () => {
    const lines = mergeGroceryLines(
      one("r1", [ing("r1", "", { food: "milk", qty: 2, unit: "cups" }), ing("r1", "", { food: "milk", qty: 500, unit: "ml" })]),
    );
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ food: "milk", qty: 980, unit: "ml", aisle: "dairy & eggs" });
  });

  it("merges grams and kilograms; never mixes ounces into grams", () => {
    const lines = mergeGroceryLines(
      one("r1", [
        ing("r1", "", { food: "paneer", qty: 500, unit: "g" }),
        ing("r1", "", { food: "paneer", qty: 0.25, unit: "kg" }),
        ing("r1", "", { food: "chips", qty: 12, unit: "oz" }),
        ing("r1", "", { food: "chips", qty: 300, unit: "g" }),
      ]),
    );
    const paneer = lines.find((l) => l.food === "paneer")!;
    expect(paneer.qty).toBe(750);
    expect(paneer.unit).toBe("g");
    // Unsafe conversion keeps SEPARATE lines (PRD 5.5), both on the list:
    const chipLines = lines.filter((l) => l.food === "chips");
    expect(chipLines).toHaveLength(2);
    expect(chipLines.map((l) => l.unit).sort()).toEqual(["g", "oz"]);
  });

  it("keeps counts separate from weights for the same food", () => {
    const lines = mergeGroceryLines(
      one("r1", [ing("r1", "", { food: "eggs", qty: 6, unit: null }), ing("r1", "", { food: "eggs", qty: 200, unit: "g" })]),
    );
    expect(lines).toHaveLength(2);
    expect(lines.find((l) => l.unit === null)!.qty).toBe(6);
    expect(lines.find((l) => l.unit === "g")!.qty).toBe(200);
  });

  it("scales by servings eaten vs recipe yield, per occurrence", () => {
    const lines = mergeGroceryLines(one("r1", [ing("r1", "", { food: "rice", qty: 2, unit: "cups" })], 6, 4));
    expect(lines[0].qty).toBeCloseTo(320, 0); // 2 cups = 480 ml * 4/6
    // Same recipe planned twice contributes twice:
    const twice = mergeGroceryLines([
      ...one("r1", [ing("r1", "", { food: "rice", qty: 2, unit: "cups" })], 6, 6),
      ...one("r1", [ing("r1", "", { food: "rice", qty: 2, unit: "cups" })], 6, 6),
    ]);
    expect(twice).toHaveLength(1);
    expect(twice[0].qty).toBe(960);
  });

  it("parses unstructured lines through the fallback, top-of-range wins", () => {
    const lines = mergeGroceryLines(
      one("r1", [ing("r1", "1-2 onions"), ing("r1", "3 tbsp olive oil"), ing("r1", "salt to taste")]),
    );
    const onions = lines.find((l) => l.food === "onions")!;
    expect(onions.qty).toBe(2);
    expect(onions.aisle).toBe("produce");
    const oil = lines.find((l) => l.food === "olive oil")!;
    expect(oil.qty).toBe(45);
    expect(oil.unit).toBe("ml");
    expect(oil.aisle).toBe("pantry");
    const salt = lines.find((l) => l.aisle === "spices")!;
    expect(salt.qty).toBeNull();
  });

  it("is deterministic and input-order independent (retries must not reshuffle a list)", () => {
    const a = mergeGroceryLines(
      one("r1", [ing("r1", "2 cups milk"), ing("r1", "3 onions"), ing("r1", "1 tsp turmeric")]),
    );
    const b = mergeGroceryLines(
      one("r1", [ing("r1", "1 tsp turmeric"), ing("r1", "3 onions"), ing("r1", "2 cups milk")]),
    );
    expect(a).toEqual(b);
  });

  it("records which recipes produced each line", () => {
    const lines = mergeGroceryLines([
      ...one("r1", [ing("r1", "2 cups milk")]),
      ...one("r2", [ing("r2", "500 ml milk")]),
    ]);
    expect(lines[0].recipeIds).toEqual(["r1", "r2"]);
  });
});

describe("presentation (GL01 views)", () => {
  it("formats grocery-friendly quantities and keeps 'to taste' honest", () => {
    expect(formatLine({ food: "paneer", qty: 1500, unit: "g", aisle: "dairy & eggs", recipeIds: [] })).toBe("1.5 kg paneer");
    expect(formatLine({ food: "milk", qty: 2000, unit: "ml", aisle: "dairy & eggs", recipeIds: [] })).toBe("2 L milk");
    expect(formatLine({ food: "eggs", qty: 6, unit: null, aisle: "dairy & eggs", recipeIds: [] })).toBe("6 eggs");
    expect(formatLine({ food: "salt", qty: null, unit: null, aisle: "spices", recipeIds: [] })).toBe("salt — to taste");
  });

  it("groups by the eight PRD aisles in order and drops empties", () => {
    const groups = groupByAisle(mergeGroceryLines(one("r1", [ing("r1", "3 onions"), ing("r1", "2 cups milk")])));
    expect(groups.map((g) => g.aisle)).toEqual(["produce", "dairy & eggs"]); // PRD order, produce first
    expect(GROCERY_AISLES).toEqual([
      "produce", "meat & seafood", "dairy & eggs", "bakery", "pantry", "frozen", "spices", "other",
    ]);
  });

  it("copy text excludes pantry-skipped items and carries headings", () => {
    const text = renderShoppingText([
      { aisle: "produce", items: [{ display: "3 onions", pantrySkip: false }] },
      { aisle: "dairy & eggs", items: [{ display: "2 L milk", pantrySkip: false }, { display: "12 eggs", pantrySkip: true }] },
    ]);
    expect(text).toContain("PRODUCE");
    expect(text).toContain("[ ] 3 onions");
    expect(text).toContain("[ ] 2 L milk");
    expect(text).not.toContain("12 eggs"); // already in the pantry
  });
});
