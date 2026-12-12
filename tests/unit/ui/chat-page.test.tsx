/**
 * R1 — Chat page: history load, guarded send round-trip, and the a11y floor
 * (jest-axe, same rule set as the plan/grocery component tests).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { axe } from "jest-axe";
import ChatPage from "@/app/chat/page";

// vitest config has no globals:true, so RTL's auto-cleanup is inactive —
// without this, renders from earlier tests leak into later queries.
afterEach(cleanup);

type FetchFn = (input: string, init?: { method?: string; body?: string }) => Promise<Response>;

const json = (v: unknown): Response =>
  ({ ok: true, status: 200, json: async () => v }) as unknown as Response;

let fetchMock: ReturnType<typeof vi.fn<FetchFn>>;

beforeEach(() => {
  // ChatUI auto-scrolls its thread; jsdom ships no scrollIntoView.
  Object.defineProperty(window.HTMLElement.prototype, "scrollIntoView", {
    configurable: true,
    value: () => {},
  });
  fetchMock = vi.fn<FetchFn>(async (url, init) => {
    if (url === "/api/agents/chat" && init?.method === "POST") {
      return json({
        message: "✓ planner: Drafted 21 meals.",
        cards: [],
        blocked: false,
        approvalId: null,
      });
    }
    if (url === "/api/agents/chat") {
      return json({
        messages: [
          { id: "m1", role: "user", content: "plan my week", createdAt: "2026-12-11T10:00:00.000Z" },
          { id: "m2", role: "assistant", content: "Drafted 21 meals.", createdAt: "2026-12-11T10:00:05.000Z" },
        ],
      });
    }
    return json({});
  });
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Chat page", () => {
  it("renders the persisted thread on load", async () => {
    render(<ChatPage />);
    expect(await screen.findByText("plan my week")).toBeTruthy();
    expect(screen.getByText("Drafted 21 meals.")).toBeTruthy();
  });

  it("shows the sign-in prompt for an unauthenticated visitor", async () => {
    fetchMock.mockImplementation(async () => ({ ok: false, status: 401, json: async () => ({}) }) as unknown as Response);
    render(<ChatPage />);
    expect(((await screen.findByRole("alert")).textContent ?? "").toLowerCase()).toContain("sign in");
  });

  it("sends a message and appends the guarded reply", async () => {
    render(<ChatPage />);
    await screen.findByText("plan my week");
    const input = screen.getByPlaceholderText(/tell me about your household/i);
    fireEvent.change(input, { target: { value: "plan meals again" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/agents/chat",
        expect.objectContaining({ method: "POST" }),
      ),
    );
    expect(await screen.findByText("✓ planner: Drafted 21 meals.")).toBeTruthy();
  });

  it("has no serious axe violations in the ready state", async () => {
    const { container } = render(<ChatPage />);
    await screen.findByText("plan my week");
    const results = await axe(container, { rules: { "color-contrast": { enabled: false } } });
    const serious = results.violations.filter(
      (v) => v.impact === "serious" || v.impact === "critical",
    );
    expect(serious.map((v) => v.id)).toEqual([]);
  });
});
