"use client";

/**
 * The Plan tab (MP02): this week's shared plan, editable in place.
 * Swap opens a sheet of at most 3 pool-safe alternates; locks survive
 * regenerate; every write is undoable and we track the last action id from
 * our own responses (the honest scope of "Undo" today — see ADR note in
 * docs/SPRINT-48H.md S2).
 */
import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { FLOOR_BANNER_COPY } from "@/lib/nutrition/floor-copy";

export interface PlanSlotView {
  slotId: string;
  date: string;
  mealType: string;
  locked: boolean;
  recipeId: string | null;
  title: string;
  kcal: number | null;
  memberIds: string[];
  outcome: string | null;
}
export interface PlanView {
  planId: string;
  weekStart: string;
  status: string;
  slots: PlanSlotView[];
  /** R2: energy totals vs the DRI target + SG03 floor (null on pre-R2 weeks). */
  totals?: {
    avgDailyKcal: number;
    days: Array<{ date: string; kcal: number }>;
    targetKcal: number | null;
    floorKcal: number | null;
    floorsReviewed: boolean;
  } | null;
}
interface Alternate { recipeId: string; title: string; kcal: number; isOwnSource: boolean }

const MEAL_ORDER: Record<string, number> = { breakfast: 0, lunch: 1, dinner: 2, snack: 3 };
const DAY_FMT = new Intl.DateTimeFormat(undefined, { weekday: "short", month: "short", day: "numeric" });

/** Neutral labels (MP02: "No guilt or lecture copy"). */
const OUTCOME_LABEL: Record<string, string> = { cooked: "done", skipped: "skipped", eaten_out: "eaten out", moved: "moved" };

async function postJson(url: string, body?: unknown): Promise<Record<string, unknown>> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: body === undefined ? "{}" : JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new Error(typeof data.message === "string" ? data.message : `request failed (${res.status})`);
  return data;
}

