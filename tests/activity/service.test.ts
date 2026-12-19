/**
 * R5 slice E2 (WP-6.3/WP-6.4) — pure activity + tips contracts, no DB.
 * The HHS band maths, the EX02 word parsing, the HT02 hide-only filter and
 * the tip copy form live here; r5-activity-live.test.ts proves the same
 * rules end to end against Postgres.
 */
import { describe, expect, it } from "vitest";
import {
  ageYearsFromBirthYm,
  bandForAgeYears,
  loadActivityGuidelines,
  parseCheckinStatus,
} from "@/lib/activity/service";
import { POOL_TIP_HIDE_RULES, ruleHideReason, filterPoolTips, tipCopyLine } from "@/lib/activity/tips";

const g = loadActivityGuidelines();

describe("activity guidelines (rules/activity_guidelines.yaml)", () => {
  it("is the HHS band exactly as PRD 5.6 states it", () => {
    expect(g.adult.minutesPerWeekMin).toBe(150);
    expect(g.adult.minutesPerWeekMax).toBe(300);
    expect(g.adult.strengthDaysMin).toBe(2);
    expect(g.child.minutesPerDay).toBe(60);
    expect(g.child.daysPerWeekMin).toBeGreaterThanOrEqual(3);
  });

  it("every band cites its source (PRD 6.2 — rules are data)", () => {
    for (const band of [g.adult, g.child, g.under6]) {
      expect(band.source.name.length).toBeGreaterThan(10);
      expect(band.source.url).toMatch(/^https:\/\//);
    }
  });

  it("under-6 carries NO numeric target field (PRD 5.6: none in MVP)", () => {
    const six = g.under6 as unknown as Record<string, unknown>;
    expect(six.minutesPerDay).toBeUndefined();
    expect(six.minutesPerWeek).toBeUndefined();
    expect(six.daysPerWeek).toBeUndefined();
    expect(six.guidance).toMatch(/no numeric target/i);
  });
});

describe("band resolution (EX01)", () => {
  const at = new Date("2026-12-19T12:00:00Z");
  it("age years from birthYm honours the not-yet-birthday month", () => {
    expect(ageYearsFromBirthYm("2000-01", at)).toBe(26);
    expect(ageYearsFromBirthYm("2000-12", at)).toBe(25);
    expect(Number.isNaN(ageYearsFromBirthYm("2000", at))).toBe(true);
  });
  it("the 6th and 18th birthdays move the band; 17 stays a child", () => {
    expect(bandForAgeYears(5)).toBe("under6");
    expect(bandForAgeYears(6)).toBe("child");
    expect(bandForAgeYears(17)).toBe("child");
    expect(bandForAgeYears(18)).toBe("adult");
  });
});

describe("parseCheckinStatus (EX02 vocabulary)", () => {
  it("matches the exact words the AG03 nudge copy tells the household to say", () => {
    expect(parseCheckinStatus("met")).toBe("met");
    expect(parseCheckinStatus("partly")).toBe("partly");
    expect(parseCheckinStatus("not this week")).toBe("not_this_week");
  });
  it("maps natural sentences without guessing on ambiguous ones", () => {
    expect(parseCheckinStatus("we hit our goals this week")).toBe("met");
    expect(parseCheckinStatus("Leo didn't do much")).toBe("not_this_week");
    expect(parseCheckinStatus("some of them, mostly"))
      .toBe("partly");
    expect(parseCheckinStatus("what is for dinner")).toBeNull();
    expect(parseCheckinStatus("any tips for picky eaters")).toBeNull();
  });
});

describe("HT02 pool-tip filter (hide-only, rules first)", () => {
  const tip = (id: string, text: string) => ({
    id,
    text,
    sourceName: "A blog",
    sourceUrl: null,
    origin: "pool" as const,
  });

  it("hides the PRD's own examples", () => {
    expect(ruleHideReason("kids should skip carbs at dinner")).toBeTruthy();
    expect(ruleHideReason("this 16:8 fasting routine resets your gut")).toBeTruthy();
    expect(ruleHideReason("a lemon detox flushes toxins weekly")).toBeTruthy();
  });
  it("hides diet-culture claim patterns broadly", () => {
    for (const bad of [
      "burn off dessert with a morning run",
      "the miracle ingredient that melts belly fat",
      "guilt-free snacks you can eat endlessly",
      "never eat bread after 6pm",
    ]) {
      expect(ruleHideReason(bad), bad).toBeTruthy();
    }
  });
  it("keeps ordinary food guidance", () => {
    for (const ok of [
      "add a bean to half the meals this week",
      "frozen berries work just as well as fresh",
      "kids this age should eat three meals and snacks",
    ]) {
      expect(ruleHideReason(ok), ok).toBeNull();
    }
  });
  it("the classifier may only hide MORE, never approve a rule-flagged tip", async () => {
    const rows = [tip("a", "detox tea flushes toxins"), tip("b", "drink more water with meals"), tip("c", "walking after dinner is a nice habit")];
    // classifier hides b additionally; a is already rule-hidden and must stay hidden
    // even if the classifier "vouches" for it — an approve path does not exist here.
    const res = await filterPoolTips(rows, async (t) => (t.id === "b" ? "weak-evidence" : t.id === "a" ? "looks-fine" : null));
    expect(res.visible.map((t) => t.id)).toEqual(["c"]);
    expect(res.hidden.map((h) => [h.id, h.hiddenReason])).toEqual([
      ["a", "HT2-detox"],
      ["b", "llm:weak-evidence"],
    ]);
  });
  it("every hide rule id is stable (the hidden_reason column stores it)", () => {
    const ids = POOL_TIP_HIDE_RULES.map((r) => r.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(id).toMatch(/^HT2-/);
  });
});

describe("tip copy (HT01 word-for-word + source)", () => {
  it("renders the tip verbatim with an explicit Source label", () => {
    const line = tipCopyLine({
      id: "x",
      text: "Every bit counts: activity of any length adds up toward your weekly total.",
      sourceName: "U.S. HHS — Physical Activity Guidelines for Americans, 2nd ed.",
      sourceUrl: "https://www.physicalactivityguidelines.gov",
      origin: "clinical",
      sourceLabel: "U.S. HHS — Physical Activity Guidelines for Americans, 2nd ed.",
    });
    expect(line).toContain("“Every bit counts");
    expect(line).toContain("— Source:");
    expect(line).toContain("Physical Activity Guidelines");
  });
});
