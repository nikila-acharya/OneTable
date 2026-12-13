/**
 * R3 slice B (WP-4.7) — the Recipe Scout's box search on the R1 runtime.
 *
 * The scout already had `import_recipe_url` (R1). This adds the READ side the
 * roster names — `list_recipes` / `get_recipe` (both R) — so "find something
 * with okra" answers from the household's own box plus the shared starter
 * library instead of falling through to help. Read-only, so nothing here needs
 * the two-phase approval; the registry still logs every call and derives the
 * tenant from the run context (never from tool input, PRD 10.2).
 */
import { and, asc, eq, ilike, isNull, or } from "drizzle-orm";
import { recipe as recipeTable, recipeIngredient } from "../../../db/schema";
import type { ToolImplementation } from "../../../agent/tools/registry";
import type { Db } from "../db";

type Schema = ToolImplementation["jsonSchema"];

/** LIKE wildcards inside a user query would widen the search on purpose or by
 *  accident; strip them, the substring match is the intent. */
function likeArg(q: string): string {
  return `%${q.replace(/[%_\\]/g, "").trim().slice(0, 60)}%`;
}

/** Words that carry no dish meaning in a search request. */
const STOP_WORDS = new Set([
  "find", "search", "any", "have", "got", "our", "box", "recipes", "recipe",
  "for", "with", "what", "can", "you", "do", "the", "and", "suggest", "ideas",
  "idea", "know", "something", "dish", "meals", "meal", "looking", "want",
 "need", "there", "that", "this", "from", "time", "make", "using", "contains",
 "include", "includes", "some", "anything", "food", "good", "like",
 "use", "try", "would", "could", "please", "help", "see", "show",
 "list", "all", "new", "we", "has", "are", "about", "into", "them",
]);

/**
 * Pull a search term out of a scout message: the longest content word left
 * after stop-word removal. Conservative on purpose — a vague message gets a
 * clarifying question, not a random query that "finds" noise.
 */
export function extractRecipeQuery(message: string): string | null {
  const words = message
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/[^a-z0-9\s'-]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !STOP_WORDS.has(w));
  if (words.length === 0) return null;
  const best = words.reduce((a, b) => (b.length > a.length ? b : a));
  return best.length >= 3 ? best : null;
}

export function scoutSearchToolImplementations(db: Db): ToolImplementation[] {
  const listRecipes: ToolImplementation = {
    name: "list_recipes",
    level: "R",
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        q: { type: "string", minLength: 2, maxLength: 60 },
        limit: { type: "integer", minimum: 1, maximum: 20 },
      },
      required: [],
    } as unknown as Schema,
    async handler(input, call) {
      const q = typeof input.q === "string" ? input.q.trim() : "";
      const limit =
        typeof input.limit === "number" ? Math.min(20, Math.max(1, Math.floor(input.limit))) : 10;
      const visible = or(eq(recipeTable.householdId, call.householdId), isNull(recipeTable.householdId));
      const where = q ? and(visible, ilike(recipeTable.title, likeArg(q))) : visible;
      const rows = await db
        .select({
          id: recipeTable.id,
          title: recipeTable.title,
          totalMin: recipeTable.totalMin,
          householdId: recipeTable.householdId,
        })
        .from(recipeTable)
        .where(where)
        .orderBy(asc(recipeTable.title))
        .limit(limit);
      return {
        result: {
          ok: true,
          query: q || null,
          count: rows.length,
          recipes: rows.map((r) => ({
            id: r.id,
            title: r.title,
            minutes: r.totalMin,
            shared: r.householdId === null,
          })),
        },
      };
    },
  };

  const getRecipe: ToolImplementation = {
    name: "get_recipe",
    level: "R",
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      properties: { recipeId: { type: "string" } },
      required: ["recipeId"],
    } as unknown as Schema,
    async handler(input, call) {
      const recipeId = typeof input.recipeId === "string" ? input.recipeId : "";
      // Tenant rule: the household's own rows PLUS the shared starter library
      // (householdId NULL); anything else is not_visible, never a silent peek.
      const [row] = await db
        .select({
          id: recipeTable.id,
          title: recipeTable.title,
          totalMin: recipeTable.totalMin,
          cuisine: recipeTable.cuisine,
          sourceUrl: recipeTable.sourceUrl,
          householdId: recipeTable.householdId,
        })
        .from(recipeTable)
        .where(
          and(
            eq(recipeTable.id, recipeId),
            or(eq(recipeTable.householdId, call.householdId), isNull(recipeTable.householdId)),
          ),
        );
      if (!row) return { result: { ok: false, code: "not_found" } };
      const ingredients = await db
        .select({ rawText: recipeIngredient.rawText })
        .from(recipeIngredient)
        .where(eq(recipeIngredient.recipeId, row.id))
        .orderBy(asc(recipeIngredient.position))
        .limit(30);
      return {
        result: {
          ok: true,
          recipe: {
            id: row.id,
            title: row.title,
            minutes: row.totalMin,
            cuisine: row.cuisine,
            shared: row.householdId === null,
            hasSource: row.sourceUrl !== null,
            ingredientLines: ingredients.map((i) => i.rawText),
          },
        },
      };
    },
  };

  return [listRecipes, getRecipe];
}
