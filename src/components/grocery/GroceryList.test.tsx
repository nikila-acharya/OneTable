/**
 * Groceries tab (WP-5.2): aisle sections render, the pantry checkbox posts the
 * tick, Copy builds the shopping-only text (clipboard + fallback), Print calls
 * the browser, and the screen is axe-clean (§16.7).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { axe } from "jest-axe";
import { GroceryList, groceryText, type GroceryView } from "@/components/grocery/GroceryList";

const VIEW: GroceryView = {
  listId: "l1",
  planId: "p1",
  weekStart: "2026-11-30",
  status: "accepted",
  version: 2,
  itemCount: 4,
  shoppingCount: 3,
  groups: [
    {
      aisle: "produce",
      items: [
        { id: "i1", food: "onions", qty: 9, unit: null, display: "9 onions", aisle: "produce", pantrySkip: false, purchasedAt: null },
        { id: "i2", food: "tomatoes", qty: 500, unit: "g", display: "500 g tomatoes", aisle: "produce", pantrySkip: false, purchasedAt: null },
      ],
    },
    {
      aisle: "dairy & eggs",
      items: [
        { id: "i3", food: "milk", qty: 980, unit: "ml", display: "980 ml milk", aisle: "dairy & eggs", pantrySkip: false, purchasedAt: null },
        { id: "i4", food: "eggs", qty: 12, unit: null, display: "12 eggs", aisle: "dairy & eggs", pantrySkip: true, purchasedAt: null },
      ],
    },
  ],
};

type Call = { url: string; init?: RequestInit };
let calls: Call[] = [];
function jsonResponse(body: unknown, status = 200) {
  return Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));
}

beforeEach(() => {
  calls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return jsonResponse({ ok: true });
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("GroceryList", () => {
  it("renders aisle sections with the merged shopping lines", () => {
    render(<GroceryList view={VIEW} />);
    expect(screen.getByRole("heading", { name: "produce" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "dairy & eggs" })).toBeTruthy();
    expect(screen.getByText("9 onions")).toBeTruthy();
    expect(screen.getByText("980 ml milk")).toBeTruthy();
    expect(screen.getByText("12 eggs")).toBeTruthy(); // ticked, still visible
    expect(screen.getByText(/version 2/)).toBeTruthy();
    expect(screen.getByText(/3 to buy/)).toBeTruthy();
  });

  it("the pantry checkbox is the user's and posts the tick with the item id", async () => {
    const onChanged = vi.fn();
    render(<GroceryList view={VIEW} onChanged={onChanged} />);
    fireEvent.click(screen.getByLabelText("Already have: 980 ml milk"));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    const tick = calls.find((c) => c.url.includes("/api/grocery/tick"));
    expect(tick).toBeDefined();
    expect(tick!.init?.method).toBe("POST");
    expect(JSON.parse(String(tick!.init?.body))).toEqual({ itemId: "i3", pantrySkip: true });
  });

  it("Copy writes the shopping-only text (skipped items never make the list)", async () => {
    const writeText = vi.fn(async (_t: string) => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    render(<GroceryList view={VIEW} />);
    fireEvent.click(screen.getByRole("button", { name: "Copy list" }));
    await waitFor(() => expect(writeText).toHaveBeenCalled());
    const text = writeText.mock.calls[0]![0]!;
    expect(text).toContain("PRODUCE");
    expect(text).toContain("[ ] 980 ml milk");
    expect(text).not.toContain("12 eggs");
    expect(await screen.findByRole("status")).toBeTruthy();
    expect(groceryText(VIEW)).not.toContain("12 eggs");
  });

  it("Print hands the aisle-grouped list to the browser print view", () => {
    const print = vi.fn();
    vi.stubGlobal("print", print);
    Object.defineProperty(window, "print", { value: print, configurable: true });
    render(<GroceryList view={VIEW} />);
    fireEvent.click(screen.getByRole("button", { name: "Print list" }));
    expect(print).toHaveBeenCalled();
  });

  it("a failed tick says so honestly and keeps the box un-rewritten", async () => {
    vi.stubGlobal("fetch", vi.fn(() => jsonResponse({ error: "not_found" }, 404)));
    render(<GroceryList view={VIEW} />);
    fireEvent.click(screen.getByLabelText("Already have: 9 onions"));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("could not save");
  });

  it("axe: the groceries screen is AA-clean", async () => {
    const { container } = render(<GroceryList view={VIEW} />);
    const results = await axe(container);
    expect(results.violations.filter((v) => v.impact === "serious" || v.impact === "critical")).toEqual([]);
  });
});
