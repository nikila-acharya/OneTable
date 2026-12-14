/**
 * R3 slice C2 — the AG06 block on the Settings page: it renders what the API
 * offers (never invents toggles), a save round-trips the exact patch shape,
 * and the section is axe-clean. The route/service contract behind it is tested
 * separately; this is the "one settings page" AC from PRD 8 AG06.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { axe } from "jest-axe";
import { AgentAutonomy } from "@/components/settings/AgentAutonomy";

afterEach(cleanup);

const json = (v: unknown): Response => ({ ok: true, status: 200, json: async () => v }) as unknown as Response;

const SETTINGS = {
  agentPaused: false,
  weeklyRunWeekday: 0,
  weeklyRunHour: 9,
  quietStartMinute: 1260,
  quietEndMinute: 420,
  nudgeCapPerDay: 2,
  tools: [
    { name: "draft_plan", level: "A" },
    { name: "import_recipe_url", level: "A" },
    { name: "write_memory", level: "P" }, // already demoted
  ],
};

let patches: Record<string, unknown>[] = [];

beforeEach(() => {
  patches = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
      if (init?.method === "PATCH") {
        patches.push(JSON.parse(init.body ?? "{}") as Record<string, unknown>);
        return json({ ...SETTINGS, askFirstTools: ["draft_plan", "write_memory"] });
      }
      return json(SETTINGS);
    }),
  );
});

afterEach(() => vi.unstubAllGlobals());

describe("AgentAutonomy (AG06 settings block)", () => {
  it("renders the pause switch, schedule, quiet hours and ONLY the offered A tools", async () => {
    render(<AgentAutonomy />);
    expect(await screen.findByText(/Agent autonomy/i)).toBeTruthy();
    expect(screen.getByLabelText(/pause the agents/i)).toBeTruthy();
    expect(screen.getByLabelText(/^Day/)).toBeTruthy();
    expect(screen.getByLabelText(/Max nudges\/day/i)).toBeTruthy();
    // human labels for demotable tools; nothing else is offered
    expect(screen.getByLabelText(/Draft the week's plan/i)).toBeTruthy();
    expect(screen.getByLabelText(/Write to household memory/i)).toBeTruthy();
    expect(screen.queryByText(/accept_plan/i)).toBeNull();
    expect(screen.queryByText(/delete_data/i)).toBeNull();
    // the already-demoted tool comes back checked
    expect((screen.getByLabelText(/Write to household memory/i) as HTMLInputElement).checked).toBe(true);
  });

  it("toggle + save PATCHes the full settings shape derived from the controls", async () => {
    render(<AgentAutonomy />);
    const swap = (await screen.findByLabelText(/Draft the week's plan/i)) as HTMLInputElement;
    fireEvent.click(swap); // now checked -> ask first
    fireEvent.click(screen.getByLabelText(/pause the agents/i));
    fireEvent.change(screen.getByLabelText(/^Day/), { target: { value: "3" } });
    fireEvent.click(screen.getByRole("button", { name: /Save agent settings/i }));

    await waitFor(() => expect(patches.length).toBe(1));
    const body = patches[0]!;
    expect(body.agentPaused).toBe(true);
    expect(body.askFirstTools).toEqual(["draft_plan", "write_memory"]); // union of prior + new
    expect(body.weeklyRunWeekday).toBe(3);
    expect(body.weeklyRunHour).toBe(9);
    expect(body.quietStartMinute).toBe(1260);
    expect(body.quietEndMinute).toBe(420);
    expect(body.nudgeCapPerDay).toBe(2);
    expect(await screen.findByText(/Saved\. The next agent run/i)).toBeTruthy();
  });

  it("a refused PATCH is surfaced honestly and says nothing changed", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
        if (init?.method === "PATCH") {
          return { ok: false, status: 400, json: async () => ({ error: "invalid_askFirstTools" }) } as unknown as Response;
        }
        return json(SETTINGS);
      }),
    );
    render(<AgentAutonomy />);
    fireEvent.click(await screen.findByLabelText(/Draft the week's plan/i));
    fireEvent.click(screen.getByRole("button", { name: /Save agent settings/i }));
    expect(await screen.findByText(/refused/i)).toBeTruthy();
  });

  it("no serious axe violations", async () => {
    const { container } = render(<AgentAutonomy />);
    await screen.findByText(/Agent autonomy/i);
    const results = await axe(container, { rules: { "color-contrast": { enabled: false } } });
    const serious = results.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
    expect(serious.map((v) => v.id)).toEqual([]);
  });
});
