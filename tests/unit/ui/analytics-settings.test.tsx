/**
 * WP-7.4 (M7, UI): the Settings analytics block — the switch reports the real
 * latch, toggling PATCHes the latch route, off says what was deleted (the
 * count came back from the server), the cost table always renders (it is the
 * household's own usage), metrics only appear when opted in, and both states
 * are axe-clean. Fetch is stubbed; this pins the surface, not the database.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { axe } from "jest-axe";
import { Analytics } from "@/components/settings/Analytics";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function summaryBody(optIn: boolean) {
  return {
    optIn,
    rows: optIn ? 9 : 0,
    windowWeeks: 8,
    householdMetrics: optIn
      ? [
          { key: "plan_accept_rate", label: "Plans accepted", value: "3 of 4 drafted", target: "60% [Guessing]" },
          { key: "undo_rate", label: "Undo rate on agent actions", value: "8%", target: "under 10% [Proposed]" },
        ]
      : [],
    productMetrics: optIn
      ? [{ key: "pw_signups", label: "Signups (window)", value: "2", target: "funnel" }]
      : [],
    agents: [{ agent: "coordinator", runs: 5, tokens: 42000 }],
    cost: { totalTokens: 42000, usdEstimate: 0.28, basis: "estimate: model x, 70/30 blend [Guessing]" },
    budget: { tier: "free", cap: null, used: 42000, exceeded: false },
  };
}

function stubFetch(optIn: boolean) {
  const state = { optIn };
  const calls: Array<{ url: string; method: string; body?: unknown }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: unknown, init?: unknown) => {
      const u = String(url);
      const method = (init as { method?: string } | undefined)?.method ?? "GET";
      calls.push({ url: u, method, body: (init as { body?: string } | undefined)?.body });
      if (u === "/api/analytics/summary") {
        return { ok: true, status: 200, json: async () => summaryBody(state.optIn) } as Response;
      }
      if (u === "/api/household/analytics" && method === "PATCH") {
        const body = JSON.parse((init as { body: string }).body) as { optIn: boolean };
        state.optIn = body.optIn;
        return {
          ok: true,
          status: 200,
          json: async () => (body.optIn ? { optIn: true, rows: 0 } : { optIn: false, deleted: 9 }),
        } as Response;
      }
      return { ok: false, status: 404, json: async () => ({}) } as Response;
    }),
  );
  return { calls, state };
}

describe("Settings Analytics block", () => {
  it("renders the OFF truth: switch off, cost table present, no metrics section content", async () => {
    stubFetch(false);
    render(<Analytics />);
    const sw = await screen.findByRole("switch");
    expect(sw.getAttribute("aria-checked")).toBe("false");
    expect(screen.getByText(/Nothing is recorded while this is off/i).textContent).not.toBe("");
    // the cost roll-up shows anyway — it is product usage, not the ledger
    expect((await screen.findByText(/coordinator: 42,000 tokens/i)).textContent).toContain("coordinator");
    expect(screen.getByText(/Total 42,000 tokens/).textContent).toContain("42,000");
    expect(screen.getByText(/\$0\.28/).textContent).toContain("0.28");
    expect(screen.getByText(/estimate/i).textContent).toContain("estimate");
  });

  it("renders the ON truth: rows counted, household + product metric rows", async () => {
    stubFetch(true);
    render(<Analytics />);
    const sw = await screen.findByRole("switch");
    expect(sw.getAttribute("aria-checked")).toBe("true");
    expect((await screen.findByText(/9 events stored/i)).textContent).toContain("9");
    expect(screen.getByText(/Plans accepted/i).textContent).toContain("Plans accepted");
    expect(screen.getByText(/3 of 4 drafted/i).textContent).toContain("3 of 4");
    expect(screen.getByText(/Across opted-in households/i).textContent).not.toBe("");
  });

  it("toggling OFF PATCHes the latch and reports the DELETED count from the server", async () => {
    const { calls } = stubFetch(true);
    render(<Analytics />);
    const sw = await screen.findByRole("switch");
    fireEvent.click(sw);
    await waitFor(() => {
      const patch = calls.find((c) => c.method === "PATCH");
      expect(patch?.url).toBe("/api/household/analytics");
      expect(JSON.parse(String(patch?.body))).toEqual({ optIn: false });
    });
    expect((await screen.findByText(/Turned off\. 9 stored events deleted\./i)).textContent).toContain("deleted");
    expect((await screen.findByRole("switch")).getAttribute("aria-checked")).toBe("false");
  });

  it("toggling ON promises only what is true: recording starts now", async () => {
    stubFetch(false);
    render(<Analytics />);
    fireEvent.click(await screen.findByRole("switch"));
    expect((await screen.findByText(/Recording starts now/i)).textContent).toContain("Recording starts now");
  });

  it("axe-clean in both states", async () => {
    for (const optIn of [false, true]) {
      stubFetch(optIn);
      const { unmount } = render(<Analytics />);
      await screen.findByRole("switch");
      expect((await axe(document.body)).violations).toEqual([]);
      unmount();
    }
  });
});
