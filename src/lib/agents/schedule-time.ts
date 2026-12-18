/**
 * R3 slice C1 (AG02) — pure schedule math for the weekly planning run.
 *
 * The dispatcher must answer two questions without any dependency outside
 * the Node runtime: "what wall-clock day/time is it in this household's
 * timezone right now" and "when did the scheduled (weekday, hour) occurrence
 * last pass in that timezone". Intl's TZ database is the single source of
 * truth (Node 20 ships full-icu); these helpers are covered by DST unit
 * tests in tests/agents/r3c1-schedule-time.test.ts.
 *
 * resolveDayWord lives here too: the chat delegate must turn "swap Thursday"
 * into a real date the same way the check-off parser turns "tomorrow" into
 * one — deterministic, or the tool says "which day?" (never a guessed meal).
 */

/** The household's wall-clock date (YYYY-MM-DD) at `instant`. Falls back to
 *  UTC when the timezone string is not an IANA name the runtime knows. */
export function zonedTodayIso(instant: Date, tz: string): string {
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(instant);
  } catch {
    return instant.toISOString().slice(0, 10);
  }
}

export function weekdayOfIsoDate(iso: string): number {
  // T12:00Z keeps any timezone's calendar arithmetic off the date line.
  return new Date(`${iso}T12:00:00Z`).getUTCDay();
}

