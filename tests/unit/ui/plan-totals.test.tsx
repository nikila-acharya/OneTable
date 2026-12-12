/**
 * R2 (WP-3.2/3.3 surface) — the /plan totals block: avg vs the DRI target and
 * the SG03 floor, plus the PRD-mandated placeholder banner. No optimistic
 * numbers: whatever the server put in PlanView.totals is what renders.
 */
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { axe } from "jest-axe";
import { PlanWeek, type PlanView } from "@/components/plan/PlanWeek";
import { FLOOR_BANNER_COPY } from "@/lib/nutrition/floor-copy";

afterEach(cleanup);

function slot(slotId: string, date: string, mealType: string, title: string, kcal: number) {
  return { slotId, date, mealType, locked: false, recipeId: `r-${slotId}`, title, kcal, memberIds: ["m1"], outcome: null };
}

const BASE_SLOTS = [
  slot("s1", "2026-12-07", "breakfast", "Masala oats", 232),
  slot("s2", "2026-12-07", "lunch", "Curd rice", 327),
  slot("s3", "2026-12-07", "dinner", "Chickpea salad bowl", 440),
];

function view(overrides: Partial<PlanView> = {}): PlanView {
  return {
    planId: "plan-1",
    weekStart: "2026-12-07",
    status: "draft",
    slots: BASE_SLOTS,
    totals: {
      avgDailyKcal: 999,
      days: [{ date: "2026-12-07", kcal: 999 }],
      targetKcal: 2015,
      floorKcal: 1200,
      floorsReviewed: false,
    },
    ...overrides,
  } as PlanView;
}

describe("plan totals surface", () => {
  it("shows the average, the DRI target and the adult floor side by side", () => {
    render(<PlanWeek plan={view()} />);
    const block = screen.getByRole("region", { name: /energy totals/i });
    expect(block.textContent).toContain("999 kcal/day");
    expect(block.textContent).toContain("DRI target ~2,015");
    expect(block.textContent).toContain("adult floor 1,200");
  });

  it("carries the PRD placeholder banner while floors are unreviewed", () => {
    render(<PlanWeek plan={view()} />);
    expect(screen.getByRole("note").textContent).toBe(FLOOR_BANNER_COPY);
    expect(screen.getByRole("region", { name: /energy totals/i }).textContent).toMatch(/Mon|Dec|2026/); // day list present
  });

  it("hides the banner once the floors are reviewed (Gate B signed)", () => {
    render(
      <PlanWeek
        plan={view({
          totals: { avgDailyKcal: 1800, days: [{ date: "2026-12-07", kcal: 1800 }], targetKcal: 2015, floorKcal: 1200, floorsReviewed: true },
        })}
      />,
    );
    expect(screen.queryByRole("note")).toBeNull();
    expect(document.body.textContent).not.toContain(FLOOR_BANNER_COPY);
  });

  it("renders only what it has: no target -> no target line; null totals -> no block", () => {
    render(
      <PlanWeek
        plan={view({
          totals: { avgDailyKcal: 999, days: [{ date: "2026-12-07", kcal: 999 }], targetKcal: null, floorKcal: null, floorsReviewed: true },
        })}
      />,
    );
    expect(screen.getByRole("region", { name: /energy totals/i }).textContent).not.toContain("DRI target");
    cleanup();
    render(<PlanWeek plan={view({ totals: null })} />);
    expect(screen.queryByRole("region", { name: /energy totals/i })).toBeNull();
  });

  it("no serious axe violations", async () => {
    const { container } = render(<PlanWeek plan={view()} />);
    const results = await axe(container, { rules: { "color-contrast": { enabled: false } } });
    const serious = results.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
    expect(serious.map((v) => v.id)).toEqual([]);
  });
});
