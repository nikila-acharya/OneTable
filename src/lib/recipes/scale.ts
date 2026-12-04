/**
 * WP-3.8 close-out (RX01 "servings scaling"): pure helpers to scale a recipe
 * to a different number of servings. Deterministic and dependency-free so the
 * fraction behaviour is unit-testable without a DOM or a database.
 *
 * Rules:
 * - qty is a stored numeric(10,3) or NULL. A NULL qty means the line is free
 *   text ("a pinch of salt") — it is returned VERBATIM, never invented.
 * - Scaled quantities render as kitchen-friendly fractions (1/4, 1/3, 1/2,
 *   2/3, 3/4, halves above 1) and otherwise round to at most 2 decimals.
 * - The unit and food words are untouched: unit arithmetic (tsp→tbsp) belongs
 *   to the grocery merge engine (WP-5.1), not the cook screen.
 */
import type { RecipeScaledIngredient } from "./detail";

export interface ScaleableIngredient {
  rawText: string;
  qty: string | null;
  unit: string | null;
  food: string | null;
}

/** servings ratio with hard sanity bounds; 0/negative/absurd never reach math. */
export function scaleFactor(baseYield: number, targetServings: number): number {
  const base = Math.max(1, Math.round(baseYield));
  const target = Math.min(64, Math.max(1, Math.round(targetServings)));
  return target / base;
}

const FRACS: Array<[number, string]> = [
  [0.125, "1/8"],
  [0.25, "1/4"],
  [1 / 3, "1/3"],
  [0.5, "1/2"],
  [2 / 3, "2/3"],
  [0.75, "3/4"],
];

/** 0.75 → "3/4", 1.5 → "1 1/2", 2.1 → "2.1", 0.03125 → "0.03". */
export function formatQty(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  const whole = Math.floor(n);
  const rest = +(n - whole).toFixed(4);
  for (const [v, label] of FRACS) {
    if (Math.abs(rest - v) < 0.02) return whole > 0 ? `${whole} ${label}` : label;
  }
  if (Math.abs(rest - 1) < 0.02) return String(whole + 1);
  const hundredths = Math.round(rest * 100); // 0..100
  if (hundredths === 0) return whole > 0 ? String(whole) : trim2(n);
  if (hundredths >= 100) return String(whole + 1);
  // Two-digit fraction, one decimal when the last digit is a trailing zero.
  const frac = hundredths % 10 === 0 ? String(hundredths / 10) : String(hundredths).padStart(2, "0");
  return whole > 0 ? `${whole}.${frac}` : `0.${frac}`;
}

function trim2(n: number): string {
  const r = Math.round(n * 100) / 100;
  return String(r === 0 ? n : r);
}

/**
 * One ingredient line at a new servings count. Unparseable qty (null, empty,
 * non-numeric — e.g. "1-2") falls back to the verbatim raw text: an honest
 * unscaled line beats a wrong scaled one.
 */
export function scaleIngredientText(ing: ScaleableIngredient, factor: number): string {
  const qtyNum = ing.qty === null || ing.qty.trim() === "" ? null : Number(ing.qty);
  if (qtyNum === null || !Number.isFinite(qtyNum) || qtyNum <= 0) return ing.rawText;
  if (factor === 1) return ing.rawText;
  const parts = [formatQty(qtyNum * factor), ing.unit ?? "", ing.food ?? ""].filter((p) => p !== "");
  return parts.join(" ").trim() || ing.rawText;
}

/** The whole list scaled (detail view already normalised rows to this shape). */
export function scaleIngredients(items: RecipeScaledIngredient[], targetServings: number, baseYield: number): string[] {
  const factor = scaleFactor(baseYield, targetServings);
  return items.map((it) => scaleIngredientText(it, factor));
}
