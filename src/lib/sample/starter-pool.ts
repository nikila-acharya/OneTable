/**
 * WP-7.1 — read-only view of the starter library as planner recipes.
 *
 * Deliberately NOT loadRecipePool(): that applies member allergen/diet
 * filters, and the sample week has no members (and must not invent any). The
 * conversion here mirrors pool.ts's row->Recipe mapping exactly (ordered by id
 * so the seeded RNG indexes the same list on every call, same ingredients and
 * nutrition sources, same `no_nutrients` exclusion for anything unbanded —
 * a starter row that somehow lacks a rollup is skipped, never guessed at).
 * No writes occur on any path.
 */
import { and, eq, inArray, isNull } from "drizzle-orm";
import { recipe, recipeIngredient, recipeNutrients } from "../../../db/schema";
import type { Db } from "../db";
import type { Recipe } from "../planner";
import { toAllergens } from "../health/allergen-vocabulary";

export interface StarterPool {
  recipes: Recipe[];
  /** titles skipped for a missing calorie rollup — surfaced nowhere today, kept honest in code */
  skippedNoNutrients: string[];
}

export async function loadStarterRecipes(db: Db): Promise<StarterPool> {
  const rows = await db
    .select()
    .from(recipe)
    .where(
      and(
        eq(recipe.visibility, "starter"),
        eq(recipe.status, "ready"),
        isNull(recipe.takedownAt),
      ),
    )
    .orderBy(recipe.id);

  if (!rows.length) return { recipes: [], skippedNoNutrients: [] };

  const ids = rows.map((r) => r.id);
  const [ingredientRows, nutrientRows] = await Promise.all([
    db
      .select({
        recipeId: recipeIngredient.recipeId,
        rawText: recipeIngredient.rawText,
        uncertainAllergenTags: recipeIngredient.uncertainAllergenTags,
      })
      .from(recipeIngredient)
      .where(inArray(recipeIngredient.recipeId, ids)),
    db
      .select({ recipeId: recipeNutrients.recipeId, perServing: recipeNutrients.perServing })
      .from(recipeNutrients)
      .where(inArray(recipeNutrients.recipeId, ids)),
  ]);

  const ingredients = new Map<string, string[]>();
  const allergenTags = new Map<string, string[]>();
  for (const i of ingredientRows) {
    if (!ingredients.has(i.recipeId)) {
      ingredients.set(i.recipeId, []);
      allergenTags.set(i.recipeId, []);
    }
    ingredients.get(i.recipeId)!.push(i.rawText);
    allergenTags.get(i.recipeId)!.push(...(i.uncertainAllergenTags ?? []));
  }
  const kcal = new Map<string, number>();
  for (const n of nutrientRows) {
    const v = (n.perServing as Record<string, number> | null)?.kcal;
    if (typeof v === "number" && v > 0) kcal.set(n.recipeId, Math.round(v));
  }

  const recipes: Recipe[] = [];
  const skippedNoNutrients: string[] = [];
  for (const r of rows) {
    const energy = kcal.get(r.id);
    if (!energy) {
      skippedNoNutrients.push(r.title);
      continue;
    }
    recipes.push({
      id: r.id,
      name: r.title,
      servings: r.yieldServings,
      prepMinutes: r.prepMin ?? 0,
      cookMinutes: r.cookMin ?? 0,
      ingredients: ingredients.get(r.id) ?? [],
      caloriesPerServing: energy,
      // Uncertain tags are treated as PRESENT (fail safe), same as pool.ts, so
      // the label a visitor sees is the label the product would show.
      allergens: toAllergens(allergenTags.get(r.id) ?? []),
      isOwnSource: false,
      mealTypes: r.mealTypes,
    });
  }
  return { recipes, skippedNoNutrients };
}
