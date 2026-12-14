/**
 * R3 slice C2 (WP-4.10 / AG06) — household agent settings, the service layer.
 *
 * One read path (`loadAgentSettings`, synthesizes PRD defaults for a missing
 * row) and one write path (`updateAgentSettings`, partial PATCH-style update +
 * upsert). This module is the VALIDATION AUTHORITY for the AG06 page; the
 * route handler stays thin and the registry keeps its own construction-time
 * guard as defense in depth:
 *
 * - PRD 7.2, autonomy bullet: tools move DOWN only, A -> P. The only accepted
 *   `askFirstTools` content is a set of manifest-level-A tool NAMES. A name at
 *   any other level (P, R, X, Team, unknown) is a hard 400 — an attempt to
 *   "move up" is expressed as the ABSENCE of a demotion (reverting to the
 *   manifest default), never as an override value.
 * - `agentPaused` sets household.agent_paused (the WP-0.2 column the
 *   dispatcher already guards on). Pause turns off ALL agent runs; the app
 *   keeps working by hand — enforcement lives at the two run entry points
 *   (chat route guard, dispatcher scan/cycle), not in this file.
 * - quiet hours + nudge cap are stored here because AG06 names ONE settings
 *   page; WP-6.2 (R5) enforces them when the nudge engine ships. The bounds
 *   are the DB checks (0..1440 minutes, cap 0..24).
 */
import { eq } from "drizzle-orm";
import {
  household as householdTable,
  householdAgentSettings,
} from "../../../db/schema";
import type { Db } from "../db";
import { TOOL_MANIFEST, isToolName, levelOf, type ToolName } from "../../../agent/tools/manifest";
import type { AutonomyOverrides } from "../../../agent/tools/registry";

export interface AgentSettingsView {
  agentPaused: boolean;
  askFirstTools: string[];
  weeklyRunWeekday: number;
  weeklyRunHour: number;
  quietStartMinute: number;
  quietEndMinute: number;
  nudgeCapPerDay: number;
}

/** The manifest-A tool names, sorted — exactly the set the AG06 page may
 *  offer ("ask me first" toggles). R/P/X/Team tools are absent by design:
 *  movement down only, and nothing ever leaves X (PRD 7.2). */
export const DEMOTABLE_TOOLS: string[] = (Object.keys(TOOL_MANIFEST) as ToolName[])
  .filter((n) => TOOL_MANIFEST[n] === "A")
  .sort();

/** PRD defaults; an absent row means exactly these. */
export const DEFAULT_AGENT_SETTINGS: Omit<AgentSettingsView, "agentPaused"> = {
  askFirstTools: [],
  weeklyRunWeekday: 0,
  weeklyRunHour: 9,
  quietStartMinute: 21 * 60,
  quietEndMinute: 7 * 60,
  nudgeCapPerDay: 2,
};

export class AgentSettingsError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "AgentSettingsError";
  }
}

export async function loadAgentSettings(db: Db, householdId: string): Promise<AgentSettingsView & { exists: boolean }> {
  const [hh] = await db
    .select({ agentPaused: householdTable.agentPaused })
    .from(householdTable)
    .where(eq(householdTable.id, householdId));
  if (!hh) throw new AgentSettingsError("household_not_found");
  const [row] = await db
    .select()
    .from(householdAgentSettings)
    .where(eq(householdAgentSettings.householdId, householdId));
  if (!row) return { agentPaused: hh.agentPaused, ...DEFAULT_AGENT_SETTINGS, exists: false };
  return {
    agentPaused: hh.agentPaused,
    askFirstTools: [...row.askFirstTools].sort(),
    weeklyRunWeekday: row.weeklyRunWeekday,
    weeklyRunHour: row.weeklyRunHour,
    quietStartMinute: row.quietStartMinute,
    quietEndMinute: row.quietEndMinute,
    nudgeCapPerDay: row.nudgeCapPerDay,
    exists: true,
  };
}

export interface AgentSettingsPatch {
  agentPaused?: unknown;
  askFirstTools?: unknown;
  weeklyRunWeekday?: unknown;
  weeklyRunHour?: unknown;
  quietStartMinute?: unknown;
  quietEndMinute?: unknown;
  nudgeCapPerDay?: unknown;
}

