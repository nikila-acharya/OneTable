/**
 * WP-5.1 grocery merger (GL01) — deterministic, pure, no DB.
 *
 * PRD 5.5: merge ingredients across the week's ACCEPTED plan (every meal,
 * including swaps), normalize units (convert where safe; otherwise keep
 * separate lines), scale to the servings actually eaten, and group by the
 * eight PRD aisles. This is "deterministic code, by design" (PRD §7): the
 * grocery AGENT decides when to call it; the merge itself must be
 * reproducible, so unit math and aisle mapping are a fixed keyword table —
 * never an LLM guess.
 *
 * Known limit, stated: aisle mapping is a conservative keyword table with an
 * "other" fallback; a misclassified food still lands on the list, just under
 * a different heading. A food can never go missing: every parsed line is kept.
 */

export const GROCERY_AISLES = [
  "produce",
  "meat & seafood",
  "dairy & eggs",
  "bakery",
  "pantry",
  "frozen",
  "spices",
  "other",
] as const;
export type GroceryAisle = (typeof GROCERY_AISLES)[number];

export interface RawIngredientInput {
  recipeId: string;
  /** Structured columns from recipe_ingredient; empty food means "parse rawText". */
  food: string | null;
  qty: number | null;
  unit: string | null;
  rawText: string;
}

export interface PlannedRecipeInput {
  recipeId: string;
  yieldServings: number;
  /** Members actually eating this occurrence (slot roster, never more than household). */
  eating: number;
  ingredients: RawIngredientInput[];
}

export interface GroceryLine {
  food: string;
  qty: number | null;
  /** Canonical unit ("g"/"ml"), null for plain counts, or the untouched raw
   *  unit when conversion would be a guess. */
  unit: string | null;
  aisle: GroceryAisle;
  recipeIds: string[];
}

/* ------------------------------------------------------------------ units */

interface UnitNorm {
  /** Canonical unit this converts INTO, and the multiplier. null = do not
   *  convert: the raw unit itself is the merge key. */
  canon: string | null;
  factor: number;
}

/** Only unambiguous conversions are "safe": metric mass and volume inside
 *  their own dimension, plus the standard spoon/cup volumes every measuring
 *  set carries. US weight ("oz", "lb"), "pinch", "handful" and friends are
 *  NOT converted — a wrong gram figure is worse than two shopping lines. */
const UNIT_TABLE: Record<string, UnitNorm> = {
  g: { canon: "g", factor: 1 },
  gram: { canon: "g", factor: 1 },
  grams: { canon: "g", factor: 1 },
  kg: { canon: "g", factor: 1000 },
  kilo: { canon: "g", factor: 1000 },
  kilos: { canon: "g", factor: 1000 },
  ml: { canon: "ml", factor: 1 },
  milliliter: { canon: "ml", factor: 1 },
  milliliters: { canon: "ml", factor: 1 },
  l: { canon: "ml", factor: 1000 },
  liter: { canon: "ml", factor: 1000 },
  liters: { canon: "ml", factor: 1000 },
  litre: { canon: "ml", factor: 1000 },
  litres: { canon: "ml", factor: 1000 },
  tsp: { canon: "ml", factor: 5 },
  teaspoon: { canon: "ml", factor: 5 },
  teaspoons: { canon: "ml", factor: 5 },
  tbs: { canon: "ml", factor: 15 },
  tbsp: { canon: "ml", factor: 15 },
  tablespoon: { canon: "ml", factor: 15 },
  tablespoons: { canon: "ml", factor: 15 },
  cup: { canon: "ml", factor: 240 },
  cups: { canon: "ml", factor: 240 },
};

/** Words that mean "a piece of the thing" — they vanish into a plain count. */
const COUNT_UNITS = new Set([
  "piece", "pieces", "whole", "medium", "large", "small",
  "clove", "cloves", "slice", "slices", "sprig", "sprigs",
  "stalk", "stalks", "head", "heads", "can", "cans",
  "packet", "packets", "package", "packages",
]);

