/**
 * WP-6.3 / EX01+EX02 (R5 slice E2) — activity service.
 *
 * What this file owns:
 *  - rules/activity_guidelines.yaml as the ONLY target source (PRD 6.2: rules
 *    are data). Fail-closed loader: a malformed band throws; the agent and the
 *    settings UI then refuse instead of guessing numbers.
 *  - Age-band resolution from member.birthYm (never an exact DOB exists).
 *  - The opt-in goal row (EX01 "opt-in, per member"): adult targets must land
 *    INSIDE the HHS band; children get the 60-min-a-day guidance (stored as
 *    the weekly equivalent, displayed daily); under-6s get NO numeric target
 *    anywhere (PRD: none in MVP).
 *  - The manual weekly check-in (EX02): met / partly / not this week, one row
 *    per member-week (re-answering overwrites — it is this week's answer).
 *
 * Deliberate absences (PRD-pinned, not oversight):
 *  - No calorie-burn estimates and no "exercise vs calories" framing: EX01/5.6
 *    is movement guidance, and the banned-copy list applies at runtime too.
 *  - No guilt vocabulary: 'not_this_week' is a factual state, and every copy
 *    string here is neutral.
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { parse as parseYaml } from "yaml";
import { and, eq } from "drizzle-orm";
import {
  activityCheckin as activityCheckinTable,
  activityGoal as activityGoalTable,
  member as memberTable,
} from "../../../db/schema";
import type { Db } from "../db";
import { RULES_DIR } from "../rules";
import { weekStartOf } from "../agents/nudges";

export const ACTIVITY_FILE = "activity_guidelines.yaml";

export type ActivityBand = "adult" | "child" | "under6";

export interface ActivityGuidelines {
  version: string;
  adult: {
    minutesPerWeekMin: number;
    minutesPerWeekMax: number;
    strengthDaysMin: number;
    strengthDaysMax: number;
    source: { name: string; url: string };
  };
  child: {
    minutesPerDay: number;
    daysPerWeekMin: number;
    source: { name: string; url: string };
  };
  under6: {
    // PRD 5.6: "no numeric target in MVP; show the general guidance to be
    // active throughout the day [Proposed]" — guidance text only.
    guidance: string;
    source: { name: string; url: string };
  };
}

let cache: { key: string; value: ActivityGuidelines } | null = null;

function num(params: Record<string, unknown> | undefined, key: string, file: string, id: string): number {
  const v = Number(params?.[key]);
  if (!Number.isFinite(v)) throw new Error(`${file}: ${id} lacks numeric param ${key}`);
  return v;
}

/** Load + validate the HHS band table. Cached by content hash (dev/tests
 *  edits apply without restart; prod restarts re-read anyway). */
