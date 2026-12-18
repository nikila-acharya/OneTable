/**
 * RX01 close-out (WP-3.8 via S6): the recipe screen scales servings, keeps
 * free-text lines verbatim, and the lite cook mode steps through the method
 * with parsed timers ticking client-side. Old payloads (no structured fields)
 * must still render exactly as before.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { axe } from "jest-axe";
import { RecipeDetail, type DetailView } from "../../src/components/recipes/RecipeDetail";
import { CookMode } from "../../src/components/recipes/CookMode";

const RECIPE: DetailView = {
  title: "Lentil Dal",
  author: "A. Cook",
  sourceUrl: null,
  sourceDomain: null,
  prepMinutes: 5,
  cookMinutes: 25,
  totalMinutes: 30,
  cuisine: "Indian",
  ingredients: ["200 g lentils", "a pinch of salt"],
  steps: ["Rinse the lentils.", "Simmer for 20 minutes."],
  yieldServings: 4,
  scalableIngredients: [
    { rawText: "200 g lentils", qty: "200", unit: "g", food: "lentils" },
    { rawText: "a pinch of salt", qty: null, unit: null, food: "salt" },
  ],
  method: [
    { position: 1, sectionTitle: null, text: "Rinse the lentils.", timerSeconds: null },
    { position: 2, sectionTitle: "Stove", text: "Simmer for 20 minutes.", timerSeconds: 1200 },
  ],
  nutrition: { kcal: 210, protein_g: 12.5 },
};

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("servings scaling (RX01)", () => {
  it("starts at the stored yield and rescales parsed lines only", () => {
    render(<RecipeDetail recipe={RECIPE} />);
    expect(screen.getByText(/4 servings/)).toBeTruthy();
    const list = screen.getByTestId("scaled-ingredients");
    expect(within(list).getByText("200 g lentils")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "More servings" }));
    expect(screen.getByText(/5 servings/)).toBeTruthy();
    expect(within(list).getByText("250 g lentils")).toBeTruthy();
    expect(within(list).getByText("a pinch of salt")).toBeTruthy(); // verbatim
  });

  it("per-serving nutrition is shown and does not pretend to scale", () => {
    render(<RecipeDetail recipe={RECIPE} />);
    fireEvent.click(screen.getByRole("button", { name: "More servings" }));
    expect(screen.getByTestId("nutrition-line").textContent).toContain("about 210 kcal");
  });

  it("legacy payload: no stepper, verbatim lines", () => {
    render(<RecipeDetail recipe={{ ...RECIPE, yieldServings: undefined, scalableIngredients: undefined, method: undefined, nutrition: null }} />);
    expect(screen.queryByRole("button", { name: "More servings" })).toBeNull();
    expect(screen.queryByTestId("nutrition-line")).toBeNull();
    const list = screen.getByTestId("scaled-ingredients");
    expect(within(list).getByText("200 g lentils")).toBeTruthy();
    expect(within(list).getByText("a pinch of salt")).toBeTruthy();
  });
});

describe("cook mode lite (RX01)", () => {
  it("steps through the method with the parsed timer", () => {
    vi.useFakeTimers();
    render(<RecipeDetail recipe={RECIPE} />);
    fireEvent.click(screen.getByRole("button", { name: "Start cooking" }));
    const region = screen.getByLabelText("Cook mode");
    expect(within(region).getByText("Step 1 of 2")).toBeTruthy();
    expect(within(region).getByText("Rinse the lentils.")).toBeTruthy();
    // step 1 has no timer
    expect(within(region).queryByRole("button", { name: "Start timer" })).toBeNull();

    fireEvent.click(within(region).getByRole("button", { name: "Next step" }));
    expect(within(region).getByText("Stove")).toBeTruthy();
    const timer = within(region).getByRole("timer");
    expect(timer.textContent).toBe("20:00");

    fireEvent.click(within(region).getByRole("button", { name: "Start timer" }));
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(within(region).getByRole("timer").textContent).toBe("19:00");
    act(() => {
      vi.advanceTimersByTime(1_140_000);
    });
    expect(within(region).getByRole("timer").textContent).toBe("0:00");
    expect(within(region).getByText("Time")).toBeTruthy();
  });

  it("Back honours the first step and the tail shows an honest end", () => {
    render(<RecipeDetail recipe={RECIPE} />);
    fireEvent.click(screen.getByRole("button", { name: "Start cooking" }));
    const region = screen.getByLabelText("Cook mode");
    expect((within(region).getByRole("button", { name: "Back" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(region).getByRole("button", { name: "Next step" }));
    fireEvent.click(within(region).getByRole("button", { name: "Back" }));
    expect(within(region).getByText("Step 1 of 2")).toBeTruthy();
    fireEvent.click(within(region).getByRole("button", { name: "Next step" }));
    expect(within(region).getByText("All steps done.")).toBeTruthy();
    // exit restores the full list
    fireEvent.click(screen.getByRole("button", { name: "Exit cook mode" }));
    expect(screen.getByText("Simmer for 20 minutes.")).toBeTruthy();
  });
});

it("the recipe screen has no serious or critical axe violations (§16.7)", async () => {
  const { container } = render(<RecipeDetail recipe={RECIPE} />);
  fireEvent.click(screen.getByRole("button", { name: "Start cooking" }));
  const results = await axe(container);
  expect(results.violations.filter((v) => v.impact === "serious" || v.impact === "critical")).toEqual([]);
});

/* ---------------------------------------------------------------- WP-5.4 */

