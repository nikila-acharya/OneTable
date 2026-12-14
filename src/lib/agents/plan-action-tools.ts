/**
 * R3 slice C1 (WP-4.6) — the Meal Planner agent's remaining roster tools as
 * registry implementations: propose_swap (A) and reflow_week (A).
 *
 * Slice B steered "swap X" to the Plan tab because the only honest executor
 * was the UI. These wrappers close that gap the same way every other agent
 * write works here: they call the SAME service functions the UI calls
 * (actions.ts applySwap/proposeAlternates, outcome.ts reflow draft), so the
 * safety boundary is shared — pool-only choices, locked slots untouched,
 * rule-check rows, action-log undo — never a second, weaker implementation.
 *
 * Levels are manifest-fixed: propose_swap/reflow_week are 'A' ("act, then
 * notify — reversible, low risk"). The swap is undoable (registry row carries
 * the previous recipe; the service row keeps the UI undo working). A reflow
 * draft changes NO meal — it writes a PENDING approval card the household
 * decides on, so "ask me before anything changes" is the default shape even
 * without autonomy settings.
 */
import { and, eq } from "drizzle-orm";
import { plan as planTable, planSlot } from "../../../db/schema";
import type { Db } from "../db";
import type { ToolImplementation } from "../../../agent/tools/registry";
import type { ToolLevel } from "../../../agent/tools/levels";
import { PlanActionError, applySwap, proposeAlternates } from "../planning/actions";
import { OutcomeError, draftReflowForDate } from "../tracking/outcome";

type JsonSchema = ToolImplementation["jsonSchema"];

const DATE_PATTERN = "^\\d{4}-\\d{2}-\\d{2}$";

/** Slot resolution for a swap: exact mealType when named; otherwise dinner is
 *  the swap meal (the Plan tab's own default), else the day's only planned
 *  slot; several non-dinner slots is AMBIGUOUS — refuse, never guess. */
async function resolveSwapSlot(
  db: Db,
  householdId: string,
  date: string,
  mealType: string | null,
): Promise<{ slotId: string; mealType: string; currentRecipeId: string | null } | { error: string }> {
  const rows = await db
    .select({ slot: planSlot })
    .from(planSlot)
    .innerJoin(planTable, eq(planSlot.planId, planTable.id))
    .where(and(eq(planTable.householdId, householdId), eq(planSlot.date, date)))
    .orderBy(planSlot.mealType);
  const filled = rows.map((r) => r.slot).filter((s) => s.sharedRecipeId);
  if (!filled.length) return { error: "no_slot_on_day" };
  if (mealType) {
    const one = filled.find((s) => s.mealType === mealType);
    return one
      ? { slotId: one.id, mealType: one.mealType, currentRecipeId: one.sharedRecipeId }
      : { error: "no_slot_on_day" };
  }
  const dinner = filled.find((s) => s.mealType === "dinner");
  if (dinner) return { slotId: dinner.id, mealType: dinner.mealType, currentRecipeId: dinner.sharedRecipeId };
  if (filled.length === 1) {
    const only = filled[0]!;
    return { slotId: only.id, mealType: only.mealType, currentRecipeId: only.sharedRecipeId };
  }
  return { error: "ambiguous_slot" };
}

export function proposeSwapTool(db: Db, _now: () => Date): ToolImplementation {
  return {
    name: "propose_swap",
    level: "A" as ToolLevel,
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        date: { type: "string", pattern: DATE_PATTERN },
        mealType: { type: "string", enum: ["breakfast", "lunch", "snack", "dinner"] },
      },
      required: ["date"],
    } as unknown as JsonSchema,
    async handler(input, call) {
      const date = String(input.date);
      const mealType = typeof input.mealType === "string" ? input.mealType : null;
      const slot = await resolveSwapSlot(db, call.householdId, date, mealType);
      if ("error" in slot) return { result: { ok: false, code: slot.error, date } };
      try {
        const [alternate] = await proposeAlternates(db, call.householdId, slot.slotId);
        if (!alternate) return { result: { ok: false, code: "no_alternates", date } };
        const applied = await applySwap(db, call.householdId, slot.slotId, alternate.recipeId);
        return {
          result: {
            ok: true,
            date,
            slotId: slot.slotId,
            mealType: slot.mealType,
            to: alternate.recipeId,
            toTitle: alternate.title,
            fromRecipeId: slot.currentRecipeId,
            actionId: applied.actionId,
          },
          undoPayload: {
            kind: "slot_recipe",
            slotId: slot.slotId,
            previousRecipeId: applied.previousRecipeId,
          },
        };
      } catch (e) {
        if (e instanceof PlanActionError) {
          return { result: { ok: false, code: e.code, message: e.message, date } };
        }
        throw e;
      }
    },
  };
}

export function reflowWeekTool(db: Db, _now: () => Date): ToolImplementation {
  return {
    name: "reflow_week",
    level: "A" as ToolLevel,
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      properties: { date: { type: "string", pattern: DATE_PATTERN } },
      required: ["date"],
    } as unknown as JsonSchema,
    async handler(input, call) {
      const date = String(input.date);
      try {
        const draft = await draftReflowForDate(db, call.householdId, date, call.runId);
        if (!draft) {
          return {
            result: {
              ok: false,
              code: "empty_day",
              message: "nothing left to reflow — the day's meals are locked or already marked",
              date,
            },
          };
        }
        return { result: { ok: true, ...draft, date } };
      } catch (e) {
        if (e instanceof OutcomeError) {
          return { result: { ok: false, code: e.code, message: e.message, date } };
        }
        throw e;
      }
    },
  };
}
