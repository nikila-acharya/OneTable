"use client";

/**
 * WP-7.1 — the public sample week (PRD 5.7, journey stage 1).
 *
 * Visitors see one honest demo week before they have an account: up to three
 * recipe links (optional) planned against the same starter library and the
 * same RD-signed rule set the product uses. This page collects NO health
 * data — no names, ages, allergies or conditions; the server plans for a
 * fixed neutral profile. Nothing is stored: the request returns a week and
 * the server keeps nothing between requests (there is no session to keep it
 * in). The copy says exactly that, and says what is NOT on offer here (a
 * week built around a real family needs an account and the consent step).
 */
import { useState } from "react";

type LinkOutcome =
  | { url: string; status: "included"; title: string; kcalPerServing: number; author: string | null; inWeek: boolean }
  | { url: string; status: "skipped"; reason: string }
  | { url: string; status: "unbanded"; title: string; reason: string };

type Meal = {
  date: string;
  mealType: "breakfast" | "lunch" | "dinner" | "snack";
  recipe: { id: string; name: string; caloriesPerServing: number; allergens: string[]; isOwnSource: boolean };
  locked: boolean;
};

type WeekResponse =
  | {
      ok: true;
      weekStart: string;
      seed: number;
      ruleSetVersion: string;
      floorsReviewed: boolean;
      rationale: string;
      meals: Meal[];
      links: LinkOutcome[];
    }
  | { ok: false; error: string; detail?: string; links: LinkOutcome[] };

const MAX_LINKS = 3;

async function requestWeek(urls: string[], seed?: number): Promise<WeekResponse> {
  const res = await fetch("/api/sample/week", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(seed === undefined ? { urls } : { urls, seed }),
  });
  return (await res.json()) as WeekResponse;
}

const DAY_ORDER: Meal["mealType"][] = ["breakfast", "lunch", "dinner"];

function formatDay(iso: string): string {
  // ISO weekdays only: never today-relative maths, so the table stays stable
  // across time zones and re-renders.
  return new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });
}

export default function SampleApp() {
  const [urls, setUrls] = useState<string[]>([]);
  const [week, setWeek] = useState<WeekResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [netError, setNetError] = useState<string | null>(null);

  const filled = urls.map((u) => u.trim()).filter(Boolean);

  async function build(seed?: number) {
    setBusy(true);
    setNetError(null);
    try {
      setWeek(await requestWeek(filled, seed));
    } catch {
      setWeek(null);
      setNetError("We could not reach the server just now. Please try again.");
    } finally {
      setBusy(false);
    }
  }

  const days = week?.ok ? [...new Set(week.meals.map((m) => m.date))].sort() : [];

  return (
    <main className="ot-home" aria-busy={busy}>
      <div className="ot-home-card ot-card ot-card--white" style={{ width: "min(680px, 100%)" }}>
        <div className="logo" aria-hidden="true" />
        <div className="wordmark">OneTable — sample week</div>
        <p className="muted">
          Paste up to three recipe links and see the kind of week OneTable plans. No account needed.
          Nothing about this visit is saved, and no health or allergy questions are asked — a week
          built around your actual family starts at sign-up, where you decide what is shared.
        </p>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            void build();
          }}
        >
          {Array.from({ length: MAX_LINKS }, (_, i) => (
            <p key={i}>
              <label className="muted" htmlFor={`sample-link-${i}`}>
                Recipe link {i + 1} {i > 0 ? "(optional)" : ""}
              </label>
              <br />
              <input
                id={`sample-link-${i}`}
                type="url"
                name={`sample-link-${i}`}
                placeholder="https://example.com/recipe"
                style={{ width: "100%", maxWidth: 420, padding: "6px 8px" }}
                value={urls[i] ?? ""}
                onChange={(e) =>
                  setUrls((prev) => {
                    const next = [...prev];
                    next[i] = e.target.value;
                    return next;
                  })
                }
                disabled={busy}
              />
            </p>
          ))}
          <p>
            <button className="ot-linkbtn" type="submit" disabled={busy}>
              {busy ? "Building…" : "Build my sample week"}
            </button>{" "}
            <button
              type="button"
              className="ot-linkbtn"
              disabled={busy}
              onClick={() => void build(Math.floor(Math.random() * 2147483646))}
            >
              {busy ? "Building…" : "Try another sample week"}
            </button>
          </p>
        </form>

        {netError ? <p className="ot-note ot-note--warn" role="status">{netError}</p> : null}

        {week && !week.ok ? (
          <div role="status">
            <p className="ot-note ot-note--warn">
              {week.error === "too_many_links"
                ? "Up to three links, please."
                : week.error === "planner_refused"
                  ? `The planner refused this pool: ${week.detail ?? "no detail"} — try different links or build from the starter library alone (submit with no links).`
                  : "Something went wrong on our side building the sample. Please try again."}
            </p>
          </div>
        ) : null}

        {week && week.ok ? (
          <section aria-label="Sample week results">
            <h2>Week of {week.weekStart}</h2>
            {week.links.length > 0 ? (
              <ul aria-label="What happened to your links">
                {week.links.map((l, i) => (
                  <li key={i}>
                    {l.status === "included" ? (
                      <span className="ot-status ot-status--ok">{l.title}</span>
                    ) : l.status === "unbanded" ? (
                      <span className="ot-status ot-status--warn">{l.title}</span>
                    ) : (
                      <span className="ot-status">{l.url}</span>
                    )}
                    {" — "}
                    {l.status === "included"
                      ? l.inWeek
                        ? `planned as your own source (${l.kcalPerServing} kcal/serving${l.author ? `, by ${l.author}` : ""})`
                        : `imported, but not drawn into this particular week — the reviewed energy bands and time caps still have the final say. "Try another sample week" reshuffles.`
                      : l.status === "unbanded"
                        ? l.reason
                        : l.reason}
                  </li>
                ))}
              </ul>
            ) : null}
            <table className="ot-plan" aria-label="Sample week meals">
              <thead>
                <tr>
                  <th scope="col">Day</th>
                  {DAY_ORDER.map((m) => (
                    <th key={m} scope="col">{m}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {days.map((d) => (
                  <tr key={d}>
                    <th scope="row">{formatDay(d)}</th>
                    {DAY_ORDER.map((m) => {
                      const meal = week.meals.find((x) => x.date === d && x.mealType === m);
                      return (
                        <td key={m}>
                          {meal ? (
                            <>
                              <span className={`ot-mealbar ot-mealbar--${m}`}>{meal.recipe.name}</span>{" "}
                              <span className="muted">
                                {meal.recipe.caloriesPerServing} kcal
                                {meal.recipe.isOwnSource ? " · your link" : ""}
                                {meal.recipe.allergens.length ? ` · contains ${meal.recipe.allergens.join(", ")}` : ""}
                              </span>
                            </>
                          ) : (
                            <span className="muted">—</span>
                          )}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
            {!week.floorsReviewed ? (
              <p className="ot-note ot-note--warn">
                Energy floors for this plan have not been reviewed by a registered dietitian yet.
              </p>
            ) : null}
            <p className="muted">
              {week.rationale}
              <br />
              Rules: {week.ruleSetVersion}. Same planner, same reviewed rule values, as a signed-up
              household uses — minus anything about your family, because we never asked.
            </p>
            <p>
              <a className="link" href="/onboarding">Set up your household ›</a>
            </p>
          </section>
        ) : null}
      </div>
    </main>
  );
}