const COOK = { slotId: "s1", date: "2026-12-02", mealType: "dinner" };

type Call = { url: string; body: unknown };
function stubFetch(json: (url: string) => { status: number; body: unknown }) {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string, init?: RequestInit) => {
      calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      const res = json(url);
      return Promise.resolve(new Response(JSON.stringify(res.body), { status: res.status }));
    }),
  );
  return calls;
}

describe("wake lock while cooking (WP-5.4 RX01)", () => {
  let requests: ReturnType<typeof vi.fn>;
  let release: ReturnType<typeof vi.fn>;

  function installWakeLock(opts?: { reject?: boolean }) {
    release = vi.fn(async () => {});
    requests = vi.fn(async () => {
      if (opts?.reject) throw new Error("NotAllowedError");
      return { release };
    });
    Object.defineProperty(window.navigator, "wakeLock", { value: { request: requests }, configurable: true });
  }

  afterEach(() => {
    Reflect.deleteProperty(window.navigator, "wakeLock");
    vi.unstubAllGlobals();
  });

  it("requests the screen lock when cook mode mounts and releases when it exits", async () => {
    installWakeLock();
    const { unmount } = render(<CookMode steps={RECIPE.method!} />);
    await waitFor(() => expect(requests).toHaveBeenCalledTimes(1));
    expect(requests).toHaveBeenCalledWith("screen");
    unmount();
    await waitFor(() => expect(release).toHaveBeenCalledTimes(1));
  });

  it("re-arms the lock when the tab becomes visible again (browsers drop it on hide)", async () => {
    installWakeLock();
    render(<CookMode steps={RECIPE.method!} />);
    await waitFor(() => expect(requests).toHaveBeenCalledTimes(1));
    document.dispatchEvent(new Event("visibilitychange"));
    await waitFor(() => expect(requests).toHaveBeenCalledTimes(2));
  });

  it("cooking is identical when the API is absent — the lock is a convenience", async () => {
    render(<CookMode steps={RECIPE.method!} />);
    expect(screen.getByText("Step 1 of 2")).toBeTruthy();
    // jsdom without wakeLock must not throw anywhere in the effect.
    cleanup();

    installWakeLock({ reject: true });
    render(<CookMode steps={RECIPE.method!} />);
    await waitFor(() => expect(requests).toHaveBeenCalledTimes(1));
    expect(screen.getByText("Step 1 of 2")).toBeTruthy();
  });
});

