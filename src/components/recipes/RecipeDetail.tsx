"use client";

/**
 * The recipe screen (RX01): ingredients with servings scaling, the method
 * verbatim with attribution, and cook-mode-lite (step view + timers) closing
 * WP-3.8. The source link opens the original site in a new tab. Fields added
 * by WP-6.1 are optional so an older cached payload still renders.
 */
import { useState } from "react";
import Link from "next/link";
import { CookMode, type CookSlot } from "./CookMode";
import { scaleIngredients } from "@/lib/recipes/scale";
import type { RecipeScaledIngredient, RecipeStepView } from "@/lib/recipes/detail";

export interface DetailView {
  title: string;
  author: string | null;
  sourceUrl: string | null;
  sourceDomain: string | null;
  prepMinutes: number | null;
  cookMinutes: number | null;
  totalMinutes: number | null;
  cuisine: string | null;
  ingredients: string[];
  steps: string[];
  yieldServings?: number;
  method?: RecipeStepView[];
  scalableIngredients?: RecipeScaledIngredient[];
  nutrition?: Record<string, number> | null;
}

export function RecipeDetail({ recipe, cook = null }: { recipe: DetailView; cook?: CookSlot | null }) {
  const base = recipe.yieldServings && recipe.yieldServings > 0 ? recipe.yieldServings : null;
  const [servings, setServings] = useState<number>(base ?? 1);
  // Arrived from a plan slot's Cook link → straight into cook mode (WP-5.4).
  const [cooking, setCooking] = useState<boolean>(Boolean(cook));

  const times = [
    recipe.prepMinutes ? `${recipe.prepMinutes} min prep` : null,
    recipe.cookMinutes ? `${recipe.cookMinutes} min cook` : null,
    recipe.totalMinutes ? `${recipe.totalMinutes} min total` : null,
  ].filter(Boolean);

  const scalable = Boolean(recipe.scalableIngredients?.length && base);
  const ingredients = scalable
    ? scaleIngredients(recipe.scalableIngredients as RecipeScaledIngredient[], servings, base as number)
    : recipe.ingredients;

  const methodSteps: RecipeStepView[] = recipe.method?.length
    ? recipe.method
    : recipe.steps.map((text, i) => ({ position: i + 1, sectionTitle: null, text, timerSeconds: null }));

  const kcal = recipe.nutrition?.kcal;
  const protein = recipe.nutrition?.protein_g;

  return (
    <article aria-label="Recipe">
      <p><Link href="/recipes">← Recipe box</Link></p>
      <h1>{recipe.title}</h1>
      <p className="ot-sub">
        {[recipe.author ? `By ${recipe.author}` : null, recipe.cuisine, times.join(" · ") || null].filter(Boolean).join(" · ")}
      </p>
      {recipe.sourceUrl ? (
        <p>
          Original recipe:{" "}
          <a href={recipe.sourceUrl} target="_blank" rel="noopener noreferrer">
            {recipe.sourceDomain ?? recipe.sourceUrl}
          </a>
        </p>
      ) : null}
      <p className="ot-sub">Private to your household.</p>

      {(typeof kcal === "number" || typeof protein === "number") && (
        <p className="ot-sub" data-testid="nutrition-line">
          Per serving:
          {typeof kcal === "number" ? ` about ${Math.round(kcal)} kcal` : ""}
          {typeof protein === "number" ? `, ${protein.toFixed(1)} g protein` : ""}.
        </p>
      )}

      <h2>Ingredients</h2>
      {scalable && (
        <div className="ot-servings" role="group" aria-label="Servings">
          <button type="button" aria-label="Fewer servings" disabled={servings <= 1} onClick={() => setServings((n) => Math.max(1, n - 1))}>−</button>
          <span aria-live="polite">{servings} serving{servings === 1 ? "" : "s"}</span>
          <button type="button" aria-label="More servings" disabled={servings >= 64} onClick={() => setServings((n) => Math.min(64, n + 1))}>+</button>
          <span className="muted"> (recipe makes {base})</span>
        </div>
      )}
      <ul data-testid="scaled-ingredients">{ingredients.map((i, n) => <li key={n}>{i}</li>)}</ul>

      <h2>Method</h2>
      {methodSteps.length > 0 && (
        <p>
          <button type="button" className="ot-primary" aria-pressed={cooking} onClick={() => setCooking((c) => !c)}>
            {cooking ? "Exit cook mode" : "Start cooking"}
          </button>
        </p>
      )}
      {cooking ? (
        <CookMode steps={methodSteps} ingredients={recipe.ingredients} cook={cook} />
      ) : (
        <ol>{methodSteps.map((s, n) => <li key={n}>{s.text}</li>)}</ol>
      )}
    </article>
  );
}
