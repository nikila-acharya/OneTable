/**
 * R3 slice C1 — pure schedule math (no DB): timezone wall-clock conversion
 * with DST, the due-window logic, and the deterministic day-word parser the
 * swap/reflow chat path depends on. Every branch is the contract; the
 * dispatcher and tools refuse to guess a date these functions didn't return.
 */
import { describe, expect, it } from "vitest";
import {
  addDaysIso,
  newestPastOccurrence,
  occurrenceDue,
  resolveDayWord,
  resolveMealWord,
  weekdayOfIsoDate,
  zonedTodayIso,
  zonedWallToUtc,
} from "@/lib/agents/schedule-time";

describe("zonedTodayIso / zonedWallToUtc (household timezone truth)", () => {
  it("same UTC instant is a different calendar day in New York vs Tokyo", () => {
    const at = new Date("2026-12-13T23:30:00Z");
    expect(zonedTodayIso(at, "America/New_York")).toBe("2026-12-13"); // 18:30 EST
    expect(zonedTodayIso(at, "Asia/Tokyo")).toBe("2026-12-14"); // 08:30 JST next day
    expect(zonedTodayIso(at, "UTC")).toBe("2026-12-13");
  });

  it("falls back to UTC for an unknown timezone string instead of throwing", () => {
    expect(zonedTodayIso(new Date("2026-12-13T23:30:00Z"), "Mars/Olympus_Mons")).toBe("2026-12-13");
  });

  it("Sunday 9 am New York is 14:00 UTC in winter (EST) and 13:00 UTC in summer (EDT)", () => {
    expect(zonedWallToUtc("America/New_York", "2026-12-13", 9).toISOString()).toBe("2026-12-13T14:00:00.000Z");
    expect(zonedWallToUtc("America/New_York", "2026-07-12", 9).toISOString()).toBe("2026-07-12T13:00:00.000Z");
  });

  it("handles a half-hour zone (India) and the ambiguous DST-end hour deterministically", () => {
    expect(zonedWallToUtc("Asia/Kolkata", "2026-12-13", 9).toISOString()).toBe("2026-12-13T03:30:00.000Z");
    // 2026-11-01 01:30 New York happens twice (EDT 05:30Z / EST 06:30Z).
    // The two-pass probe must land on one of the two — never a third value.
    const at = zonedWallToUtc("America/New_York", "2026-11-01", 1, 30);
    expect(["2026-11-01T05:30:00.000Z", "2026-11-01T06:30:00.000Z"]).toContain(at.toISOString());
  });

  it("weekend arithmetic ignores daylight saving (12:00Z local noon stays noon)", () => {
    expect(addDaysIso("2026-11-01", 1)).toBe("2026-11-02");
    expect(weekdayOfIsoDate("2026-12-13")).toBe(0); // Sunday
    expect(weekdayOfIsoDate("2026-12-14")).toBe(1); // Monday
  });
});

describe("newestPastOccurrence / occurrenceDue (the AG02 due window)", () => {
  const SUNDAY = 0;
  const NINE = 9;

  it("Monday 16:00 UTC, UTC household: last Sunday 09:00 passed 31h ago → due", () => {
    const now = new Date("2026-12-14T16:00:00Z");
    const occ = newestPastOccurrence("UTC", SUNDAY, NINE, now);
    expect(occ!.localDate).toBe("2026-12-13");
    expect(occ!.occurrenceUtc.toISOString()).toBe("2026-12-13T09:00:00.000Z");
    expect(occurrenceDue(now, occ, 48 * 3600e3)).toBe(true);
  });

  it("Sunday 08:00 UTC is BEFORE Sunday 09:00 → not past, not due", () => {
    const now = new Date("2026-12-13T08:00:00Z");
    const occ = newestPastOccurrence("UTC", SUNDAY, NINE, now);
    expect(occ!.localDate).toBe("2026-12-06"); // the PREVIOUS Sunday, still past
    expect(occurrenceDue(now, occ, 48 * 3600e3)).toBe(false); // 7 days ago > window
  });

  it("the occurrence is measured in the HOUSEHOLD's zone: NY Sunday 9 comes at 14:00Z", () => {
    const before = newestPastOccurrence("America/New_York", SUNDAY, NINE, new Date("2026-12-13T13:00:00Z"));
    expect(before!.localDate).toBe("2026-12-06"); // its 12-13 09:00 local hasn't passed
    const after = newestPastOccurrence("America/New_York", SUNDAY, NINE, new Date("2026-12-13T14:30:00Z"));
    expect(after!.localDate).toBe("2026-12-13");
    expect(occurrenceDue(new Date("2026-12-13T14:30:00Z"), after, 48 * 3600e3)).toBe(true);
  });

  it("a household unpaused on Wednesday is outside the 48h window of its Sunday", () => {
    const now = new Date("2026-12-16T12:00:00Z");
    const occ = newestPastOccurrence("UTC", SUNDAY, NINE, now);
    expect(occ!.localDate).toBe("2026-12-13");
    expect(occurrenceDue(now, occ, 48 * 3600e3)).toBe(false); // 75h ago
    expect(occurrenceDue(now, occ, 96 * 3600e3)).toBe(true); // proof the window itself is what binds
  });

  it("null occurrence when the schedule never passed (created mid-week, Sunday ahead)", () => {
    const now = new Date("2026-12-16T12:00:00Z");
    const occ = newestPastOccurrence("UTC", /* Sunday */ 0, 9, now, /* lookback */ 2);
    expect(occ).toBeNull();
    expect(occurrenceDue(now, occ, 48 * 3600e3)).toBe(false);
  });
});

describe("resolveDayWord / resolveMealWord (chat may name a day or ask)", () => {
  const SUN = "2026-12-13"; // a Sunday

  it("relative words", () => {
    expect(resolveDayWord("swap tomorrow dinner", SUN)).toBe("2026-12-14");
    expect(resolveDayWord("the day after tomorrow", SUN)).toBe("2026-12-15");
    expect(resolveDayWord("what about yesterday", SUN)).toBe("2026-12-12");
    expect(resolveDayWord("tonight", SUN)).toBe("2026-12-13");
  });

  it("weekday names resolve forward (never backwards into the gone week); 'next X' is a strict week further", () => {
    expect(resolveDayWord("swap thursday dinner", SUN)).toBe("2026-12-17");
    expect(resolveDayWord("reflow sunday", SUN)).toBe("2026-12-20"); // today IS Sunday → the NEXT one
    expect(resolveDayWord("next saturday", SUN)).toBe("2026-12-26"); // base 12-19 + 7
    expect(resolveDayWord("next friday", SUN)).toBe("2026-12-25"); // base 12-18 + 7
    expect(resolveDayWord("swap wednesday lunch", "2026-12-16")).toBe("2026-12-23"); // Wed → next Wed
  });

  it("no day word → null (the caller must ask, not guess)", () => {
    expect(resolveDayWord("swap the pasta for something lighter", SUN)).toBeNull();
    expect(resolveDayWord("reflow the plan", SUN)).toBeNull();
  });

  it("meal words: dinner family first, snack last, morning means breakfast", () => {
    expect(resolveMealWord("swap thursday dinner")).toBe("dinner");
    expect(resolveMealWord("tonight's dinner is too heavy")).toBe("dinner");
    expect(resolveMealWord("lighter breakfast please")).toBe("breakfast");
    expect(resolveMealWord("morning would be nicer at home")).toBe("breakfast");
    expect(resolveMealWord("more snacks in the afternoon")).toBe("snack");
    expect(resolveMealWord("reflow friday")).toBeNull();
  });
});