describe("mark-as-cooked hand-off (WP-5.4)", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("arriving from a plan slot's Cook link starts cook mode and offers the hand-off", async () => {
    const calls = stubFetch(() => ({ status: 200, body: { actionId: "a1" } }));
    render(<RecipeDetail recipe={RECIPE} cook={COOK} />);
    const region = screen.getByLabelText("Cook mode"); // NO "Start cooking" click
    fireEvent.click(within(region).getByRole("button", { name: "Mark as cooked" }));
    expect((await screen.findByTestId("cooked-confirm")).textContent).toContain("Marked dinner on 2026-12-02 as cooked.");
    const post = calls.find((c) => c.url.includes("/api/plans/slots/s1/outcome"));
    expect(post?.body).toEqual({ outcome: "cooked" });
    // the same action stays undoable through the shared undo route — the hand-off
    // posts exactly the WP-6.1 body, nothing bespoke.
    expect(within(region).queryByRole("button", { name: "Mark as cooked" })).toBeNull();
  });

  it("cooking from the recipe box (no slot) shows NO hand-off button", () => {
    render(<RecipeDetail recipe={RECIPE} />);
    fireEvent.click(screen.getByRole("button", { name: "Start cooking" }));
    expect(screen.queryByRole("button", { name: "Mark as cooked" })).toBeNull();
  });

  it("a refused record is honest and retryable", async () => {
    stubFetch(() => ({ status: 404, body: { message: "no such slot for this household" } }));
    render(<RecipeDetail recipe={RECIPE} cook={COOK} />);
    fireEvent.click(screen.getByRole("button", { name: "Mark as cooked" }));
    expect((await screen.findByRole("alert")).textContent).toContain("no such slot for this household");
    expect(screen.getByRole("button", { name: "Mark as cooked" })).toBeTruthy();
  });
});

describe("add missing items to groceries (WP-5.4 RX01)", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("hidden when the recipe has no ingredient lines", () => {
    render(<CookMode steps={RECIPE.method!} />);
    expect(screen.queryByText("Missing something?")).toBeNull();
  });

  it("taps run-out lines and posts the raw text to the grocery seam", async () => {
    const calls = stubFetch(() => ({ status: 200, body: { listId: "l", version: 1, added: 1, restored: 0, already: 0 } }));
    render(<CookMode steps={RECIPE.method!} ingredients={RECIPE.ingredients} />);
    const salt = screen.getByRole("checkbox", { name: "a pinch of salt" });
    fireEvent.click(salt);
    fireEvent.click(screen.getByRole("button", { name: "Add 1 missing to groceries" }));
    expect((await screen.findByTestId("grocery-confirm")).textContent).toContain("Added 1 item to your grocery list.");
    const post = calls.find((c) => c.url.includes("/api/grocery/missing"));
    expect(post?.body).toEqual({ items: ["a pinch of salt"] });
    // selection clears after a recorded success — a re-tap would re-post
    expect((screen.getByRole("checkbox", { name: "a pinch of salt" }) as HTMLInputElement).checked).toBe(false);
  });

  it("names restores and already-on-list counts, not just 'added'", async () => {
    stubFetch(() => ({ status: 200, body: { listId: "l", version: 1, added: 0, restored: 2, already: 1 } }));
    render(<CookMode steps={RECIPE.method!} ingredients={RECIPE.ingredients} />);
    fireEvent.click(screen.getByRole("checkbox", { name: "200 g lentils" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "a pinch of salt" }));
    fireEvent.click(screen.getByRole("button", { name: "Add 2 missing to groceries" }));
    expect((await screen.findByTestId("grocery-confirm")).textContent).toContain('put back 2 you had ticked as "at home"; 1 were already on the list.');
  });

  it("no grocery list yet (409) keeps the selection and says why", async () => {
    stubFetch(() => ({ status: 409, body: { message: "there is no grocery list yet — approve the week and draft the list first" } }));
    render(<CookMode steps={RECIPE.method!} ingredients={RECIPE.ingredients} />);
    fireEvent.click(screen.getByRole("checkbox", { name: "200 g lentils" }));
    fireEvent.click(screen.getByRole("button", { name: "Add 1 missing to groceries" }));
    expect((await screen.findByTestId("grocery-confirm")).textContent).toContain("there is no grocery list yet");
    expect((screen.getByRole("checkbox", { name: "200 g lentils" }) as HTMLInputElement).checked).toBe(true);
  });

  it("the completed cook mode (hand-off + missing items) is axe-clean (§16.7)", async () => {
    stubFetch(() => ({ status: 200, body: { actionId: "a1" } }));
    const { container } = render(<RecipeDetail recipe={RECIPE} cook={COOK} />);
    fireEvent.click(screen.getByRole("checkbox", { name: "200 g lentils" }));
    const results = await axe(container);
    expect(results.violations.filter((v) => v.impact === "serious" || v.impact === "critical")).toEqual([]);
  });
});
