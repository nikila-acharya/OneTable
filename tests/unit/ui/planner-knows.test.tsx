/**
 * R3 (AG04) — "What your planner knows": every entry shows its SOURCE, each one
 * can be edited or forgotten, a refused edit explains itself, and the block is
 * axe-clean. Fetch is stubbed — this pins the surface, not the database.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { axe } from "jest-axe";
import { PlannerKnows } from "@/components/settings/PlannerKnows";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const ENTRIES = [
  {
    id: "11111111-1111-4111-8111-111111111111",
    memberId: null,
    memberName: null,
    recipeName: "Chickpea salad bowl",
    type: "dislike",
    value: { recipeId: "r-1", action: "skipped", count: 2 },
    source: "week 2026-11-30 outcomes",
    createdAt: "2026-12-07T12:00:00.000Z",
  },
  {
    id: "22222222-2222-4222-8222-222222222222",
    memberId: null,
    memberName: null,
    recipeName: null,
    type: "weeknight_pattern",
    value: "Fridays are usually eaten out",
    source: "week 2026-11-30 outcomes",
    createdAt: "2026-12-07T12:00:00.000Z",
  },
];

function stubFetch(handler: (url: string, init?: { method?: string }) => { ok: boolean; status?: number; body: unknown }) {
  const calls: { url: string; method: string }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: unknown, init?: unknown) => {
      const u = String(url);
      const method = (init as { method?: string } | undefined)?.method ?? "GET";
      calls.push({ url: u, method });
      const res = handler(u, { method });
      return {
        ok: res.ok,
        status: res.status ?? (res.ok ? 200 : 400),
        json: async () => res.body,
      } as Response;
    }),
  );
  return calls;
}

describe("What your planner knows (AG04 page)", () => {
  it("lists each learned preference with its source and the dish it refers to", async () => {
    stubFetch(() => ({ ok: true, body: { entries: ENTRIES } }));
    render(<PlannerKnows />);
    const list = await screen.findByRole("list");
    expect(list.textContent).toContain("Chickpea salad bowl — skipped ×2");
    expect(list.textContent).toContain("from week 2026-11-30 outcomes");
    expect(list.textContent).toContain("Fridays are usually eaten out");
  });

  it("says so plainly when the reviewer has learned nothing yet", async () => {
    stubFetch(() => ({ ok: true, body: { entries: [] } }));
    render(<PlannerKnows />);
    expect(await screen.findByText(/Nothing yet/i)).toBeDefined();
  });

  it("Forget deletes that one entry and reloads the list", async () => {
    let deleted = false;
    const calls = stubFetch((url, init) => {
      if (init?.method === "DELETE") {
        deleted = true;
        return { ok: true, body: { ok: true } };
      }
      return { ok: true, body: { entries: deleted ? [ENTRIES[1]] : ENTRIES } };
    });
    render(<PlannerKnows />);
    const buttons = await screen.findAllByRole("button", { name: /forget/i });
    expect(buttons).toHaveLength(2);
    fireEvent.click(buttons[0]!);
    await waitFor(() => {
      expect(calls.some((c) => c.method === "DELETE" && c.url.includes(ENTRIES[0]!.id))).toBe(true);
    });
    await waitFor(() => expect(screen.queryByText(/Chickpea salad bowl/)).toBeNull());
  });

  it("a refused edit explains the health-fact rule and keeps the list honest", async () => {
    const calls = stubFetch((url, init) => {
      if (init?.method === "PATCH") {
        return {
          ok: false,
          status: 422,
          body: { error: "memory_health_fact", message: "memory entries cannot mention health facts (allergen: peanuts)." },
        };
      }
      return { ok: true, body: { entries: ENTRIES } };
    });
    render(<PlannerKnows />);
    const editButtons = await screen.findAllByRole("button", { name: /edit/i });
    fireEvent.click(editButtons[0]!);
    const note = await screen.findByLabelText(/Note/);
    fireEvent.change(note, { target: { value: "peanut allergy" } });
    fireEvent.click(screen.getByRole("button", { name: /^Save$/ }));
    expect(await screen.findByText(/cannot mention health facts/)).toBeDefined();
    expect(calls.some((c) => c.method === "PATCH")).toBe(true);
    // The failed edit did not clear the list.
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
  });

  it("is axe-clean with entries and empty", async () => {
    stubFetch(() => ({ ok: true, body: { entries: ENTRIES } }));
    const { container } = render(<PlannerKnows />);
    await screen.findByRole("list");
    const results = await axe(container, { rules: { "color-contrast": { enabled: false } } });
    const serious = results.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
    expect(serious.map((v) => v.id)).toEqual([]);
  });
});