export function loadActivityGuidelines(dir: string = RULES_DIR): ActivityGuidelines {
  const file = path.join(dir, ACTIVITY_FILE);
  if (!fs.existsSync(file)) {
    throw new Error(`activity guidelines missing: ${file} (PRD 6.2: rules are data)`);
  }
  const raw = fs.readFileSync(file, "utf8");
  const key = createHash("sha256").update(raw).digest("hex");
  if (cache && cache.key === key) return cache.value;

  const doc = parseYaml(raw) as { rules?: unknown[] } | null;
  const list = Array.isArray(doc?.rules) ? doc.rules : null;
  if (!list) throw new Error(`${ACTIVITY_FILE}: expected a { rules: [...] } envelope`);

  type Row = { id: string; params: Record<string, unknown>; source: { name: string; url: string } };
  const rows: Row[] = list.map((r, i) => {
    const row = r as Record<string, unknown>;
    const id = typeof row.id === "string" ? row.id : "";
    if (!id) throw new Error(`${ACTIVITY_FILE}: rule #${i} has no id`);
    const src = row.source as Record<string, unknown> | undefined;
    if (!src || typeof src.name !== "string" || !src.name || typeof src.url !== "string" || !src.url) {
      throw new Error(`${ACTIVITY_FILE}: ${id} lacks source.name/source.url (CI gate 6.2)`);
    }
    return { id, params: (row.params ?? {}) as Record<string, unknown>, source: { name: src.name, url: src.url } };
  });

  const adultRow = rows.find((r) => r.id.startsWith("EX-adult-band"));
  const childRow = rows.find((r) => r.id.startsWith("EX-child-band"));
  const u6Row = rows.find((r) => r.id.startsWith("EX-under6"));
  if (!adultRow || !childRow || !u6Row) {
    throw new Error(`${ACTIVITY_FILE}: expected EX-adult-band, EX-child-band and EX-under6 rows`);
  }

  const minutesPerWeekMin = num(adultRow.params, "minutes_per_week_min", ACTIVITY_FILE, adultRow.id);
  const minutesPerWeekMax = num(adultRow.params, "minutes_per_week_max", ACTIVITY_FILE, adultRow.id);
  const strengthDaysMin = num(adultRow.params, "strength_days_min", ACTIVITY_FILE, adultRow.id);
  const strengthDaysMax = num(adultRow.params, "strength_days_max", ACTIVITY_FILE, adultRow.id);
  if (minutesPerWeekMin < 75 || minutesPerWeekMax < minutesPerWeekMin || minutesPerWeekMax > 600) {
    throw new Error(`${ACTIVITY_FILE}: adult minutes band ${minutesPerWeekMin}-${minutesPerWeekMax} is not plausible`);
  }
  if (strengthDaysMin < 1 || strengthDaysMax < strengthDaysMin || strengthDaysMax > 7) {
    throw new Error(`${ACTIVITY_FILE}: adult strength-day bounds are not plausible`);
  }
  const minutesPerDay = num(childRow.params, "minutes_per_day", ACTIVITY_FILE, childRow.id);
  if (minutesPerDay < 30 || minutesPerDay > 120) {
    throw new Error(`${ACTIVITY_FILE}: child minutes-per-day ${minutesPerDay} is not plausible`);
  }
  const daysPerWeekMin = num(childRow.params, "days_per_week_min", ACTIVITY_FILE, childRow.id);
  if (Number(u6Row.params?.numeric_target ?? 0) !== 0) {
    throw new Error(`${ACTIVITY_FILE}: under-6 must carry NO numeric target (PRD 5.6 EX01)`);
  }
  const desc = rows.find((r) => r.id.startsWith("EX-under6")) as Row & { description?: string };
  // description lives on the raw doc row; re-read for the text copy.
  const rawRow = list.find((r) => (r as Record<string, unknown>).id === u6Row.id) as Record<string, unknown>;
  const guidance = typeof rawRow.description === "string" ? rawRow.description : "Be active throughout the day.";

  const value: ActivityGuidelines = {
    version: key.slice(0, 16),
    adult: { minutesPerWeekMin, minutesPerWeekMax, strengthDaysMin, strengthDaysMax, source: adultRow.source },
    child: { minutesPerDay, daysPerWeekMin, source: childRow.source },
    under6: { guidance, source: u6Row.source },
  };
  void desc;
  cache = { key, value };
  return value;
}

/** Whole years at `at` from 'YYYY-MM' (the same honest approximation the
 *  setup agent keeps: real year, real month, no invented day). */
export function ageYearsFromBirthYm(birthYm: string, at: Date = new Date()): number {
  const m = /^(\d{4})-(\d{2})$/.exec(birthYm);
  if (!m) return NaN;
  const by = Number(m[1]);
  const bm = Number(m[2]);
  let age = at.getUTCFullYear() - by;
  // Year-month precision: the birthday has NOT verifiably happened until the
  // birth month is fully behind us ("honours the not-yet-birthday month").
  if (at.getUTCMonth() + 1 <= bm) age -= 1;
  return age;
}

export function bandForAgeYears(ageYears: number): ActivityBand {
  if (!Number.isFinite(ageYears)) return "adult"; // unknown age: the most conservative numeric band is NOT assumed small — profile flow always has birthYm
  if (ageYears < 6) return "under6";
  if (ageYears <= 17) return "child";
  return "adult";
}

export type CheckinStatus = "met" | "partly" | "not_this_week";

/** The ONLY accepted check-in vocabulary (EX02; also the words the AG03
 *  check-in nudge tells the household to say). 'done'/'missed' are legacy
 *  enum values no code writes. */
