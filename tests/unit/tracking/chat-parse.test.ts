/**
 * WP-6.1 chat check-off parsing (PRD 5.6 "The User can also just tell the
 * agent") — deterministic, no LLM: it must match the statements the journey
 * map names and refuse everything that is not a stated happening to a named
 * meal. Reply strings are pinned and must stay guilt-free.
 */
import { describe, expect, it } from "vitest";
import { outcomeReply, parseMealOutcomeStatement } from "@/lib/tracking/outcome";

const TODAY = "2026-12-04";
const NO_LECTURE = /miss|fail|should|try harder|oops|sad|guilt|warning|bad|again/i;

describe("parseMealOutcomeStatement", () => {
  it("the PRD's own example", () => {
    expect(parseMealOutcomeStatement("we got takeout tonight", TODAY)).toEqual({
      date: TODAY, mealType: "dinner", outcome: "eaten_out",
    });
  });

  it("skips and days", () => {
    expect(parseMealOutcomeStatement("skip lunch tomorrow", TODAY)).toEqual({
      date: "2026-12-05", mealType: "lunch", outcome: "skipped",
    });
    expect(parseMealOutcomeStatement("we didn't make dinner last night", TODAY)).toEqual({
      date: "2026-12-03", mealType: "dinner", outcome: "skipped",
    });
  });

  it("cooked statements", () => {
    expect(parseMealOutcomeStatement("we made dal for dinner", TODAY)).toEqual({
      date: TODAY, mealType: "dinner", outcome: "cooked",
    });
    expect(parseMealOutcomeStatement("everyone finished their breakfast", TODAY)).toEqual({
      date: TODAY, mealType: "breakfast", outcome: "cooked",
    });
  });

  it("eaten out beats skip, meal beats tonight", () => {
    expect(parseMealOutcomeStatement("skip dinner, we ordered in tonight", TODAY)!.outcome).toBe("eaten_out");
    expect(parseMealOutcomeStatement("the kids ate lunch out", TODAY)).toEqual({
      date: TODAY, mealType: "lunch", outcome: "eaten_out",
    });
  });

  it("refuses anything without both a happening and a meal", () => {
    expect(parseMealOutcomeStatement("plan dinner for tomorrow", TODAY)).toBeNull();
    expect(parseMealOutcomeStatement("what's for lunch?", TODAY)).toBeNull();
    expect(parseMealOutcomeStatement("import this recipe", TODAY)).toBeNull();
    expect(parseMealOutcomeStatement("we got takeout", TODAY)).toBeNull(); // no named meal
    expect(parseMealOutcomeStatement("swap dinner", TODAY)).toBeNull();
  });

  it("crosses a month boundary correctly", () => {
    expect(parseMealOutcomeStatement("skip lunch tomorrow", "2026-11-30")!.date).toBe("2026-12-01");
    expect(parseMealOutcomeStatement("dinner was skipped yesterday", "2026-12-01")!.date).toBe("2026-11-30");
  });
});

describe("outcomeReply", () => {
  it("every reply states the fact and nothing else", () => {
    expect(outcomeReply("dinner", TODAY, "cooked", false)).toBe("Marked dinner on 2026-12-04 as cooked.");
    expect(outcomeReply("lunch", TODAY, "eaten_out", false)).toBe("Marked lunch on 2026-12-04 as eaten out.");
    expect(outcomeReply("breakfast", TODAY, "moved", false)).toBe("Marked breakfast on 2026-12-04 as moved.");
    expect(outcomeReply("dinner", TODAY, "skipped", true)).toContain("approval inbox");
    expect(outcomeReply("dinner", TODAY, "skipped", false)).toBe("Marked dinner on 2026-12-04 as skipped.");
  });

  it("no guilt or lecture copy anywhere (PRD 5.6)", () => {
    for (const outcome of ["cooked", "skipped", "eaten_out", "moved"] as const) {
      for (const reflow of [true, false]) {
        expect(outcomeReply("dinner", TODAY, outcome, reflow)).not.toMatch(NO_LECTURE);
      }
    }
  });
});
