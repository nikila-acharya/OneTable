"use client";

/**
 * WP-7.4 (M7) — "Analytics and agent cost" on the Settings page.
 *
 * The opt-in switch talks to /api/household/analytics (user-UI write — no
 * agent, no card, pantry-tick class). OFF is shown as the truth: nothing is
 * recorded and the stored rows are gone (the DELETE lives in the route; this
 * component just reports the returned count instead of promising it).
 *
 * The cost table renders the household's OWN agent_run roll-up (always shown
 * — it is product usage, not the analytics ledger). Dollar figures arrive
 * already labeled as estimates from the API; copy here never calls them costs.
 */
import { useCallback, useEffect, useState } from "react";

interface MetricRow {
  key: string;
  label: string;
  value: string;
  target: string;
}
interface Summary {
  optIn: boolean;
  rows: number;
  windowWeeks: number;
  householdMetrics: MetricRow[];
  productMetrics: MetricRow[];
  agents: Array<{ agent: string; runs: number; tokens: number }>;
  cost: { totalTokens: number; usdEstimate: number | null; basis: string };
  budget: { tier: string; cap: number | null; used: number; exceeded: boolean };
}

type LoadState = "loading" | "ready" | "unauthenticated" | "error";

function fmt(n: number): string {
  return n.toLocaleString("en-US");
}

export function Analytics() {
  const [state, setState] = useState<LoadState>("loading");
  const [summary, setSummary] = useState<Summary | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");

  // Defensive read: a partially-shaped body (an older server, a test stub)
  // must degrade to empty sections, never crash the Settings page — the
  // erase zone lives below this block and must stay reachable.
  const normalize = (raw: Partial<Summary> | null): Summary | null =>
    raw === null
      ? null
      : {
          optIn: Boolean(raw.optIn),
          rows: typeof raw.rows === "number" ? raw.rows : 0,
          windowWeeks: typeof raw.windowWeeks === "number" ? raw.windowWeeks : 8,
          householdMetrics: Array.isArray(raw.householdMetrics) ? raw.householdMetrics : [],
          productMetrics: Array.isArray(raw.productMetrics) ? raw.productMetrics : [],
          agents: Array.isArray(raw.agents) ? raw.agents : [],
          cost: raw.cost ?? { totalTokens: 0, usdEstimate: null, basis: "no data" },
          budget: raw.budget ?? { tier: "free", cap: null, used: 0, exceeded: false },
        };

  const reload = useCallback(async () => {
    const res = await fetch("/api/analytics/summary");
    if (res.status === 401) return setState("unauthenticated");
    if (!res.ok) return setState("error");
    setSummary(normalize((await res.json()) as Partial<Summary>));
    setState("ready");
  }, []);

  useEffect(() => {
    let alive = true;
    fetch("/api/analytics/summary")
      .then(async (res) => {
        if (!alive) return;
        if (res.status === 401) return setState("unauthenticated");
        if (!res.ok) return setState("error");
        const body = normalize((await res.json()) as Partial<Summary>);
        if (!alive) return;
        setSummary(body);
        setState("ready");
      })
      .catch(() => alive && setState("error"));
    return () => {
      alive = false;
    };
  }, []);

  async function toggle() {
    if (!summary || busy) return;
    setBusy(true);
    setNotice("");
    try {
      const next = !summary.optIn;
      const res = await fetch("/api/household/analytics", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ optIn: next }),
      });
      if (!res.ok) {
        setNotice("Could not change the setting. Nothing else changed.");
        return;
      }
      const body = (await res.json()) as { optIn: boolean; deleted?: number; rows?: number };
      if (!body.optIn && body.deleted !== undefined) {
        setNotice(body.deleted > 0 ? `Turned off. ${body.deleted} stored event${body.deleted === 1 ? "" : "s"} deleted.` : "Turned off. Nothing was stored, so there was nothing to delete.");
      } else if (body.optIn) {
        setNotice("Turned on. Recording starts now — nothing before this moment is added.");
      }
      await reload();
    } finally {
      setBusy(false);
    }
  }

  if (state === "loading") return <section aria-labelledby="ot-analytics"><h2 id="ot-analytics">Analytics and agent cost</h2><p>Loading…</p></section>;
  if (state === "unauthenticated") return null;

  return (
    <section aria-labelledby="ot-analytics" className="ot-card">
      <h2 id="ot-analytics">Analytics and agent cost</h2>
      <p>
        <button
          type="button"
          role="switch"
          aria-checked={summary?.optIn ?? false}
          disabled={state !== "ready" || busy}
          onClick={toggle}
          className="ot-btn"
        >
          {summary?.optIn ? "Analytics: on" : "Analytics: off"}
        </button>
      </p>
      <p>
        Self-hosted event counts only — no health fields, no recipe names, no third-party
        trackers. Turning it off deletes everything stored.
      </p>
      {notice && <p aria-live="polite">{notice}</p>}

      {summary && (
        <>
          <h3>Agent cost, last {summary.windowWeeks} weeks</h3>
          {summary.agents.length === 0 ? (
            <p>No agent runs in the window.</p>
          ) : (
            <>
              <ul>
                {summary.agents.map((a) => (
                  <li key={a.agent}>
                    {a.agent}: {fmt(a.tokens)} tokens in {a.runs} run{a.runs === 1 ? "" : "s"}
                  </li>
                ))}
              </ul>
              <p>
                Total {fmt(summary.cost.totalTokens)} tokens
                {summary.cost.usdEstimate !== null ? ` ≈ $${summary.cost.usdEstimate.toFixed(2)}` : ""}
                {" "}(estimate — {summary.cost.basis}).
                {summary.budget.cap !== null
                  ? ` Monthly cap ${fmt(summary.budget.cap)}${summary.budget.exceeded ? " — reached." : "."}`
                  : " No monthly cap configured."}
              </p>
            </>
          )}

          <h3>{summary.optIn ? `Metrics, last ${summary.windowWeeks} weeks` : "Metrics"}</h3>
          {summary.optIn ? (
            <>
              <p>{summary.rows} event{summary.rows === 1 ? "" : "s"} stored for this household.</p>
              <ul>
                {summary.householdMetrics.map((m) => (
                  <li key={m.key}>
                    <strong>{m.label}:</strong> {m.value} <em>({m.target})</em>
                  </li>
                ))}
              </ul>
              <h4>Across opted-in households</h4>
              <ul>
                {summary.productMetrics.map((m) => (
                  <li key={m.key}>
                    <strong>{m.label}:</strong> {m.value} <em>({m.target})</em>
                  </li>
                ))}
              </ul>
            </>
          ) : (
            <p>Nothing is recorded while this is off, so there are no metrics to show.</p>
          )}
        </>
      )}
    </section>
  );
}
