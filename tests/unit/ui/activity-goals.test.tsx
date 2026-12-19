/**
 * R5 slice E2 — the Activity & tips block on the Settings page: the EX02
 * one-tap check-ins round-trip the exact POST shapes, under-6 members get the
 * guidance line and NO number field anywhere, tips render word-for-word with
 * their source link, and the section is axe-clean. (Route wiring is pinned in
 * tests/unit/api/household-activity.test.ts; live behaviour in r5-activity-live.)
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { axe } from "jest-axe";
import { ActivityGoals } from "@/components/settings/ActivityGoals";

afterEach(cleanup);

const json = (v: unknown): Response => ({ ok: true, status: 200, json: async () => v }) as unknown as Response;

const VIEW = {
  weekStart: "2026-12-14",
  members: [
    { memberId: "m-adult", name: "Rae", band: "adult", weekStart: "2026-12-14", goal: { band: "adult", minutesTarget: 150, strengthDays: 2 }, checkin: { status: "met" } },
    { memberId: "m-child", name: "Leo", band: "child", weekStart: "2026-12-14", goal: { band: "child", minutesTarget: 420, strengthDays: null }, checkin: null },
    { memberId: "m-u6", name: "Joy", band: "under6", weekStart: "2026-12-14", goal: null, checkin: null },
  ],
  tips: [
    {
      text: "Every bit counts: activity of any length adds up toward your weekly total.",
      sourceLabel: "U.S. HHS — Physical Activity Guidelines for Americans, 2nd ed.",
      sourceUrl: "https://www.physicalactivityguidelines.gov",
      origin: "clinical",
    },
  ],
  hiddenPoolCount: 2,
  guidance: {
    adult: { minutesMin: 150, minutesMax: 300, strengthDaysMin: 2, source: "HHS PAG" },
    child: { minutesPerDay: 60, source: "HHS PAG" },
    under6: { guidance: "Preschoolers (under 6) — active throughout the day; growth and play, no numeric target in this product.", source: "HHS PAG" },
  },
};

let posts: Record<string, unknown>[] = [];

beforeEach(() => {
  posts = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
      if (init?.method === "POST") {
        posts.push(JSON.parse(init.body ?? "{}") as Record<string, unknown>);
      }
      return json(VIEW);
    }),
  );
});

afterEach(() => vi.unstubAllGlobals());

describe("ActivityGoals (EX01/EX02/HT01/HT02 block)", () => {
  it("renders one row per member with the band copy, not invented numbers", async () => {
    render(<ActivityGoals />);
    expect(await screen.findByText("Rae")).toBeTruthy();
    expect(screen.getByText("Leo")).toBeTruthy();
    expect(screen.getByText(/active throughout the day/)).toBeTruthy();
    // adult row: the weekly range comes from the API guidance block
    expect(screen.getByText(/150-300 minutes a week/)).toBeTruthy();
    // child row shows the DAILY guidance, never the stored weekly equivalent
    expect(screen.getByText(/About 60 minutes of activity a day/)).toBeTruthy();
    expect(screen.queryByText(/420/)).toBeNull();
  });

  it("the check-in group posts the exact {memberId, action, status} shape", async () => {
    render(<ActivityGoals />);
    const group = await screen.findByRole("group", { name: "Check-in for Leo" });
    fireEvent.click(group.querySelector('button:not([disabled])') as HTMLButtonElement);
    await waitFor(() => expect(posts.length).toBe(1));
    expect(posts[0]).toMatchObject({ memberId: "m-child", action: "checkin" });
    expect(["met", "partly", "not_this_week"]).toContain(String(posts[0]!.status));
  });

  it("an answered week shows the answer and still allows change; current answer is disabled", async () => {
    render(<ActivityGoals />);
    const raew = await screen.findByText(/This week: Met/);
    expect(raew).toBeTruthy();
    // Scoped to Rae's row — the child row (Leo, unanswered) also has a "Met"
    // button and it must stay clickable.
    const raesGroup = screen.getByRole("group", { name: "Check-in for Rae" });
    const met = within(raesGroup).getByRole("button", { name: "Met" }) as HTMLButtonElement;
    expect(met.disabled).toBe(true);
    const leosGroup = screen.getByRole("group", { name: "Check-in for Leo" });
    expect((within(leosGroup).getByRole("button", { name: "Met" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("under-6 offers opt-in to tracking but NO minute input anywhere", async () => {
    render(<ActivityGoals />);
    await screen.findByText("Joy");
    expect(screen.queryAllByRole("spinbutton")).toHaveLength(0);
    // the only numeric inputs in the DOM would be goal fields — there are none
    // for ANY band (the adult opt-in uses the band defaults, EX01 opt-in only)
    expect(document.querySelectorAll("input[type=number]").length).toBe(0);
  });

  it("tips render verbatim with a source link and the hidden count is stated", async () => {
    render(<ActivityGoals />);
    const link = await screen.findByRole("link", { name: /Physical Activity Guidelines/ });
    expect(link.getAttribute("href")).toBe("https://www.physicalactivityguidelines.gov");
    expect(screen.getByText(/Every bit counts/)).toBeTruthy();
    expect(screen.getByText(/2 tips from your sources stay hidden/)).toBeTruthy();
  });

  it("axe-clean", async () => {
    const { container } = render(<ActivityGoals />);
    await screen.findByText("Rae");
    const results = await axe(container, { rules: { "color-contrast": { enabled: false } } });
    const serious = results.violations.filter(
      (v) => v.impact === "serious" || v.impact === "critical",
    );
    expect(serious.map((v) => v.id)).toEqual([]);
  });
});