function bad(field: string): never {
  throw new AgentSettingsError(`invalid_${field}`);
}

/** Pure validation of one proposed patch (throws AgentSettingsError). Kept
 *  separate from the write so the unit tests pin every rejection without a
 *  database, and the route maps codes straight to 400s. */
export function validateAgentSettingsPatch(patch: AgentSettingsPatch): {
  agentPaused?: boolean;
  askFirstTools?: string[];
  weeklyRunWeekday?: number;
  weeklyRunHour?: number;
  quietStartMinute?: number;
  quietEndMinute?: number;
  nudgeCapPerDay?: number;
} {
  const out: ReturnType<typeof validateAgentSettingsPatch> = {};

  if (patch.agentPaused !== undefined) {
    if (typeof patch.agentPaused !== "boolean") bad("agentPaused");
    out.agentPaused = patch.agentPaused;
  }

  if (patch.askFirstTools !== undefined) {
    const v = patch.askFirstTools;
    if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) bad("askFirstTools");
    const names = [...new Set(v as string[])];
    for (const n of names) {
      // PRD 7.2: only a manifest-A tool can appear. Anything else is a
      // promotion, an X escape, or an invented name — all 400, never stored.
      if (!isToolName(n) || levelOf(n) !== "A") bad("askFirstTools");
    }
    out.askFirstTools = names.sort();
  }

  const intIn = (raw: unknown, min: number, max: number, field: string): number => {
    if (typeof raw !== "number" || !Number.isInteger(raw) || raw < min || raw > max) bad(field);
    return raw as number;
  };
  if (patch.weeklyRunWeekday !== undefined) out.weeklyRunWeekday = intIn(patch.weeklyRunWeekday, 0, 6, "weeklyRunWeekday");
  if (patch.weeklyRunHour !== undefined) out.weeklyRunHour = intIn(patch.weeklyRunHour, 0, 23, "weeklyRunHour");
  if (patch.quietStartMinute !== undefined) out.quietStartMinute = intIn(patch.quietStartMinute, 0, 1440, "quietStartMinute");
  if (patch.quietEndMinute !== undefined) out.quietEndMinute = intIn(patch.quietEndMinute, 0, 1440, "quietEndMinute");
  if (patch.nudgeCapPerDay !== undefined) out.nudgeCapPerDay = intIn(patch.nudgeCapPerDay, 0, 24, "nudgeCapPerDay");

  return out;
}

/** Partial update; upserts on first write. Returns the full fresh view. */
export async function updateAgentSettings(
  db: Db,
  householdId: string,
  patch: AgentSettingsPatch,
): Promise<AgentSettingsView & { exists: boolean }> {
  const clean = validateAgentSettingsPatch(patch);
  const { agentPaused, ...rest } = clean;

  if (Object.keys(rest).length > 0) {
    await db
      .insert(householdAgentSettings)
      .values({ householdId, ...rest })
      .onConflictDoUpdate({ target: householdAgentSettings.householdId, set: { ...rest, updatedAt: new Date() } });
  }
  if (agentPaused !== undefined) {
    await db.update(householdTable).set({ agentPaused }).where(eq(householdTable.id, householdId));
  }
  return loadAgentSettings(db, householdId);
}

/** The pure mapping: stored names -> registry overrides. Re-checked against
 *  the manifest here, so a row poisoned by hand (or by an older release) can
 *  never widen the surface — an unmappable name is simply not demoted, and
 *  the ToolRegistry constructor would throw on one anyway. */
export function autonomyOverridesFrom(askFirstTools: readonly string[]): AutonomyOverrides {
  const out: Record<string, "P"> = {};
  for (const n of askFirstTools) {
    if (isToolName(n) && levelOf(n) === "A") out[n] = "P";
  }
  return out as AutonomyOverrides;
}

/** The autonomy overrides for buildTeamRegistry (see autonomyOverridesFrom). */
export async function autonomyOverridesFor(db: Db, householdId: string): Promise<AutonomyOverrides> {
  const [row] = await db
    .select({ askFirstTools: householdAgentSettings.askFirstTools })
    .from(householdAgentSettings)
    .where(eq(householdAgentSettings.householdId, householdId));
  return autonomyOverridesFrom(row?.askFirstTools ?? []);
}
