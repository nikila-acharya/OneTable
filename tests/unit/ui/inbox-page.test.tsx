/**
 * R1 — Inbox page (AG05): pending proposals decide through the live API
 * (no optimistic flips), approved proposals apply, reversible actions undo.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { axe } from "jest-axe";
import InboxPage from "@/app/inbox/page";

// No auto-cleanup without vitest globals:true (see vitest.config.ts).
afterEach(cleanup);

const APPROVAL_ID = "6f9d2a6b-0e3f-4e1c-9a2b-1c2d3e4f5a6b";
const ACTION_ID = "11111111-2222-3333-4444-555555555555";

const json = (v: unknown): Response =>
  ({ ok: true, status: 200, json: async () => v }) as unknown as Response;

let posts: Array<{ url: string; body?: string }> = [];

beforeEach(() => {
  posts = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
      if (init?.method === "POST") {
        posts.push({ url, body: init.body });
        return json({ ok: true });
      }
      if (url === "/api/approvals") {
        return json({
          approvals: [
            {
              id: APPROVAL_ID,
              tool: "accept_plan",
              status: "pending",
              summary: "Accept the drafted week",
              proposal: {},
              createdAt: "2026-12-11T10:00:00.000Z",
              decidedAt: null,
            },
          ],
        });
      }
      if (url === "/api/actions") {
        return json({
          actions: [
            {
              id: ACTION_ID,
              agent: "planner",
              tool: "draft_plan",
              level: "A",
              createdAt: "2026-12-11T10:00:01.000Z",
              reversible: true,
              undoneAt: null,
              inputsSummary: {},
              resultSummary: {},
            },
          ],
        });
      }
      return json({});
    }),
  );
});

afterEach(() => vi.unstubAllGlobals());

describe("Inbox page", () => {
  it("lists the pending proposal and the action trail", async () => {
    render(<InboxPage />);
    expect(await screen.findByText("Accept the drafted week")).toBeTruthy();
    expect(screen.getByText(/planner: draft_plan/)).toBeTruthy();
  });

  it("approve posts the decision to the decision route — nothing local", async () => {
    render(<InboxPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Approve" }));
    await waitFor(() =>
      expect(posts.some((p) => p.url === `/api/approvals/${APPROVAL_ID}` && p.body?.includes("approve"))).toBe(true),
    );
  });

  it("undo targets the action endpoint for reversible rows", async () => {
    render(<InboxPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Undo" }));
    await waitFor(() =>
      expect(posts.some((p) => p.url === `/api/actions/${ACTION_ID}/undo`)).toBe(true),
    );
  });

  it("no serious axe violations", async () => {
    const { container } = render(<InboxPage />);
    await screen.findByText("Accept the drafted week");
    const results = await axe(container, { rules: { "color-contrast": { enabled: false } } });
    const serious = results.violations.filter(
      (v) => v.impact === "serious" || v.impact === "critical",
    );
    expect(serious.map((v) => v.id)).toEqual([]);
  });
});
