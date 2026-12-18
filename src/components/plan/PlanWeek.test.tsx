/**
 * Plan tab (MP02): renders the server's week, swap sheet calls the real endpoint,
 * lock/regenerate/approve post correct bodies, and the screen is axe-clean.
 * Fetch stubs are installed before render (the component reads in effects).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { axe } from "jest-axe";
import { PlanWeek, type PlanView } from "@/components/plan/PlanWeek";

const PLAN: PlanView = {
  planId: "p1",
  weekStart: "2026-11-30",
  status: "draft",
  slots: [
    { slotId: "s1", date: "2026-11-30", mealType: "breakfast", locked: false, recipeId: "r1", title: "Masala Oats", kcal: 232, memberIds: ["m1"], outcome: null },
    { slotId: "s2", date: "2026-11-30", mealType: "dinner", locked: true, recipeId: "r2", title: "Aloo Gobi with Roti", kcal: 380, memberIds: ["m1", "m2"], outcome: null },
  ],
};

type Call = { url: string; init?: RequestInit };
let calls: Call[] = [];
function jsonResponse(body: unknown, status = 200) {
  return Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));
}

beforeEach(() => {
  calls = [];
  vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
    calls.push({ url, init });
    if (url.includes("/alternates")) return jsonResponse({ alternates: [{ recipeId: "r9", title: "Idli", kcal: 268, isOwnSource: false }] });
    if (url.includes("/swap")) return jsonResponse({ actionId: "a1", previousRecipeId: "r1" });
    if (url.includes("/lock")) return jsonResponse({ actionId: "a2" });
    if (url.includes("/regenerate")) return jsonResponse({ actionId: "a3", changed: 1 });
    if (url.includes("/approve")) return jsonResponse({ actionId: "a4", status: "approved" });
    if (url.includes("/undo")) return jsonResponse({ reverted: true });
    if (url.includes("/outcome")) return jsonResponse({ actionId: "a5", outcome: "cooked", reflowApprovalId: null });
    if (url.includes("/checkoff")) return jsonResponse({ actionId: "a6", changed: 1 });
    return jsonResponse({});
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("PlanWeek", () => {
  it("renders the week grouped by day with locked state visible", () => {
    render(<PlanWeek plan={PLAN} />);
    expect(screen.getByText("Masala Oats")).toBeTruthy();
    expect(screen.getByText("Aloo Gobi with Roti")).toBeTruthy();
    expect(screen.getByText("locked")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: /Unlock dinner/ }).length).toBe(1);
  });

  it("swap: opens the sheet from the API and posts the chosen recipe", async () => {
    render(<PlanWeek plan={PLAN} />);
    fireEvent.click(screen.getAllByRole("button", { name: "Swap" })[0]!);
    const choose = await screen.findByText("Idli");
    expect(choose).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Choose" }));
    await waitFor(() => {
      const swap = calls.find((c) => c.url.includes("/slots/s1/swap"));
      expect(swap?.init?.body).toContain("r9");
    });
  });

  it("lock posts the inverted state; approve hits the plan endpoint", async () => {
    render(<PlanWeek plan={PLAN} />);
    fireEvent.click(screen.getByRole("button", { name: /Lock breakfast/ }));
    await waitFor(() => expect(calls.some((c) => c.url.includes("/slots/s1/lock") && String(c.init?.body).includes("true"))).toBe(true));
    fireEvent.click(screen.getByRole("button", { name: "Approve week" }));
    await waitFor(() => expect(calls.some((c) => c.url.includes("/plans/p1/approve"))).toBe(true));
  });

  it("new week and reroll day both send scoped regenerate bodies", async () => {
    render(<PlanWeek plan={PLAN} />);
    fireEvent.click(screen.getByRole("button", { name: "New week" }));
    await waitFor(() => expect(calls.some((c) => c.url.includes("/regenerate") && String(c.init?.body).includes('"kind":"week"'))).toBe(true));
    fireEvent.click(screen.getAllByRole("button", { name: "Reroll day" })[0]!);
    await waitFor(() => expect(calls.some((c) => String(c.init?.body).includes('"kind":"day"') && String(c.init?.body).includes("2026-11-30"))).toBe(true));
  });

  it("Undo is inert until this view holds a real action id", async () => {
    render(<PlanWeek plan={PLAN} />);
    expect((screen.getByRole("button", { name: "Undo last" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: /Lock breakfast/ }));
    await waitFor(() => expect((screen.getByRole("button", { name: "Undo last" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Undo last" }));
    await waitFor(() => expect(calls.some((c) => c.url.includes("/actions/a2/undo"))).toBe(true));
  });

  it("WP-6.1 one tap marks a meal: dinner posts cooked and reports neutrally", async () => {
    render(<PlanWeek plan={PLAN} />);
    fireEvent.click(screen.getByRole("button", { name: "Mark dinner on 2026-11-30 done" }));
    await waitFor(() => {
      const call = calls.find((c) => c.url.includes("/slots/s2/outcome"));
      expect(call?.init?.body).toContain("cooked");
    });
    await waitFor(() => expect(screen.getByText("Marked dinner done.")).toBeTruthy());
  });

  it("WP-6.1 skipping a meal points at the reflow draft, without lecture copy", async () => {
    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return jsonResponse({ actionId: "a7", outcome: "skipped", reflowApprovalId: "ap-1" });
    }));
    render(<PlanWeek plan={PLAN} />);
    fireEvent.click(screen.getByRole("button", { name: "Mark dinner on 2026-11-30 skipped" }));
    await waitFor(() =>
      expect(screen.getByText(/rest of that day are waiting in the approval inbox/)).toBeTruthy(),
    );
    const msg = screen.getByRole("status").textContent ?? "";
    expect(msg).not.toMatch(/miss|fail|should|oops|guilt|bad/i);
  });

  it("WP-6.1 day header bulk-checks breakfast/lunch/snack via the checkoff endpoint", async () => {
    render(<PlanWeek plan={PLAN} />);
    fireEvent.click(screen.getAllByRole("button", { name: "Check off day" })[0]!);
    await waitFor(() =>
      expect(calls.some((c) => c.url === "/api/plans/p1/checkoff" && String(c.init?.body).includes("2026-11-30"))).toBe(true),
    );
  });

  it("WP-6.1 an already-marked meal shows a neutral chip", () => {
    const marked: PlanView = { ...PLAN, slots: [{ ...PLAN.slots[0]!, outcome: "eaten_out" }, PLAN.slots[1]!] };
    render(<PlanWeek plan={marked} />);
    expect(screen.getByTestId("outcome-s1").textContent).toContain("eaten out");
  });

  it("has no serious or critical axe violations (§16.7)", async () => {
    const { container } = render(<PlanWeek plan={PLAN} />);
    const results = await axe(container);
    expect(results.violations.filter((v) => v.impact === "serious" || v.impact === "critical")).toEqual([]);
  });
});

describe("cook link (WP-5.4 RX01)", () => {
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

  it("a filled slot links into cook mode for THAT slot", () => {
    render(<PlanWeek plan={PLAN} />);
    const dinner = screen.getByRole("link", { name: "Cook dinner on 2026-11-30" });
    expect(dinner.getAttribute("href")).toBe("/recipes/r2?slot=s2&date=2026-11-30&meal=dinner");
    expect(screen.getByRole("link", { name: "Cook breakfast on 2026-11-30" })).toBeTruthy();
  });

  it("an empty slot offers no cook link", () => {
    render(<PlanWeek plan={{ ...PLAN, slots: [{ ...PLAN.slots[0]!, recipeId: null, title: "" }] }} />);
    expect(screen.queryByRole("link", { name: /Cook breakfast/ })).toBeNull();
  });
});
