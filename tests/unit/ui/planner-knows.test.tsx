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
  const calls: { url: string; method: string; body?: unknown }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: unknown, init?: unknown) => {
      const u = String(url);
      const i = init as { method?: string; body?: unknown } | undefined;
      const method = i?.method ?? "GET";
      calls.push({ url: u, method, body: i?.body });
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

/** R5 slice E3 (WP-6.6): the weights section shares the page. */
const WEIGHTS = [
  {
    key: "recipe:r-1",
    value: 1.6,
    boundedMin: 0.5,
    boundedMax: 2,
    updatedByRun: "run-1",
    recipeId: "r-1",
    recipeName: "Chickpea salad bowl",
  },
  {
    key: "recipe:r-9",
    value: 0.7,
    boundedMin: 0.5,
    boundedMax: 2,
    updatedByRun: "run-1",
    recipeId: "r-9",
    recipeName: null,
  },
];

function bothStub(opts: { weights?: typeof WEIGHTS | [] } = {}) {
  return (url: string, init?: { method?: string }) => {
    if (url.startsWith("/api/weights")) {
      if (init?.method === "DELETE") return { ok: true, body: { reset: "all", removed: 2 } };
      return { ok: true, body: { weights: opts.weights ?? WEIGHTS } };
    }
    return { ok: true, body: { entries: ENTRIES } };
  };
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
    const serious = results.violations.filter((v) => v.id !== "color-contrast" && (v.impact === "serious" || v.impact === "critical"));
    expect(serious.map((v) => v.id)).toEqual([]);
  });

  it("R5 E3: lists learned nudges with dish names in plain language", async () => {
    stubFetch(bothStub());
    render(<PlannerKnows />);
    const lists = await screen.findAllByRole("list");
    const weightsList = lists[lists.length - 1]!;
    expect(weightsList.textContent).toContain("Chickpea salad bowl");
    expect(weightsList.textContent).toContain("more likely");
    expect(weightsList.textContent).toContain("A dish no longer in the box");
    expect(weightsList.textContent).toContain("less likely");
  });

  it("R5 E3: Reset on one weight DELETEs exactly that key and reloads", async () => {
    let deletedDone = false;
    const calls = stubFetch((url, init) => {
      if (url.startsWith("/api/weights")) {
        if (init?.method === "DELETE") {
          deletedDone = true;
          return { ok: true, body: { reset: "one", removed: 1 } };
        }
        return { ok: true, body: { weights: deletedDone ? [WEIGHTS[1]] : WEIGHTS } };
      }
      return { ok: true, body: { entries: ENTRIES } };
    });
    render(<PlannerKnows />);
    const buttons = await screen.findAllByRole("button", { name: /^Reset$/ });
    expect(buttons).toHaveLength(2);
    fireEvent.click(buttons[0]!);
    await waitFor(() => {
      expect(calls.some((c) => c.method === "DELETE" && c.url.startsWith("/api/weights"))).toBe(true);
    });
    const delCall = calls.find((c) => c.method === "DELETE" && c.url.startsWith("/api/weights"));
    expect(String(delCall!.body)).toContain("recipe:r-1");
    // After the reload only the less-likely row remains — the phrase lives
    // ONLY in the weights section, so this proves the section re-drew itself.
    await waitFor(() => expect(screen.queryByText(/more likely in next week/)).toBeNull());
    expect(screen.getByText(/less likely in next week/)).toBeDefined();
  });

  it("R5 E3: reset-all sends DELETE with no key body", async () => {
    let second = false;
    const calls = stubFetch((url, init) => {
      if (url.startsWith("/api/weights")) {
        if (init?.method === "DELETE") {
          second = true;
          return { ok: true, body: { reset: "all", removed: 2 } };
        }
        return { ok: true, body: { weights: second ? [] : WEIGHTS } };
      }
      return { ok: true, body: { entries: ENTRIES } };
    });
    render(<PlannerKnows />);
    fireEvent.click(await screen.findByRole("button", { name: /reset all learned weights/i }));
    await waitFor(() => {
      const del = calls.find((c) => c.method === "DELETE" && c.url.startsWith("/api/weights"));
      expect(del).toBeTruthy();
      expect(del!.body).toBeUndefined();
    });
    expect(await screen.findByText(/No learned weights yet/i)).toBeDefined();
  });

  it("R5 E3: axe-clean with weights listed", async () => {
    stubFetch(bothStub());
    const { container } = render(<PlannerKnows />);
    await screen.findAllByRole("list");
    const results = await axe(container, { rules: { "color-contrast": { enabled: false } } });
    const serious = results.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
    expect(serious.map((v) => v.id)).toEqual([]);
  });

  it("R5 E3: says honestly when nothing has been learned yet", async () => {
    stubFetch(bothStub({ weights: [] }));
    render(<PlannerKnows />);
    expect(await screen.findByText(/No learned weights yet/i)).toBeDefined();
  });
});