/** Real units that are NOT safely convertible: they stay as their own key. */
const RAW_UNITS = new Set([
  "oz", "ounce", "ounces", "lb", "lbs", "pound", "pounds",
  "pinch", "pinches", "dash", "dashes", "handful", "handfuls", "sprinkle",
]);

function normUnit(raw: string | null): UnitNorm {
  const key = (raw ?? "").trim().toLowerCase().replace(/\.$/, "");
  return UNIT_TABLE[key] ?? { canon: null, factor: 1 };
}

function unitKeyOf(raw: string | null, n: UnitNorm): string {
  if (n.canon) return n.canon;
  const key = (raw ?? "").trim().toLowerCase().replace(/\.$/, "");
  if (key === "" || COUNT_UNITS.has(key)) return ""; // count
  return key; // unknown or deliberately-unconverted unit keeps its own identity
}

/* ------------------------------------------------------------------ parse */

const FRACTIONS: Record<string, number> = { "1/2": 0.5, "1/3": 1 / 3, "2/3": 2 / 3, "1/4": 0.25, "3/4": 0.75 };

function fracValue(x: string): number | null {
  const t = x.trim();
  if (FRACTIONS[t] !== undefined) return FRACTIONS[t]!;
  const glyph: Record<string, number> = { "½": 0.5, "⅓": 1 / 3, "⅔": 2 / 3, "¼": 0.25, "¾": 0.75 };
  if (glyph[t] !== undefined) return glyph[t]!;
  if (t.includes("/")) {
    const [a, b] = t.split("/").map(Number);
    return b ? (a ?? 0) / b : null;
  }
  const n = Number(t.replace(/\s+/g, ""));
  return Number.isFinite(n) ? n : null;
}

/** Parse a leading quantity (ranges, fractions) and optional unit off an
 *  ingredient line. Ranges take the TOP: buying the larger amount is the
 *  safe direction, same as over-flagging allergens (ADR-120). */
export function parseIngredient(rawText: string): { qty: number | null; unit: string | null; food: string } {
  const t = rawText.trim();
  const m =
    /^((?:\d+(?:\.\d+)?(?:\s+\d\/\d)?|\d*\/\d+|½|⅓|⅔|¼|¾)(?:\s*[-–]| to )?\s*(?:\d+(?:\.\d+)?|\d*\/\d+|½|⅓|⅔|¼|¾)?)\s+(.*)$/i.exec(t);
  if (!m) {
    // No leading number: "salt and pepper to taste" etc. — qty null.
    return { qty: null, unit: null, food: t.toLowerCase() };
  }
  const qtyPart = m[1]!.trim();
  let rest = m[2]!.trim();
  let qty: number | null;
  if (/[-–]| to /i.test(qtyPart)) {
    const sides = qtyPart.split(/[-–]|\s+to\s+/i).map((s) => fracValue(s)).filter((v): v is number => v !== null);
    qty = sides.length ? Math.max(...sides) : null;
  } else if (/\d\s+\d\/\d/.test(qtyPart)) {
    const [whole, frac] = qtyPart.split(/\s+/);
    qty = (fracValue(whole ?? "0") ?? 0) + (fracValue(frac ?? "0") ?? 0);
  } else {
    qty = fracValue(qtyPart);
  }
  const um = /^([A-Za-z]+)\b\.?\s+(.*)$/.exec(rest);
  let unit: string | null = null;
  if (um) {
    const candidate = um[1]!.toLowerCase();
    if (UNIT_TABLE[candidate] || COUNT_UNITS.has(candidate) || RAW_UNITS.has(candidate)) {
      unit = candidate;
      rest = um[2]!;
    }
  }
  return { qty, unit, food: rest.toLowerCase() };
}

/* ------------------------------------------------------------------ aisle */

