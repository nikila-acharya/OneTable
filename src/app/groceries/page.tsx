"use client";

/** The Groceries tab (WP-5.2): the merged aisle list for the accepted week. */
import { useCallback, useEffect, useState } from "react";
import { GroceryList, type GroceryView } from "@/components/grocery/GroceryList";
import { ScreenTimeBeacon } from "@/components/ScreenTimeBeacon";
import "./groceries.css";

type State = "loading" | "ready" | "no-list" | "unauthenticated" | "error";

export default function GroceriesPage() {
  const [view, setView] = useState<GroceryView | null>(null);
  const [state, setState] = useState<State>("loading");
  const [planStatus, setPlanStatus] = useState<string | null>(null);
  const [drafting, setDrafting] = useState(false);
  const [notice, setNotice] = useState("");
  const [instacartEnabled, setInstacartEnabled] = useState(false);

  const load = useCallback(() => {
    fetch("/api/grocery/current")
      .then(async (res) => {
        if (res.status === 401) return setState("unauthenticated");
        if (!res.ok) return setState("error");
        const data = (await res.json()) as { view: GroceryView | null; instacartEnabled?: boolean };
        setView(data.view);
        setInstacartEnabled(data.instacartEnabled === true);
        setState(data.view ? "ready" : "no-list");
        if (!data.view) {
          const pr = await fetch("/api/plans/current").catch(() => null);
          if (pr && pr.ok) {
            const pd = (await pr.json()) as { plan: { status: string } | null };
            setPlanStatus(pd.plan?.status ?? null);
          }
        }
      })
      .catch(() => setState("error"));
  }, []);
  useEffect(load, [load]);

  if (state === "loading") return <main className="ot-groceries-page"><p role="status">Loading your list…</p></main>;
  if (state === "unauthenticated")
    return <main className="ot-groceries-page"><p role="alert">Please sign in to see your groceries.</p><a className="link" href="/onboarding">Go to sign in ›</a></main>;
  if (state === "error")
    return <main className="ot-groceries-page"><p role="alert">We could not load your grocery list just now. Please try again.</p></main>;
  if (state === "ready" && view) return <main className="ot-groceries-page"><ScreenTimeBeacon screen="list" /><GroceryList view={view} onChanged={load} instacartEnabled={instacartEnabled} /></main>;

  return (
    <main className="ot-groceries-page">
      <h1>Groceries</h1>
      {planStatus === null && (
        <>
          <p className="muted">Nothing planned for this week yet.</p>
          <a className="link" href="/plan">Plan the week ›</a>
        </>
      )}
      {planStatus === "draft" && (
        <>
          <p className="muted">
            This week is not approved yet. The grocery list merges the week you approve, so the list matches what you
            actually agreed to eat.
          </p>
          <a className="link" href="/plan">Review and approve on the Plan tab ›</a>
        </>
      )}
      {(planStatus === "accepted" || planStatus === "approved") && (
        <>
          <p className="muted">No grocery list drafted for the approved week yet.</p>
          <button
            type="button"
            className="ot-primary"
            disabled={drafting}
            onClick={async () => {
              setDrafting(true);
              setNotice("");
              const res = await fetch("/api/grocery/draft", { method: "POST" }).catch(() => null);
              setDrafting(false);
              if (res && res.status === 201) load();
              else setNotice(res ? "We could not draft the list just now — please try again." : "Network trouble drafting the list.");
            }}
          >
            {drafting ? "Merging the week…" : "Draft grocery list"}
          </button>
          <p aria-live="polite" role="status" className="ot-grocery-note">{notice}</p>
        </>
      )}
    </main>
  );
}
