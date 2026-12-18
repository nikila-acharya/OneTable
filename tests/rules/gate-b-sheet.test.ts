/**
 * R2 — the Gate B sheet must be ONE COMMAND away on 12-16 (owner-as-RD, ~30
 * min): it is generated from the shipped rule files, names every value the RD
 * owns, and never claims a review that has not happened.
 */
import { describe, expect, it } from "vitest";
import { buildSheet } from "../../scripts/gate-b-sheet.mjs";

describe("gate-b-sheet.mjs", () => {
  const sheet = buildSheet(new Date("2026-12-16T09:00:00Z"));

  it("covers every value-bearing rule (floors, caps, bands, DRI, SG02)", () => {
    for (const id of [
      "SG03-adult-floor-female",
      "SG03-adult-floor-male",
      "ST-slot-time-cap",
      "PB-breakfast-under-400",
      "PB-lunch-250-to-450",
      "PB-dinner-over-300",
      "DR01-dri-energy-targets",
      "SG02-no-deficit-under-18",
    ]) {
      expect(sheet, `sheet row missing for ${id}`).toContain(id);
    }
  });

  it("carries the concrete numbers the RD is deciding on", () => {
    expect(sheet).toContain("1200");
    expect(sheet).toContain("1500");
    expect(sheet).toContain("cooked_meal_max_minutes");
    expect(sheet).toContain("breakfast_max_minutes");
  });

  it("Gate B SIGNED 2026-12-17: value rows carry the signer; structural invariants stay pending", () => {
    expect(sheet).toContain("signed nka");
    expect(sheet).toContain("☐ pending"); // allergen/no-repeat/tags/no-invented: not RD value calls
    for (const id of ["PR02-allergen-hard-exclusion", "RE03-no-invented-nutrition", "PB-no-same-day-repeat"]) {
      const line = sheet.split("\n").find((l) => l.includes("`" + id + "`")) ?? "";
      expect(line, id + " must not claim an RD signer").not.toMatch(/signed/);
    }
  });

  it("lists the engineering choices riding on Gate B", () => {
    for (const phrase of ["PAL mapping", "Sex fallback", "Under-3", "Floor aggregation", "normal-weight"]) {
      expect(sheet, `missing decision context: ${phrase}`).toContain(phrase);
    }
  });
});