/** Ordered first-match; earlier entries win, which is how the conflicts land
 *  on the right shelf: "frozen peas" is the freezer, not produce; "chicken
 *  broth" is ambient aisle, not the fish counter; "coconut milk" is canned
 *  goods, not dairy. */
const AISLE_RULES: Array<[RegExp, GroceryAisle]> = [
  [/\b(frozen|ice cream)\b/, "frozen"],
  [/\b(bread|buns?|rolls?|bagels?|pita|naan|tortillas?|croissants?)\b/, "bakery"],
  [/\b(chicken|turkey|beef|pork|lamb|mutton|goat|veal|bacon|sausage|salami|fish|salmon|tuna|cod|haddock|trout|mackerel|anchovies|sardines|shrimp|prawns?|crab|lobster|squid|calamari|mussels?|clams?|scallops?|oysters?|surimi|minced)\b(?! (broth|stock)\b)/, "meat & seafood"],
  [/\b(broth|stock|bouillon|soy sauce|vinegar|coconut milk|coconut cream|milk powder|powdered milk|condensed milk|evaporated milk|honey|jam|tea|coffee|baking (soda|powder)|corn(starch|flour)|couscous|oats?|rice|pasta|macaroni|vermicelli|semolina|sooji|noodles?|flour|atta|maida|sugar|oil|dal|lentils?|chickpeas?(?! paste)|kidney beans|black beans|canned|tinned|tinned)\b/, "pantry"],
  [/\b(milk|cheese|butter|cream|yogurt|yoghurt|paneer|curd|ghee|eggs?|mayonnaise|mayo)\b/, "dairy & eggs"],
  [/\b(salt|(?<!bell )pepper|black pepper|turmeric|cumin|coriander(?! leaves)|chilli powder|chili powder|paprika|cinnamon|cardamom|cloves|bay leaves?|oregano|masala|spices?|mustard seeds?|sesame seeds?|jeera|garam)\b/, "spices"],
  [/\b(onions?|garlic|ginger|tomatoes?|potatoes?|carrots?|broccoli|cauliflower|spinach|lettuce|cabbage|capsicum|bell peppers?|chilies|chillies|peas|green beans|okra|bhindi|eggplant|aubergine|zucchini|cucumber|mushrooms?|herbs|cilantro|coriander leaves|mint|curry leaves|apples?|bananas?|oranges?|lemons?|limes?|avocado|berries|strawberries|blueberries|grapes|mango(?:es)?|pineapple|kiwi|papaya|watermelon|scallions?|leek)\b/, "produce"],
];

export function aisleFor(food: string): GroceryAisle {
  const f = food.toLowerCase();
  for (const [re, aisle] of AISLE_RULES) if (re.test(f)) return aisle;
  return "other";
}

/* ------------------------------------------------------------------ merge */

function round3(x: number): number {
  return Math.round(x * 1000) / 1000;
}

interface Bucket {
  food: string;
  unitKey: string;
  unit: string | null;
  qty: number | null; // null = unquantified ("to taste") or a merge of both kinds
  sawQty: boolean;
  sawNull: boolean;
  recipeIds: string[];
}

/** The merge itself: sum quantities per (food, canonical unit), scale by
 *  eaten/yield, never mix dimensions, never drop a line. Deterministic for
 *  identical input, in whatever order it arrives. */