export function addDaysIso(iso: string, days: number): string {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Milliseconds the tz's wall clock is ahead of UTC at `instant`. */
function tzOffsetMs(tz: string, instant: Date): number {
  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const part = (type: string): number => {
    const raw = dtf.formatToParts(instant).find((p) => p.type === type)?.value ?? "0";
    const n = parseInt(raw, 10);
    return type === "hour" && n === 24 ? 0 : n; // en-US "24" for midnight
  };
  const asUtc = Date.UTC(part("year"), part("month") - 1, part("day"), part("hour"), part("minute"), part("second"));
  return asUtc - instant.getTime();
}

/** The UTC instant whose tz wall-clock time is dateIso hour:minute local.
 *  Two-pass offset probe: a single guess can straddle a DST shift. */
export function zonedWallToUtc(tz: string, dateIso: string, hour: number, minute = 0): Date {
  const [y, m, d] = dateIso.split("-").map(Number);
  const wall = Date.UTC(y, m - 1, d, hour, minute);
  let guess = new Date(wall);
  guess = new Date(wall - tzOffsetMs(tz, guess));
  guess = new Date(wall - tzOffsetMs(tz, guess));
  return guess;
}

export interface Occurrence {
  /** The UTC instant the run became due. */
  occurrenceUtc: Date;
  /** The household-local calendar date of that occurrence. */
  localDate: string;
}

/**
 * The newest occurrence of (weekday, hour) at-or-before `now` in `tz`,
 * scanning back up to `maxLookbackDays` local days. Null when the schedule
 * has not yet passed its first occurrence (a household created mid-week
 * after its Sunday, e.g.) — "next week" is then the next scan's business.
 */
export function newestPastOccurrence(
  tz: string,
  weekday: number,
  hour: number,
  now: Date,
  maxLookbackDays = 8,
): Occurrence | null {
  const today = zonedTodayIso(now, tz);
  for (let back = 0; back <= maxLookbackDays; back++) {
    const localDate = addDaysIso(today, -back);
    if (weekdayOfIsoDate(localDate) !== weekday) continue;
    const at = zonedWallToUtc(tz, localDate, hour);
    if (at.getTime() <= now.getTime()) return { occurrenceUtc: at, localDate };
  }
  return null;
}

/**
 * How long ago an occurrence passed. The dispatcher only runs a household
 * whose occurrence is `windowMs` old or less: a household unpaused (or
 * onboarded) long after its Sunday waits for the next one rather than
 * drafting a week at an arbitrary time.
 */
export function occurrenceDue(now: Date, occ: Occurrence | null, windowMs: number): boolean {
  if (!occ) return false;
  const age = now.getTime() - occ.occurrenceUtc.getTime();
  return age >= 0 && age <= windowMs;
}

/** Minutes (0..1439) on the household's wall clock at `instant`. */
export function localMinuteOfDay(instant: Date, tz: string): number {
  const local = new Date(instant.getTime() + tzOffsetMs(tz, instant));
  return local.getUTCHours() * 60 + local.getUTCMinutes();
}

/**
 * AG03 quiet hours: true when `minute` of household-local time is inside the
 * quiet window. The window is [start, end) walking forward through midnight,
 * so the PRD default 21:00–07:00 is `start=1260, end=420`. The documented
 * contract (r5-nudges.test pins every branch): start == end means NO quiet
 * window (a zero-length span, not a whole day); start < end is same-day.
 */
export function isQuietMinute(
  minute: number,
  quiet: { startMinute: number; endMinute: number },
): boolean {
  const { startMinute: s, endMinute: e } = quiet;
  if (s === e) return false;
  if (s < e) return minute >= s && minute < e;
  return minute >= s || minute < e;
}

/**
 * Push `at` to the household's next waking instant. Outside quiet hours it is
 * returned untouched; inside them it becomes the quiet-END boundary on the
 * correct local day (today when the window ends later the same morning,
 * tomorrow when the window has just wrapped past midnight). DST-safe: the
 * local wall time is converted through zonedWallToUtc's two-pass probe.
 */
export function nextAwakeInstant(
  tz: string,
  quiet: { startMinute: number; endMinute: number },
  at: Date,
): Date {
  if (!isQuietMinute(localMinuteOfDay(at, tz), quiet)) return at;
  const today = zonedTodayIso(at, tz);
  const minute = localMinuteOfDay(at, tz);
  // If the local clock is BEFORE the wake boundary, today's boundary is
  // still ahead (covers both the 00:xx half of a wrapped 21:00–07:00 window
  // and a same-day 01:00–02:00 window). On/after it, the household wakes
  // tomorrow (covers the 21:00+ half of the wrap).
  const wakesToday = minute < quiet.endMinute;
  const wakeDay = wakesToday ? today : addDaysIso(today, 1);
  const hour = Math.floor(quiet.endMinute / 60);
  const min = quiet.endMinute % 60;
  return zonedWallToUtc(tz, wakeDay, hour, min);
}

const DAY_INDEX: Record<string, number> = {
  sunday: 0,
  monday: 1,
  tuesday: 2,
  wednesday: 3,
  thursday: 4,
  friday: 5,
  saturday: 6,
};

/**
 * Resolve a day word in the user's own text to a household-local
 * YYYY-MM-DD, relative to `today` (their wall-clock date). Deterministic
 * contract (tests pin every branch):
 *  - today|tonight|today's|this evening  → today
 *  - yesterday|last night                → today - 1
 *  - tomorrow                            → today + 1
 *  - <weekday name>                      → the soonest such date from today
 *    inclusive (if today IS that weekday, that is the date), else the next
 *    occurrence within 1–6 days
 *  - next <weekday>                      → that date + 7 (always strictly a
 *    week further out, so "next friday" can never mean today)
 * Returns null when no day word is present — the caller must then ask,
 * never guess.
 */
export function resolveDayWord(text: string, today: string): string | null {
  const m = text.toLowerCase();
  if (/\bthe day after tomorrow\b/.test(m)) return addDaysIso(today, 2);
  if (/\btomorrow\b/.test(m)) return addDaysIso(today, 1);
  if (/\byesterday\b|\blast night\b/.test(m)) return addDaysIso(today, -1);
  if (/\btoday\b|\btonight\b|\bthis evening\b|\btoday's\b/.test(m)) return today;
  const wd = m.match(/\b(next\s+)?(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/);
  if (!wd) return null;
  const target = DAY_INDEX[wd[2] as string] ?? -1;
  const gap = (target - weekdayOfIsoDate(today) + 7) % 7; // 0 = that weekday is today
  const base = addDaysIso(today, gap === 0 ? 7 : gap);
  return wd[1] ? addDaysIso(base, 7) : base;
}

/** The meal word in the same text, or null. Snack is deliberately last:
 *  "snacks" is the only meal-ish word most sentences about dinner contain. */
export function resolveMealWord(text: string): "dinner" | "lunch" | "breakfast" | "snack" | null {
  const m = text.toLowerCase();
  if (/\b(dinner|tonight|tea)\b/.test(m)) return "dinner";
  if (/\b(lunch|midday)\b/.test(m)) return "lunch";
  if (/\b(breakfast|brekkie|morning)\b/.test(m)) return "breakfast";
  if (/\bsnack(s)?\b/.test(m)) return "snack";
  return null;
}
