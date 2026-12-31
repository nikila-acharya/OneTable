"use client";

/** The Plan tab: this household's editable week (MP02). */
import { useCallback, useEffect, useState } from "react";
import { PlanWeek, type PlanView } from "@/components/plan/PlanWeek";
import { ScreenTimeBeacon } from "@/components/ScreenTimeBeacon";
import "./plan.css";

export default function PlanPage() {
  const [plan, setPlan] = useState<PlanView | null>(null);
  const [state, setState] = useState<"loading" | "ready" | "unauthenticated" | "empty" | "error">("loading");
  const [notice, setNotice] = useState("");
  const [drafting, setDrafting] = useState(false);

  const load = useCallback(() => {
    fetch("/api/plans/current")
      .then(async (res) => {
        if (res.status === 401) return setState("unauthenticated");
        if (!res.ok) return setState("error");
        const data = (await res.json()) as { plan: PlanView | null };
        setPlan(data.plan);
        setState(data.plan ? "ready" : "empty");
      })
      .catch(() => setState("error"));
  }, []);
  useEffect(load, [load]);

  if (state === "loading") return <main className="ot-plan-page"><p role="status">Loading your plan…</p></main>;
  if (state === "unauthenticated")
    return <main className="ot-plan-page"><p role="alert">Please sign in to see your plan.</p><a className="link" href="/onboarding">Go to sign in ›</a></main>;
  if (state === "error") return <main className="ot-plan-page"><p role="alert">We could not load your plan just now. Please try again.</p></main>;
  if (state === "empty" || !plan)
    return (
      <main className="ot-plan-page">
        <ScreenTimeBeacon screen="plan" />
        <h1>Meal plan</h1>
        <p className="muted">Nothing drafted for this week yet.</p>
        <button
          type="button"
          className="ot-primary"
          disabled={drafting}
          onClick={async () => {
            setDrafting(true);
            setNotice("");
            const res = await fetch("/api/plans/first", { method: "POST" }).catch(() => null);
            setDrafting(false);
            if (res && (res.status === 200 || res.status === 201)) load();
            else setNotice(res ? "We could not draft a week yet — see the reasons on the recipes tab." : "Network trouble drafting the week.");
          }}
        >
          {drafting ? "Drafting…" : "Draft this week"}
        </button>
        <p aria-live="polite" role="status" className="ot-plan-msg">{notice}</p>
      </main>
    );
  return <main className="ot-plan-page"><ScreenTimeBeacon screen="plan" /><PlanWeek plan={plan} onChanged={load} /></main>;
}
