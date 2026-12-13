/**
 * WP-4.8 / AG04 (R3) — The Weekly Reviewer's registry tools (PRD 7.2 rows
 * `get_memory`, `list_outcomes`, `write_memory`, `update_scoring_weights`).
 *
 * Levels are fixed by the manifest and the registry rejects a mismatch, so this
 * file cannot widen what the reviewer may do. What it adds to the live team:
 *  - `write_memory` (A): goes through the single guarded writer in
 *    src/lib/agents/memory.ts — a health fact in the entry is refused HERE, and
 *    the refusal text tells the agent to use the review-card flow (PRD 7.5).
 *  - `update_scoring_weights` (A): bounded 0.5x–2x, and the write is attributed
 *    to the calling run, which the weight service checks is a reviewer run.
 *  - `get_memory` / `list_outcomes` (R): flags and counts for the household in
 *    the call context — never a household taken from tool input (PRD 10.2).
 *
 * Both A tools return the exact previous state as `undoPayload` so AG05 undo can
 * restore it (see src/lib/agents/undo.ts).
 */
import { and, eq } from "drizzle-orm";
import { scoringWeight as scoringWeightTable } from "../../../db/schema";
import type { ToolImplementation } from "../../../agent/tools/registry";
import type { Db } from "../db";
import {
  MEMORY_TYPES,
  MemoryError,
  MemoryHealthFactRejected,
  deleteMemoryEntry,
  listMemory,
  writeMemoryEntry,
} from "./memory";
import { WeightError, listScoringWeights, setScoringWeight } from "./weights";
import { analyzeLastCompletedWeek } from "./review";

type Schema = ToolImplementation["jsonSchema"];

const WRITE_MEMORY_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    memberId: { type: "string" },
    type: { type: "string", enum: [...MEMORY_TYPES] },
    value: {},
    source: { type: "string", minLength: 3, maxLength: 120 },
  },
  required: ["type", "value", "source"],
} as unknown as Schema;

const UPDATE_WEIGHTS_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    weights: {
      type: "array",
      minItems: 1,
      maxItems: 50,
      items: {
        type: "object",
        additionalProperties: false,
        properties: { key: { type: "string", minLength: 1, maxLength: 120 }, value: { type: "number" } },
        required: ["key", "value"],
      },
    },
  },
  required: ["weights"],
} as unknown as Schema;

function refusal(code: string, message: string) {
  return { result: { ok: false as const, code, message } };
}

export function reviewerToolImplementations(db: Db): ToolImplementation[] {
  const getMemory: ToolImplementation = {
    name: "get_memory",
    level: "R",
    jsonSchema: { type: "object", additionalProperties: false, properties: {} } as unknown as Schema,
    async handler(_input, call) {
      const entries = await listMemory(db, call.householdId);
      return {
        result: {
          ok: true,
          count: entries.length,
          entries: entries.map((e) => ({
            id: e.id,
            memberId: e.memberId,
            memberName: e.memberName,
            recipeName: e.recipeName,
            type: e.type,
            value: e.value,
            source: e.source,
          })),
        },
      };
    },
  };

  const listOutcomes: ToolImplementation = {
    name: "list_outcomes",
    level: "R",
    jsonSchema: { type: "object", additionalProperties: false, properties: {} } as unknown as Schema,
    async handler(_input, call) {
      const review = await analyzeLastCompletedWeek(db, call.householdId, call.now);
      if (!review) return { result: { ok: true, reviewed: false, note: "no completed accepted week to review yet" } };
      return { result: { ok: true, reviewed: true, ...review.counts, weekStart: review.weekStart } };
    },
  };

  const writeMemory: ToolImplementation = {
    name: "write_memory",
    level: "A",
    jsonSchema: WRITE_MEMORY_SCHEMA,
    async handler(input, call) {
      try {
        const created = await writeMemoryEntry(db, {
          householdId: call.householdId,
          memberId: typeof input.memberId === "string" ? input.memberId : null,
          type: String(input.type),
          value: input.value,
          source: String(input.source),
        });
        // Undo for a new entry is its soft delete; the row id is the previous state.
        return { result: { ok: true, id: created.id, type: created.type }, undoPayload: { deletedEntryId: created.id } };
      } catch (e) {
        if (e instanceof MemoryHealthFactRejected) return refusal(e.code, e.message);
        if (e instanceof MemoryError) return refusal(e.code, e.message);
        throw e;
      }
    },
  };

  const updateWeights: ToolImplementation = {
    name: "update_scoring_weights",
    level: "A",
    jsonSchema: UPDATE_WEIGHTS_SCHEMA,
    async handler(input, call) {
      const list = Array.isArray(input.weights) ? (input.weights as unknown[]) : [];
      const before = await listScoringWeights(db, call.householdId);
      const known = new Map(before.map((w) => [w.key, w.value]));
      const applied: { key: string; from: number | null; to: number; clamped: boolean }[] = [];
      try {
        for (const item of list) {
          const key = (item as { key?: unknown })?.key;
          const value = (item as { value?: unknown })?.value;
          if (typeof key !== "string" || typeof value !== "number") {
            return refusal("invalid_input", "each weight needs a string key and a number value");
          }
          const w = await setScoringWeight(db, {
            householdId: call.householdId,
            key,
            value,
            runId: call.runId,
          });
          applied.push({ key, from: known.get(key) ?? null, to: w.value, clamped: w.value !== value });
        }
      } catch (e) {
        if (e instanceof WeightError) return refusal(e.code, e.message);
        throw e;
      }
      return {
        result: { ok: true, applied: applied.length, weights: applied },
        undoPayload: { previous: applied.map((a) => ({ key: a.key, value: a.from })) },
      };
    },
  };

  return [getMemory, listOutcomes, writeMemory, updateWeights];
}

/** Undo support used by src/lib/agents/undo.ts. */
export async function revertWriteMemory(db: Db, householdId: string, payload: unknown): Promise<boolean> {
  const id = (payload as { deletedEntryId?: unknown })?.deletedEntryId;
  if (typeof id !== "string") return false;
  try {
    await deleteMemoryEntry(db, householdId, id);
    return true;
  } catch (e) {
    if (e instanceof MemoryError) return false;
    throw e;
  }
}

export async function revertUpdateScoringWeights(
  db: Db,
  householdId: string,
  runId: string,
  payload: unknown,
): Promise<boolean> {
  const previous = (payload as { previous?: unknown })?.previous;
  if (!Array.isArray(previous)) return false;
  for (const p of previous as { key?: unknown; value?: unknown }[]) {
    if (typeof p?.key !== "string") return false;
    // "null" means the key did not exist before; restoring that is a delete of
    // the row the reviewer created, so the weight goes back to the default 1.0.
    if (p.value === null || p.value === undefined) {
      await clearScoringWeight(db, householdId, p.key);
    } else if (typeof p.value === "number") {
      await setScoringWeight(db, { householdId, key: p.key, value: p.value, runId });
    }
  }
  return true;
}

async function clearScoringWeight(db: Db, householdId: string, key: string): Promise<void> {
  await db.delete(scoringWeightTable).where(and(eq(scoringWeightTable.householdId, householdId), eq(scoringWeightTable.key, key)));
}
