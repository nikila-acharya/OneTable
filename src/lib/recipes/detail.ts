/** One recipe in the household's box, with source and times. Scoped to the household; not for recipes still waiting for a check. */
import { and, asc, eq } from "drizzle-orm";
import { recipe, recipeIngredient, recipeNutrients, recipeStep } from "../../../db/schema";
import type { Db } from "../db";
import { RecipeNotFoundError } from "./review";

/** A method step as cook mode needs it: verbatim text plus the timer the parser read. */
export interface RecipeStepView {
  position: number;
  sectionTitle: string | null;
  text: string;
  timerSeconds: number | null;
}

/** An ingredient row in scalable shape (WP-3.8 servings scaling). */
export interface RecipeScaledIngredient {
  rawText: string;
  qty: string | null;
  unit: string | null;
  food: string | null;
}

export interface RecipeDetail {
  id: string;
  title: string;
  author: string | null;
  sourceUrl: string | null;
  sourceDomain: string | null;
  prepMinutes: number | null;
  cookMinutes: number | null;
  totalMinutes: number | null;
  cuisine: string | null;
  parseMethod: "markup" | "llm" | "manual";
  ingredients: string[];
  steps: string[];
  /** RX01 additions: the structured material cook mode renders from. */
  yieldServings: number;
  method: RecipeStepView[];
  scalableIngredients: RecipeScaledIngredient[];
  nutrition: Record<string, number> | null;
}

export async function getRecipeDetail(db: Db, householdId: string, recipeId: string): Promise<RecipeDetail> {
  const [r] = await db
    .select()
    .from(recipe)
    .where(and(eq(recipe.id, recipeId), eq(recipe.householdId, householdId), eq(recipe.status, "ready")));
  if (!r) throw new RecipeNotFoundError();
  const ings = await db.select().from(recipeIngredient).where(eq(recipeIngredient.recipeId, recipeId)).orderBy(asc(recipeIngredient.position));
  const steps = await db.select().from(recipeStep).where(eq(recipeStep.recipeId, recipeId)).orderBy(asc(recipeStep.position));
  const [nut] = await db
    .select({ perServing: recipeNutrients.perServing })
    .from(recipeNutrients)
    .where(eq(recipeNutrients.recipeId, recipeId));
  return {
    id: r.id,
    title: r.title,
    author: r.author,
    sourceUrl: r.sourceUrl,
    sourceDomain: r.sourceDomain,
    prepMinutes: r.prepMin,
    cookMinutes: r.cookMin,
    totalMinutes: r.totalMin,
    cuisine: r.cuisine,
    parseMethod: r.parseMethod,
    ingredients: ings.map((i) => i.rawText),
    steps: steps.map((s) => s.text),
    yieldServings: r.yieldServings,
    method: steps.map((s) => ({ position: s.position, sectionTitle: s.sectionTitle, text: s.text, timerSeconds: s.timerSeconds })),
    scalableIngredients: ings.map((i) => ({ rawText: i.rawText, qty: i.qty, unit: i.unit, food: i.food })),
    nutrition: nut?.perServing ?? null,
  };
}