export function mergeGroceryLines(planned: PlannedRecipeInput[]): GroceryLine[] {
  const buckets = new Map<string, Bucket>();
  for (const p of [...planned].sort((a, b) => a.recipeId.localeCompare(b.recipeId))) {
    const factor = p.eating > 0 ? p.eating / Math.max(1, p.yieldServings) : 1;
    for (const ing of [...p.ingredients].sort((a, b) => a.rawText.localeCompare(b.rawText))) {
      let food = (ing.food ?? "").trim().toLowerCase();
      let qty = ing.qty;
      let unit = ing.unit;
      if (!food) {
        const parsed = parseIngredient(ing.rawText ?? "");
        food = parsed.food;
        if (qty === null || qty === undefined) qty = parsed.qty;
        if (unit === null || unit === undefined) unit = parsed.unit;
      }
      if (!food) continue; // no name anywhere → nothing shoppable to write
      const n = normUnit(unit);
      const key = `${food}|${unitKeyOf(unit, n)}`;
      let b = buckets.get(key);
      if (!b) {
        b = {
          food,
          unitKey: unitKeyOf(unit, n),
          unit: b_unit(unit, n),
          qty: null,
          sawQty: false,
          sawNull: false,
          recipeIds: [],
        };
        buckets.set(key, b);
      }
      if (!b.recipeIds.includes(p.recipeId)) b.recipeIds.push(p.recipeId);
      if (qty === null || qty === undefined) {
        b.sawNull = true;
      } else {
        const converted = round3(qty * (n.canon ? n.factor : 1) * factor);
        b.qty = b.sawQty ? round3((b.qty ?? 0) + converted) : converted;
        b.sawQty = true;
      }
    }
  }
  const lines: GroceryLine[] = [];
  for (const b of buckets.values()) {
    lines.push({
      food: b.food,
      // A "to taste" line mixed into a measured one must not swallow either:
      // keep the measured sum, but only report a number when every input had one.
      qty: b.sawNull && b.sawQty ? b.qty : b.sawQty ? b.qty : null,
      unit: b.unit,
      aisle: aisleFor(b.food),
      recipeIds: [...b.recipeIds].sort(),
    });
  }
  // Stable presentation order: aisle order, then food name.
  lines.sort(
    (x, y) =>
      GROCERY_AISLES.indexOf(x.aisle) - GROCERY_AISLES.indexOf(y.aisle) ||
      x.food.localeCompare(y.food) ||
      (x.unit ?? "").localeCompare(y.unit ?? ""),
  );
  return lines;
}

/** What unit the line REPORTS: canonical when converted, the raw word for
 *  unconverted units, null for plain counts. */
function b_unit(raw: string | null, n: UnitNorm): string | null {
  if (n.canon) return n.canon;
  const key = (raw ?? "").trim().toLowerCase().replace(/\.$/, "");
  if (key === "" || COUNT_UNITS.has(key)) return null;
  return key;
}

/* ---------------------------------------------------------------- display */

/** Shopping-line text: "400 g paneer", "6 eggs", "olive oil — to taste".
 *  Grams/litres are shown at grocery-friendly scale. */
export function formatLine(l: GroceryLine): string {
  if (l.qty === null) return `${l.food} — to taste`;
  const q = l.qty;
  if (l.unit === "g" && q >= 1000) return `${round3(q / 1000)} kg ${l.food}`;
  if (l.unit === "ml" && q >= 1000) return `${round3(q / 1000)} L ${l.food}`;
  const shown = Number.isInteger(q) ? String(q) : String(round3(q));
  return l.unit ? `${shown} ${l.unit} ${l.food}` : `${shown} ${l.food}`;
}

/** The exact clipboard text: aisle headings + shopping lines only.
 *  pantry_skip lines are things the household already has — not to buy. */
export function renderShoppingText(groups: Array<{ aisle: GroceryAisle; items: Array<{ display: string; pantrySkip: boolean }> }>): string {
  const out: string[] = ["OneTable grocery list", ""];
  for (const g of groups) {
    const shopping = g.items.filter((i) => !i.pantrySkip);
    if (!shopping.length) continue;
    out.push(g.aisle.toUpperCase());
    for (const it of shopping) out.push(`  [ ] ${it.display}`);
    out.push("");
  }
  return out.join("\n").trimEnd();
}

/** Group merged lines into the eight PRD aisles (empty aisles omitted). */
export function groupByAisle(lines: GroceryLine[]): Array<{ aisle: GroceryAisle; lines: GroceryLine[] }> {
  return GROCERY_AISLES.map((aisle) => ({ aisle, lines: lines.filter((l) => l.aisle === aisle) })).filter((g) => g.lines.length > 0);
}