export function PlanWeek({ plan, onChanged }: { plan: PlanView; onChanged?: () => void }) {
  const [swapFor, setSwapFor] = useState<PlanSlotView | null>(null);
  const [alternates, setAlternates] = useState<Alternate[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [lastActionId, setLastActionId] = useState("");
  const sheetRef = useRef<HTMLDivElement | null>(null);

  const byDate = new Map<string, PlanSlotView[]>();
  for (const s of plan.slots) byDate.set(s.date, [...(byDate.get(s.date) ?? []), s]);
  const days = [...byDate.entries()].sort(([a], [b]) => a.localeCompare(b));

  const run = useCallback(async (label: string, fn: () => Promise<Record<string, unknown>>) => {
    setBusy(true);
    setMessage(null);
    try {
      const res = await fn();
      if (typeof res.actionId === "string" && res.actionId) setLastActionId(res.actionId);
      setMessage(label);
      onChanged?.();
      return true;
    } catch (e) {
      setMessage(String((e as Error).message));
      return false;
    } finally {
      setBusy(false);
    }
  }, [onChanged]);

  const openSwap = async (slot: PlanSlotView) => {
    setSwapFor(slot);
    setAlternates(null);
    try {
      const res = await fetch(`/api/plans/slots/${slot.slotId}/alternates`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      const data = (await res.json()) as { alternates?: Alternate[]; message?: string };
      setAlternates(data.alternates ?? []);
      if (!res.ok) setMessage(data.message ?? "No safe alternate left for this slot.");
    } catch {
      setAlternates([]);
      setMessage("We could not load alternates just now.");
    }
  };

  /** WP-6.1 one-tap check-off of a single meal (MP02). */
  const mark = async (slot: PlanSlotView, outcome: string) => {
    setBusy(true);
    setMessage(null);
    try {
      const res = await postJson(`/api/plans/slots/${slot.slotId}/outcome`, { outcome });
      if (typeof res.actionId === "string" && res.actionId) setLastActionId(res.actionId);
      setMessage(
        typeof res.reflowApprovalId === "string" && res.reflowApprovalId
          ? `Marked ${slot.mealType} skipped. New meals for the rest of that day are waiting in the approval inbox.`
          : `Marked ${slot.mealType} ${OUTCOME_LABEL[outcome] ?? outcome}.`,
      );
      onChanged?.();
    } catch (e) {
      setMessage(String((e as Error).message));
    } finally {
      setBusy(false);
    }
  };

  /** WP-6.1 bulk day check-off for breakfast/lunch/snack (dinner keeps its tap). */
  const checkoffDay = async (date: string) => {
    setBusy(true);
    setMessage(null);
    try {
      const res = await postJson(`/api/plans/${plan.planId}/checkoff`, { date });
      if (typeof res.actionId === "string" && res.actionId) setLastActionId(res.actionId);
      setMessage(Number(res.changed) > 0 ? "Day checked off." : "Already checked off.");
      onChanged?.();
    } catch (e) {
      setMessage(String((e as Error).message));
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (!swapFor) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setSwapFor(null); };
    window.addEventListener("keydown", onKey);
    sheetRef.current?.focus();
    return () => window.removeEventListener("keydown", onKey);
  }, [swapFor]);

  return (
    <section className="ot-plan" aria-label="This week's plan">
      <header className="ot-plan-head">
        <div>
          <h1>Meal plan</h1>
          <p className="muted">Week of {DAY_FMT.format(new Date(plan.weekStart))}</p>
        </div>
        <div className="ot-plan-actions">
          <span className={`ot-status ot-status--${plan.status === "accepted" ? "ok" : "info"}`}>
            {plan.status === "accepted" ? "Approved" : "Draft"}
          </span>
          <button type="button" disabled={busy} onClick={() => void run("A fresh week was drawn (locked meals kept).", () => postJson(`/api/plans/${plan.planId}/regenerate`, { scope: { kind: "week" }, nonce: Date.now() % 1000 }))}>
            New week
          </button>
          {plan.status !== "accepted" && (
            <button type="button" className="ot-primary" disabled={busy} onClick={() => void run("Week approved.", () => postJson(`/api/plans/${plan.planId}/approve`))}>
              Approve week
            </button>
          )}
          <button type="button" disabled={busy || !lastActionId} onClick={() => void run("Undone.", () => postJson(`/api/plans/actions/${lastActionId}/undo`))}>
            Undo last
          </button>
        </div>
      </header>

      <p aria-live="polite" role="status" className="ot-plan-msg">{message}</p>

      {plan.totals && (
        <section className="ot-plan-totals" aria-label="Energy totals">
          <p className="ot-plan-totals-head">
            <strong>About {plan.totals.avgDailyKcal.toLocaleString()} kcal/day</strong>
            {plan.totals.targetKcal !== null && <> · DRI target ~{plan.totals.targetKcal.toLocaleString()} kcal</>}
            {plan.totals.floorKcal !== null && <> · adult floor {plan.totals.floorKcal.toLocaleString()} kcal</>}
          </p>
          <ul className="ot-plan-totals-days">
            {plan.totals.days.map((d) => (
              <li key={d.date}>
                <span>{DAY_FMT.format(new Date(d.date))}</span> <span>{d.kcal.toLocaleString()} kcal</span>
              </li>
            ))}
          </ul>
          {!plan.totals.floorsReviewed && (
            <p className="ot-plan-banner" role="note">{FLOOR_BANNER_COPY}</p>
          )}
        </section>
      )}

      {days.map(([date, slots]) => (
        <div key={date} className="ot-plan-day">
          <div className="ot-plan-day-head">
            <h2>{DAY_FMT.format(new Date(date))}</h2>
            <div className="ot-plan-day-btns">
              <button type="button" className="ot-linkbtn" disabled={busy} onClick={() => void checkoffDay(date)}>
                Check off day
              </button>
              <button type="button" className="ot-linkbtn" disabled={busy} onClick={() => void run("Day regenerated.", () => postJson(`/api/plans/${plan.planId}/regenerate`, { scope: { kind: "day", date }, nonce: Date.now() % 1000 }))}>
                Reroll day
              </button>
            </div>
          </div>
          <ul className="ot-plan-slots">
            {[...slots].sort((a, b) => (MEAL_ORDER[a.mealType] ?? 9) - (MEAL_ORDER[b.mealType] ?? 9)).map((s) => (
              <li key={s.slotId} className={`ot-plan-slot ot-plan-slot--${s.mealType}`}>
                <span className={`ot-mealbar ot-mealbar--${s.mealType}`} aria-hidden="true" />
                <div className="ot-plan-slot-main">
                  <strong>{s.title || "Empty slot"}</strong>
                  <span className="muted">
                    {s.mealType}
                    {typeof s.kcal === "number" && s.kcal > 0 ? ` · ${Math.round(s.kcal)} kcal` : ""}
                    {s.memberIds.length ? ` · for ${s.memberIds.length}` : ""}
                  </span>
                  {s.outcome && (
                    <span className="ot-status ot-status--ok" data-testid={`outcome-${s.slotId}`}>✓ {OUTCOME_LABEL[s.outcome] ?? s.outcome}</span>
                  )}
                </div>
                <div className="ot-plan-slot-btns">
                  {s.locked && <span className="ot-status ot-status--neutral">locked</span>}
                  {s.recipeId && (
                    /* WP-5.4: straight into cook mode for THIS slot — the
                       recipe page reads ?slot and offers "mark as cooked". */
                    <Link
                      className="ot-linkbtn"
                      aria-label={`Cook ${s.mealType} on ${date}`}
                      href={`/recipes/${s.recipeId}?slot=${s.slotId}&date=${s.date}&meal=${s.mealType}`}
                    >
                      Cook
                    </Link>
                  )}
                  <button type="button" aria-label={`${s.locked ? "Unlock" : "Lock"} ${s.mealType} on ${date}`} disabled={busy}
                    onClick={() => void run(s.locked ? "Meal unlocked." : "Meal locked — it now survives rerolls.", () => postJson(`/api/plans/slots/${s.slotId}/lock`, { locked: !s.locked }))}>
                    {s.locked ? "Unlock" : "Lock"}
                  </button>
                  <button type="button" disabled={busy} onClick={() => void openSwap(s)}>Swap</button>
                  <button type="button" className="ot-checkbtn" aria-label={`Mark ${s.mealType} on ${date} done`} disabled={busy}
                    onClick={() => void mark(s, "cooked")}>
                    ✓ Done
                  </button>
                  <button type="button" className="ot-linkbtn" aria-label={`Mark ${s.mealType} on ${date} skipped`} disabled={busy}
                    onClick={() => void mark(s, "skipped")}>
                    Skipped
                  </button>
                  {/* axe (WCAG 2.5.3, S7 e2e) flagged the old "…eaten out" name: the visible
                      text "Ate out" was not contained in it. DB vocabulary stays eaten_out. */}
                  <button type="button" className="ot-linkbtn" aria-label={`Mark ${s.mealType} on ${date} ate out`} disabled={busy}
                    onClick={() => void mark(s, "eaten_out")}>
                    Ate out
                  </button>
                </div>
              </li>
            ))}
          </ul>
        </div>
      ))}

      {swapFor && (
        <div className="ot-plan-sheet-backdrop" onClick={() => setSwapFor(null)}>
          <div ref={sheetRef} className="ot-plan-sheet ot-card" role="dialog" aria-modal="true" aria-label={`Alternates for ${swapFor.mealType}`} tabIndex={-1} onClick={(e) => e.stopPropagation()}>
            <h2>Swap {swapFor.mealType}</h2>
            <p className="muted">Currently: {swapFor.title || "nothing"}. Only recipes that are safe for every planned member show here.</p>
            {alternates === null && <p>Loading alternates…</p>}
            {alternates?.length === 0 && message === null && <p>No other safe dish for this slot right now.</p>}
            <ul>
              {alternates?.map((a) => (
                <li key={a.recipeId}>
                  <strong>{a.title}</strong>
                  <span className="muted"> · {Math.round(a.kcal)} kcal{a.isOwnSource ? " · your source" : ""}</span>
                  <button type="button" disabled={busy} onClick={async () => {
                    if (await run("Meal swapped.", () => postJson(`/api/plans/slots/${swapFor.slotId}/swap`, { recipeId: a.recipeId }))) setSwapFor(null);
                  }}>Choose</button>
                </li>
              ))}
            </ul>
            <button type="button" onClick={() => setSwapFor(null)}>Close</button>
          </div>
        </div>
      )}
    </section>
  );
}
