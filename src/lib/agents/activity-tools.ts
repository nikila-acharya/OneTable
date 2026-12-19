/**
 * WP-6.3/WP-6.4 / agent 6 (R5 slice E2) — the Activity & Tips agent's
 * registry tools. Levels are fixed by the manifest (src/agent/tool-registry.ts:
 * get_tips R, record_checkin A reversible, set_activity_goal P) and the
 * registry rejects a mismatch, so this file cannot widen what agent 6 does.
 *
 * Engine-owned copy like every other write: the agent never authors tip text
 * (HT01 word-for-word + source) and never invents target numbers (HHS bands
 * from rules/activity_guidelines.yaml; out-of-band targets are refused).
 *
 * Undo (A tools, PRD 7.8): record_checkin carries the EXACT previous row
 * state in undoPayload — re-answering an existing check-in restores the old
 * answer instead of deleting it (see the reverter in agents/persistence.ts).
 */
import { eq } from "drizzle-orm";
import { household as householdTable } from "../../../db/schema";
import type { ToolImplementation } from "../../../agent/tools/registry";
import type { Db } from "../db";
import {
  ActivityError,
  CHECKIN_STATUSES,
  householdActivityState,
  recordCheckin,
  setActivityGoal,
  type ActivityBand,
  type CheckinStatus,
} from "../activity/service";
import { listTips } from "../activity/tips";
import { weekStartOf } from "./nudges";

type JsonSchema = ToolImplementation["jsonSchema"];

export async function householdTimezone(db: Db, householdId: string): Promise<string> {
  const [hh] = await db.select({ tz: householdTable.timezone }).from(householdTable).where(eq(householdTable.id, householdId));
  return hh?.tz ?? "UTC";
}

// `type`, not `interface`: undoPayload needs an index-signature-compatible
// JSON shape, and TS grants implicit index signatures to type aliases only.
export type CheckinUndoEntry = {
  memberId: string;
  weekStart: string;
  prevStatus: string | null;
  prevNote: string | null;
};

export function activityToolImplementations(db: Db, now: () => Date = () => new Date()): ToolImplementation[] {
  const getTips: ToolImplementation = {
    name: "get_tips",
    level: "R",
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      properties: { query: { type: "string", maxLength: 300 } },
    } as unknown as JsonSchema,
    async handler(input, call) {
      const q = typeof input.query === "string" ? input.query : "";
      const res = await listTips(db, { query: q, limit: 4 });
      return {
        result: {
          ok: true,
          tips: res.tips.map((t) => ({
            text: t.text,
            sourceLabel: t.sourceLabel,
            sourceUrl: t.sourceUrl,
            origin: t.origin,
          })),
          hiddenPoolCount: res.hiddenPool,
          householdId: call.householdId,
        },
      };
    },
  };

  const recordCheckinTool: ToolImplementation = {
    name: "record_checkin",
    level: "A",
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        member_ids: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 20 },
        status: { type: "string", enum: [...CHECKIN_STATUSES] },
      },
      required: ["member_ids", "status"],
    } as unknown as JsonSchema,
    async handler(input, call) {
      const status = String(input.status ?? "") as CheckinStatus;
      if (!CHECKIN_STATUSES.includes(status)) return { result: { ok: false, code: "bad_status" } };
      const ids = (input.member_ids as string[]).slice(0, 20);
      if (!ids.length) return { result: { ok: false, code: "no_members" } };
      const tz = await householdTimezone(db, call.householdId);
      const at = now();
      const weekStart = weekStartOf(at, tz);
      const state = await householdActivityState(db, call.householdId, tz, at);
      const byId = new Map(state.map((s) => [s.memberId, s]));
      const undo: CheckinUndoEntry[] = [];
      let created = 0;
      let updated = 0;
      const names: string[] = [];
      for (const id of ids) {
        const s = byId.get(id);
        if (!s) return { result: { ok: false, code: "member_not_found" } };
        // Capture prior row state BEFORE the write so undo restores exactly.
        undo.push({ memberId: id, weekStart, prevStatus: s.checkin?.status ?? null, prevNote: null });
        const r = await recordCheckin(db, { householdId: call.householdId, memberId: id, weekStart, status });
        if (r.created) created += 1;
        else updated += 1;
        names.push(s.name);
      }
      return {
        result: { ok: true, weekStart, created, updated, names },
        undoPayload: { entries: undo },
      };
    },
  };

  const setActivityGoalTool: ToolImplementation = {
    name: "set_activity_goal",
    level: "P",
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        member_id: { type: "string" },
        band: { type: "string", enum: ["adult", "child", "under6"] },
        minutes_per_week: { type: "integer", minimum: 0, maximum: 3000 },
        strength_days: { type: "integer", minimum: 0, maximum: 7 },
      },
      required: ["member_id", "band"],
    } as unknown as JsonSchema,
    async handler(input, call) {
      try {
        const tz = await householdTimezone(db, call.householdId);
        const at = now();
        const r = await setActivityGoal(db, {
          householdId: call.householdId,
          memberId: String(input.member_id),
          weekStart: weekStartOf(at, tz),
          band: String(input.band) as ActivityBand,
          minutesPerWeek: input.minutes_per_week === undefined ? undefined : Number(input.minutes_per_week),
          strengthDays: input.strength_days === undefined ? undefined : Number(input.strength_days),
          at,
        });
        return { result: { ok: true, goalId: r.goalId, created: r.created } };
      } catch (e) {
        if (e instanceof ActivityError) return { result: { ok: false, code: e.code, message: e.message } };
        throw e;
      }
    },
  };

  return [getTips, recordCheckinTool, setActivityGoalTool];
}
