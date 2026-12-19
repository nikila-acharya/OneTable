/**
 * R1 — the PV03 settings page: the exact-phrase gate, the DELETE round trip,
 * and sign-out after erasure (a JWT cannot be revoked from the server, so the
 * client ending the session is the revocation UX).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { axe } from "jest-axe";
import SettingsPage from "@/app/settings/page";

// No auto-cleanup without vitest globals:true (see vitest.config.ts).
afterEach(cleanup);

const signOut = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("next-auth/react", () => ({ signOut }));

const json = (v: unknown): Response =>
  ({ ok: true, status: 200, json: async () => v }) as unknown as Response;

let calls: Array<{ url: string; method: string; body?: string }> = [];

beforeEach(() => {
  calls = [];
  signOut.mockClear();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
      const method = init?.method ?? "GET";
      calls.push({ url, method, body: init?.body });
      // AG06 (slice C2) rides in on the same page: answer its loader too so the
      // PV03 assertions see the component in its ready state, not the error one.
      if (url === "/api/agents/settings") {
        return json({
          agentPaused: false,
          weeklyRunWeekday: 0,
          weeklyRunHour: 9,
          quietStartMinute: 1260,
          quietEndMinute: 420,
          nudgeCapPerDay: 2,
          tools: [
            { name: "draft_plan", level: "A" },
            { name: "import_recipe_url", level: "A" },
          ],
        });
      }
      // R5 slice E2 rides in on the same page: answer the activity loader with
      // an empty-but-valid shape so the PV03 assertions stay in the ready state.
      if (url === "/api/household/activity") {
        return json({
          weekStart: "2026-12-14",
          members: [],
          tips: [],
          hiddenPoolCount: 0,
          guidance: {
            adult: { minutesMin: 150, minutesMax: 300, strengthDaysMin: 2, source: "HHS PAG" },
            child: { minutesPerDay: 60, source: "HHS PAG" },
            under6: { guidance: "Be active throughout the day.", source: "HHS PAG" },
          },
        });
      }
      if (method === "DELETE") return json({ deleted: true });
      return json({ name: "Test Household", timezone: "UTC", members: 2 });
    }),
  );
});

afterEach(() => vi.unstubAllGlobals());

describe("Settings page (PV03)", () => {
  it("shows the household summary", async () => {
    render(<SettingsPage />);
    expect(await screen.findByText("Test Household")).toBeTruthy();
  });

  it("the delete button stays disabled until the exact phrase is typed", async () => {
    render(<SettingsPage />);
    const button = (await screen.findByRole("button", { name: "Delete my data" })) as HTMLButtonElement;
    expect(button.disabled).toBe(true);

    // Near-miss (wrong case) must NOT enable it — the friction is the point.
    fireEvent.change(screen.getByLabelText(/type/i), { target: { value: "delete my data" } });
    expect((screen.getByRole("button", { name: "Delete my data" }) as HTMLButtonElement).disabled).toBe(true);

    fireEvent.change(screen.getByLabelText(/type/i), { target: { value: "DELETE MY DATA" } });
    expect(button.disabled).toBe(false);
  });

  it("a server-side confirmation mismatch is surfaced and does NOT sign out", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown, init?: { method?: string; body?: string }) => {
        if (init?.method === "DELETE") {
          return { ok: false, status: 400, json: async () => ({ error: "confirmation_mismatch" }) } as unknown as Response;
        }
        if (String(input) === "/api/household/activity") {
          return json({
            weekStart: "2026-12-14",
            members: [],
            tips: [],
            hiddenPoolCount: 0,
            guidance: {
              adult: { minutesMin: 150, minutesMax: 300, strengthDaysMin: 2, source: "HHS PAG" },
              child: { minutesPerDay: 60, source: "HHS PAG" },
              under6: { guidance: "Be active throughout the day.", source: "HHS PAG" },
            },
          });
        }
        return json({ name: "H", timezone: "UTC", members: 1 });
      }),
    );
    render(<SettingsPage />);
    await screen.findByText("H");
    fireEvent.change(screen.getByLabelText(/type/i), { target: { value: "DELETE MY DATA" } });
    fireEvent.click(screen.getByRole("button", { name: "Delete my data" }));
    expect(
      await screen.findByText(/did not match — nothing was deleted/i),
    ).toBeTruthy();
    expect(signOut).not.toHaveBeenCalled();
  });

  it("a successful erase signs the user out (the JWT has no server-side revoke)", async () => {
    render(<SettingsPage />);
    await screen.findByText("Test Household");
    fireEvent.change(screen.getByLabelText(/type/i), { target: { value: "DELETE MY DATA" } });
    fireEvent.click(screen.getByRole("button", { name: "Delete my data" }));
    await waitFor(() => expect(signOut).toHaveBeenCalled());
    expect(calls.some((c) => c.method === "DELETE" && c.url === "/api/household")).toBe(true);
  });

  it("no serious axe violations", async () => {
    const { container } = render(<SettingsPage />);
    await screen.findByText("Test Household");
    const results = await axe(container, { rules: { "color-contrast": { enabled: false } } });
    const serious = results.violations.filter(
      (v) => v.impact === "serious" || v.impact === "critical",
    );
    expect(serious.map((v) => v.id)).toEqual([]);
  });
});