export const CHECKIN_STATUSES: readonly CheckinStatus[] = ["met", "partly", "not_this_week"] as const;

export class ActivityError extends Error {
  constructor(public code: string, message?: string) {
    super(message ?? code);
  }
}

/** Parse a natural check-in statement into EX02 status. Deterministic; the
 *  exact words the nudge copy itself suggests are matched first. */
export function parseCheckinStatus(text: string): CheckinStatus | null {
  const t = text.toLowerCase();
  if (/\b(not this week|didn'?t|did not|missed|no, not|skipped?)\b/.test(t)) return "not_this_week";
  if (/\b(partly|partial|some of|most days|a few days|half)\b/.test(t)) return "partly";
  if (/\b(met|hit|done|did it|every day|all week|yes, we did|we did)\b/.test(t)) return "met";
  return null;
}

/**
 * Validate + upsert the opt-in goal for a member-week (EX01). The CALLER
 * resolves age band from the member row; targets must land inside the HHS
 * band — an out-of-band request is refused, never rounded. Under-6: no
 * numeric target is storable.
 */
export async function setActivityGoal(
  db: Db,
  opts: {
    householdId: string;
    memberId: string;
    weekStart: string;
    band: ActivityBand;
    minutesPerWeek?: number;
    strengthDays?: number;
    at: Date;
  },
): Promise<{ goalId: string; created: boolean }> {
  const g = loadActivityGuidelines();
  const [m] = await db
    .select({ id: memberTable.id })
    .from(memberTable)
    .where(and(eq(memberTable.id, opts.memberId), eq(memberTable.householdId, opts.householdId)));
  if (!m) throw new ActivityError("member_not_found");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(opts.weekStart)) throw new ActivityError("bad_week_start");

  let minutes: number | null;
  let strength: number | null;
  let sessions: number;
  if (opts.band === "under6") {
    minutes = null;
    strength = null;
    sessions = 0;
  } else if (opts.band === "child") {
    // 60 min a day is the guidance; the stored weekly equivalent (420) is
    // derived here, never typed by anyone, and NEVER displayed as a number —
    // the UI quotes the daily guideline instead.
    minutes = g.child.minutesPerDay * 7;
    strength = null;
    sessions = g.child.daysPerWeekMin;
  } else {
    minutes = opts.minutesPerWeek ?? g.adult.minutesPerWeekMin;
    strength = opts.strengthDays ?? g.adult.strengthDaysMin;
    if (minutes < g.adult.minutesPerWeekMin || minutes > g.adult.minutesPerWeekMax) {
      throw new ActivityError(
        "goal_out_of_band",
        `Adult activity targets come from the HHS band: ${g.adult.minutesPerWeekMin}-${g.adult.minutesPerWeekMax} minutes a week.`,
      );
    }
    if (strength < g.adult.strengthDaysMin || strength > g.adult.strengthDaysMax) {
      throw new ActivityError("strength_days_out_of_band");
    }
    sessions = strength;
  }

  const existing = await db
    .select({ id: activityGoalTable.id })
    .from(activityGoalTable)
    .where(and(eq(activityGoalTable.memberId, opts.memberId), eq(activityGoalTable.weekStart, opts.weekStart)));
  if (existing.length) {
    const goalId = existing[0].id;
    await db
      .update(activityGoalTable)
      .set({ ageBand: opts.band, minutesTarget: minutes, strengthDays: strength, targetSessions: sessions })
      .where(eq(activityGoalTable.id, goalId));
    return { goalId, created: false };
  }
  const [row] = await db
    .insert(activityGoalTable)
    .values({
      memberId: opts.memberId,
      weekStart: opts.weekStart,
      targetSessions: sessions,
      ageBand: opts.band,
      minutesTarget: minutes,
      strengthDays: strength,
    })
    .returning({ id: activityGoalTable.id });
  return { goalId: row.id, created: true };
}

/** Remove this member's opt-in goal for the household's current week
 *  (user-UI "stop tracking"). Returns true when a row existed. */
export async function removeActivityGoal(
  db: Db,
  opts: { householdId: string; memberId: string; weekStart: string },
): Promise<boolean> {
  const [m] = await db
    .select({ id: memberTable.id })
    .from(memberTable)
    .where(and(eq(memberTable.id, opts.memberId), eq(memberTable.householdId, opts.householdId)));
  if (!m) throw new ActivityError("member_not_found");
  const gone = await db
    .delete(activityGoalTable)
    .where(and(eq(activityGoalTable.memberId, opts.memberId), eq(activityGoalTable.weekStart, opts.weekStart)))
    .returning({ id: activityGoalTable.id });
  return gone.length > 0;
}

/** EX02 weekly check-in, one row per member-week; re-answering overwrites. */
export async function recordCheckin(
  db: Db,
  opts: {
    householdId: string;
    memberId: string;
    weekStart: string;
    status: CheckinStatus;
    note?: string;
  },
): Promise<{ checkinId: string; created: boolean }> {
  if (!CHECKIN_STATUSES.includes(opts.status)) throw new ActivityError("bad_status");
  const [m] = await db
    .select({ id: memberTable.id })
    .from(memberTable)
    .where(and(eq(memberTable.id, opts.memberId), eq(memberTable.householdId, opts.householdId)));
  if (!m) throw new ActivityError("member_not_found");
  const existing = await db
    .select({ id: activityCheckinTable.id })
    .from(activityCheckinTable)
    .where(and(eq(activityCheckinTable.memberId, opts.memberId), eq(activityCheckinTable.weekStart, opts.weekStart)));
  if (existing.length) {
    const checkinId = existing[0].id;
    await db
      .update(activityCheckinTable)
      .set({ status: opts.status, note: opts.note ?? null })
      .where(eq(activityCheckinTable.id, checkinId));
    return { checkinId, created: false };
  }
  const [row] = await db
    .insert(activityCheckinTable)
    .values({ memberId: opts.memberId, weekStart: opts.weekStart, status: opts.status, note: opts.note ?? null })
    .returning({ id: activityCheckinTable.id });
  return { checkinId: row.id, created: true };
}

export interface MemberActivityRow {
  memberId: string;
  name: string;
  band: ActivityBand;
  weekStart: string;
  goal: { weekStart: string; band: ActivityBand | null; minutesTarget: number | null; strengthDays: number | null } | null;
  checkin: { weekStart: string; status: CheckinStatus } | null;
}

/** Household's this-week activity state (goals + check-ins per member) — the
 *  read model for /settings and the agent tools. Ages are computed here, not
 *  stored anywhere new. */
export async function householdActivityState(
  db: Db,
  householdId: string,
  tz: string,
  at: Date = new Date(),
): Promise<MemberActivityRow[]> {
  const weekStart = weekStartOf(at, tz);
  const members = await db
    .select({ id: memberTable.id, name: memberTable.name, birthYm: memberTable.birthYm })
    .from(memberTable)
    .where(eq(memberTable.householdId, householdId));
  const goals = await db
    .select()
    .from(activityGoalTable)
    .innerJoin(memberTable, and(eq(memberTable.id, activityGoalTable.memberId), eq(memberTable.householdId, householdId)))
    .where(eq(activityGoalTable.weekStart, weekStart));
  const checkins = await db
    .select()
    .from(activityCheckinTable)
    .innerJoin(memberTable, and(eq(memberTable.id, activityCheckinTable.memberId), eq(memberTable.householdId, householdId)))
    .where(eq(activityCheckinTable.weekStart, weekStart));
  return members.map((m) => {
    const goal = goals.find((x) => x.activity_goal.memberId === m.id);
    const ci = checkins.find((x) => x.activity_checkin.memberId === m.id);
    return {
      memberId: m.id,
      name: m.name,
      band: bandForAgeYears(ageYearsFromBirthYm(m.birthYm, at)),
      weekStart,
      goal: goal
        ? {
            weekStart,
            band: (goal.activity_goal.ageBand as ActivityBand | null) ?? null,
            minutesTarget: goal.activity_goal.minutesTarget ?? null,
            strengthDays: goal.activity_goal.strengthDays ?? null,
          }
        : null,
      checkin: ci && CHECKIN_STATUSES.includes(ci.activity_checkin.status as CheckinStatus)
        ? { weekStart, status: ci.activity_checkin.status as CheckinStatus }
        : null,
    };
  });
}
