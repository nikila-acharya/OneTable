/**
 * R5 slice E1 (WP-6.2 / AG03) — pure nudge-engine contracts, no DB.
 * The AG03 AC ("no nudge is sent during quiet hours or above the daily cap")
 * lives in these maths; r5-nudges-live.test.ts proves the same rules end to
 * end against Postgres.
 */
import { describe, expect, it } from "vitest";
import {
  NUDGE_STALE_DAYS,
  NUDGE_TYPES,
  loadShelfLifeTable,
  matchShelfLife,
  nudgeCopy,
  spoilageWindowHit,
  weekStartOf,
} from "@/lib/agents/nudges";
import {
  isQuietMinute,
  localMinuteOfDay,
  nextAwakeInstant,
} from "@/lib/agents/schedule-time";

const table = loadShelfLifeTable();

describe("shelf-life table (rules/shelf_life.yaml)", () => {
  it("loads with the cited minimum shape on every row", () => {
    expect(table.length).toBeGreaterThanOrEqual(12);
    for (const e of table) {
      expect(e.id).toMatch(/^SL-/);
      expect(e.daysMin).toBeGreaterThanOrEqual(1);
      expect(e.daysMax).toBeGreaterThanOrEqual(e.daysMin);
      expect(e.match.length).toBeGreaterThan(0);
      expect(e.sourceName).not.toBe("");
    }
  });

  it("ids are unique (a duplicate would shadow a rule silently)", () => {
    const ids = table.map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("file order IS the priority contract", () => {
    // leftovers precede fresh poultry/fish so cooked dishes get the longer,
    // correct window; ground-meat precedes steaks so "ground beef" is 1-2d.
    const ids = table.map((e) => e.id);
    expect(ids.indexOf("SL-leftovers-prepared")).toBeLessThan(ids.indexOf("SL-poultry-fresh"));
    expect(ids.indexOf("SL-ground-meat")).toBeLessThan(ids.indexOf("SL-fresh-steaks"));
  });
});

describe("matchShelfLife (deterministic substring matcher)", () => {
  const hit = (food: string) => matchShelfLife(food, table);
  it("routes common groceries to the cited windows", () => {
    expect(hit("ground beef (chuck)")?.id).toBe("SL-ground-meat");
    expect(hit("Chicken breast, boneless")?.daysMin).toBe(1);
    expect(hit("salmon fillet")?.id).toBe("SL-fish-fresh");
    expect(hit("Eggs, dozen")?.daysMin).toBe(21);
    expect(hit("whole milk")?.daysMin).toBe(7);
    expect(hit("greek yogurt")?.daysMin).toBe(7);
    expect(hit("cheddar block")?.id).toBe("SL-cheese-hard");
    expect(hit("fresh mozzarella")?.id).toBe("SL-cheese-soft");
    expect(hit("ricotta")?.id).toBe("SL-cheese-soft");
  });

  it("cooked/prepared words win the earlier row (longer, correct window)", () => {
    expect(hit("rotisserie chicken")?.id).toBe("SL-leftovers-prepared");
    expect(hit("chicken soup, homemade")?.id).toBe("SL-leftovers-prepared");
  });

  it("shelf-stable lookalikes NEVER match a fridge rule", () => {
    for (const food of [
      "canned tuna",
      "smoked salmon",
      "egg noodles",
      "eggplant",
      "peanut butter",
      "oat milk",
      "coconut milk",
      "buttermilk", // matched by the milk rule via its own entry
      "imitation crab",
      "shredded cheddar",
    ].filter((f) => f !== "buttermilk")) {
      expect(hit(food), food).toBeNull();
    }
    expect(hit("buttermilk")?.id).toBe("SL-milk-cream");
  });

  it("unknown foods match nothing (the engine stays silent, never guesses)", () => {
    expect(hit("mung beans, dry")?.id ?? null).toBeNull();
    expect(hit("all-purpose flour")?.id ?? null).toBeNull();
  });
});

describe("spoilageWindowHit (the 'near spoiling' definition)", () => {
  it("opens at daysMin-1 (the PRD's 'keeps one more day' voice)", () => {
    expect(spoilageWindowHit(1, 0)).toBe(true);
    expect(spoilageWindowHit(1, 1)).toBe(true);
    expect(spoilageWindowHit(1, 2)).toBe(true);
    expect(spoilageWindowHit(1, 3)).toBe(false); // out of the cited window
  });
  it("never opens below day 0 and keeps long items calm", () => {
    expect(spoilageWindowHit(21, 20)).toBe(true);
    expect(spoilageWindowHit(21, 19)).toBe(false);
    expect(spoilageWindowHit(21, 22)).toBe(true);
    expect(spoilageWindowHit(21, 23)).toBe(false);
  });
});

describe("quiet-hours maths (AG03 AC part 1)", () => {
  const wrap = { startMinute: 21 * 60, endMinute: 7 * 60 }; // PRD default
  it("the 21:00–07:00 window wraps midnight correctly", () => {
    expect(isQuietMinute(21 * 60, wrap)).toBe(true);
    expect(isQuietMinute(21 * 60 - 1, wrap)).toBe(false);
    expect(isQuietMinute(6 * 60 + 59, wrap)).toBe(true);
    expect(isQuietMinute(7 * 60, wrap)).toBe(false); // boundary is WAKE
    expect(isQuietMinute(12 * 60, wrap)).toBe(false);
  });
  it("same-day windows and the degenerate no-window case", () => {
    expect(isQuietMinute(90, { startMinute: 60, endMinute: 120 })).toBe(true);
    expect(isQuietMinute(59, { startMinute: 60, endMinute: 120 })).toBe(false);
    expect(isQuietMinute(120, { startMinute: 60, endMinute: 120 })).toBe(false);
    expect(isQuietMinute(0, { startMinute: 0, endMinute: 0 })).toBe(false);
    expect(isQuietMinute(700, { startMinute: 0, endMinute: 0 })).toBe(false);
  });
  it("localMinuteOfDay follows the household clock, not UTC", () => {
    // 02:30Z in December is 21:30 in America/New_York (UTC-5)
    expect(localMinuteOfDay(new Date("2026-12-18T02:30:00Z"), "America/New_York")).toBe(21 * 60 + 30);
    // and midday UTC
    expect(localMinuteOfDay(new Date("2026-12-18T12:00:00Z"), "UTC")).toBe(12 * 60);
  });
  it("nextAwakeInstant defers to the wake boundary (DST-safe via zonedWallToUtc)", () => {
    const at = new Date("2026-12-18T02:30:00Z"); // Thursday 12-17 21:30 EST — inside quiet
    expect(nextAwakeInstant("America/New_York", wrap, at).toISOString()).toBe("2026-12-18T12:00:00.000Z"); // Friday 07:00 EST
    const early = new Date("2026-12-18T11:00:00Z"); // 06:00 EST — morning half
    expect(nextAwakeInstant("America/New_York", wrap, early).toISOString()).toBe("2026-12-18T12:00:00.000Z"); // 07:00 EST SAME day
    const noon = new Date("2026-12-18T17:00:00Z"); // 12:00 EST — awake
    expect(nextAwakeInstant("America/New_York", wrap, noon)).toBe(noon);
    // same-day window: wake later the same day
    expect(nextAwakeInstant("UTC", { startMinute: 60, endMinute: 120 }, new Date("2026-12-18T01:30:00Z")).toISOString()).toBe("2026-12-18T02:00:00.000Z");
  });
  it("the March DST shift keeps 07:00 local at 06:00Z (America/New_York)", () => {
    // 2026-03-08 is the US spring-forward Sunday: 02:00 local jumps to 03:00.
    const at = new Date("2026-03-08T06:30:00Z"); // 01:30 EDT after the jump — inside quiet
    const wake = nextAwakeInstant("America/New_York", wrap, at);
    expect(wake.toISOString()).toBe("2026-03-08T11:00:00.000Z"); // 07:00 EDT
  });
});

describe("weekStartOf (check-in key anchor)", () => {
  it("Monday of the household-local week, across UTC boundaries", () => {
    // Friday 12-18 17:00Z is Friday in New York too
    expect(weekStartOf(new Date("2026-12-18T17:00:00Z"), "America/New_York")).toBe("2026-12-14");
    // Saturday 04:30Z is still Friday 23:30 in New York
    expect(weekStartOf(new Date("2026-12-19T04:30:00Z"), "America/New_York")).toBe("2026-12-14");
    expect(weekStartOf(new Date("2026-12-14T00:00:00Z"), "UTC")).toBe("2026-12-14");
  });
});

describe("nudgeCopy (fixed templates — the only text an agent cannot author)", () => {
  it("spoilage names the food, the window and a recipe when known", () => {
    const s = nudgeCopy("spoilage_suggestion", {
      food: "chicken breast",
      boughtDate: "2026-12-17",
      days: 1,
      recipeTitle: "Sheet-pan dinner",
    });
    expect(s).toContain("chicken breast");
    expect(s).toContain("1 day");
    expect(s).toContain("Sheet-pan dinner");
  });
  it("spoilage without a suggestion still reads clean", () => {
    const s = nudgeCopy("spoilage_suggestion", { food: "milk", boughtDate: "2026-12-11", days: 7 });
    expect(s).toContain("7 days");
    expect(s).not.toContain("undefined");
  });
  it("check-in and import templates pluralize", () => {
    expect(nudgeCopy("checkin_reminder", { count: 1 })).toContain("1 goal is");
    expect(nudgeCopy("checkin_reminder", { count: 3 })).toContain("3 goals are");
    expect(nudgeCopy("import_finished", { needsReview: 2 })).toContain("2 recipes need");
    expect(nudgeCopy("import_finished", { needsReview: 0 })).toContain("parsed cleanly");
  });
  it("no template carries diet-culture or clinical vocabulary (NF-5/6.4)", () => {
    for (const copy of [
      nudgeCopy("spoilage_suggestion", { food: "x", boughtDate: "d", days: 1 }),
      nudgeCopy("checkin_reminder", { count: 2 }),
      nudgeCopy("import_finished", { needsReview: 1 }),
    ]) {
      expect(copy).toBeTruthy();
      expect(copy!.toLowerCase()).not.toMatch(/calorie|kcal|diet|weight|burn|cleanse|detox|guilt|should|discard/i);
    }
  });
  it("unknown types return null (the delivery skips, never improvises)", () => {
    expect(nudgeCopy("bogus" as (typeof NUDGE_TYPES)[number], {})).toBeNull();
  });
});

describe("constants keep their contract with the rest of the system", () => {
  it("NUDGE_TYPES matches the roster tool's enum (src/agent/tool-registry.ts)", () => {
    expect([...NUDGE_TYPES].sort()).toEqual(
      ["checkin_reminder", "import_finished", "spoilage_suggestion"].sort(),
    );
  });
  it("stale window is a whole number of days within reason", () => {
    expect(NUDGE_STALE_DAYS).toBeGreaterThanOrEqual(1);
    expect(NUDGE_STALE_DAYS).toBeLessThanOrEqual(7);
  });
});
