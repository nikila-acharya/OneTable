"use client";

/**
 * WP-3.8 close-out + WP-5.4 completion (RX01 cook mode): a step-by-step view
 * with the parsed per-step timers (recipe_step.timer_seconds) ticking
 * client-side, the screen wake lock while cooking, the "mark as cooked"
 * hand-off back to the plan slot it was cooked for, and "add missing items to
 * groceries" for the lines that ran out mid-recipe.
 */
import Link from "next/link";
import { useEffect, useState } from "react";
import type { RecipeStepView } from "@/lib/recipes/detail";
import { useWakeLock } from "./useWakeLock";

/** Which plan slot the cooking session belongs to (arrived via ?slot= on the
 *  plan tab's Cook link). Without it the recipe is cooked from the box and
 *  there is nothing to hand off — no buttons, no lies. */
export interface CookSlot {
  slotId: string;
  date?: string | null;
  mealType?: string | null;
}

/** 210 → "3:30", 45 → "0:45". */
export function formatClock(total: number): string {
  const m = Math.floor(Math.max(0, total) / 60);
  const s = Math.max(0, total) % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

type Async = "idle" | "busy" | "done" | "error";

export function CookMode({
  steps,
  ingredients = [],
  cook = null,
}: {
  steps: RecipeStepView[];
  /** raw ingredient lines of THIS recipe — what the cook taps as missing */
  ingredients?: string[];
  cook?: CookSlot | null;
}) {
  const [index, setIndex] = useState(0);
  const [secondsLeft, setSecondsLeft] = useState<number | null>(steps[0]?.timerSeconds ?? null);
  const [running, setRunning] = useState(false);
  const step = steps[index] ?? null;

  // Mounted only while cooking → the lock lives exactly as long as cook mode.
  useWakeLock(true);

  const [cookedState, setCookedState] = useState<Async>("idle");
  const [cookedMsg, setCookedMsg] = useState("");
  const [missing, setMissing] = useState<string[]>([]);
  const [groceryState, setGroceryState] = useState<Async>("idle");
  const [groceryMsg, setGroceryMsg] = useState("");

  useEffect(() => {
    if (!running) return;
    // Clamped at 0: the clock holds at "0:00" with an honest "Time" label.
    const t = setInterval(() => setSecondsLeft((s) => (s === null ? null : Math.max(0, s - 1))), 1000);
    return () => clearInterval(t);
  }, [running]);

  const goto = (i: number) => {
    setRunning(false);
    setIndex(i);
    setSecondsLeft(steps[i]?.timerSeconds ?? null);
  };

  const toggleMissing = (line: string) =>
    setMissing((cur) => (cur.includes(line) ? cur.filter((l) => l !== line) : [...cur, line]));

  /** Hand-off to the WP-6.1 check-off: the same POST the ✓ Done button on the
   *  plan tab sends, the same neutral sentence it shows (no guilt, no lecture). */
  const markCooked = async () => {
    if (!cook || cookedState === "busy" || cookedState === "done") return;
    setCookedState("busy");
    try {
      const res = await fetch(`/api/plans/slots/${cook.slotId}/outcome`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ outcome: "cooked" }),
      });
      const data = (await res.json().catch(() => ({}))) as { message?: string };
      if (!res.ok) {
        setCookedState("error");
        setCookedMsg(typeof data.message === "string" ? data.message : "We could not record that just now.");
        return;
      }
      setCookedState("done");
      setCookedMsg(
        cook.date && cook.mealType
          ? `Marked ${cook.mealType} on ${cook.date} as cooked.`
          : "Marked as cooked.",
      );
    } catch {
      setCookedState("error");
      setCookedMsg("We could not record that just now.");
    }
  };

  const addMissing = async () => {
    if (!missing.length || groceryState === "busy") return;
    setGroceryState("busy");
    setGroceryMsg("");
    try {
      const res = await fetch("/api/grocery/missing", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ items: missing }),
      });
      const data = (await res.json().catch(() => ({}))) as { added?: number; restored?: number; already?: number; message?: string };
      if (!res.ok) {
        setGroceryState("error");
        setGroceryMsg(typeof data.message === "string" ? data.message : "We could not reach your grocery list just now.");
        return;
      }
      const parts: string[] = [];
      if (data.added) parts.push(`Added ${data.added} item${data.added === 1 ? "" : "s"} to your grocery list`);
      if (data.restored) parts.push(`put back ${data.restored} you had ticked as "at home"`);
      if (data.already) parts.push(`${data.already} were already on the list`);
      setGroceryMsg(`${parts.join("; ")}.`);
      setGroceryState("done");
      setMissing([]);
    } catch {
      setGroceryState("error");
      setGroceryMsg("We could not reach your grocery list just now.");
    }
  };

  if (!step) return <p className="muted">This recipe has no steps yet.</p>;

  return (
    <section className="ot-cook" aria-label="Cook mode">
      <p className="ot-cook-pos muted">Step {index + 1} of {steps.length}</p>
      {step.sectionTitle && <h3>{step.sectionTitle}</h3>}
      <p className="ot-cook-text">{step.text}</p>
      {typeof step.timerSeconds === "number" && step.timerSeconds > 0 && (
        <div className="ot-cook-timer">
          <span role="timer" aria-label="Step timer">{formatClock(secondsLeft ?? step.timerSeconds)}</span>
          {secondsLeft === 0 && <span aria-live="assertive">Time</span>}
          <button type="button" disabled={secondsLeft === 0} onClick={() => setRunning((r) => !r)}>
            {running ? "Pause" : secondsLeft === step.timerSeconds ? "Start timer" : "Resume"}
          </button>
          <button type="button" onClick={() => { setRunning(false); setSecondsLeft(step.timerSeconds); }}>Reset</button>
        </div>
      )}
      <div className="ot-cook-nav">
        <button type="button" onClick={() => goto(Math.max(0, index - 1))} disabled={index === 0}>Back</button>
        {index < steps.length - 1 ? (
          <button type="button" className="ot-primary" onClick={() => goto(index + 1)}>Next step</button>
        ) : (
          <strong>All steps done.</strong>
        )}
      </div>

      {cook && (
        <div className="ot-cook-handoff">
          {cookedState === "done" ? (
            <p role="status" data-testid="cooked-confirm">
              {cookedMsg} <Link href="/plan">Back to the plan ›</Link>
            </p>
          ) : (
            <>
              <button type="button" className="ot-primary" disabled={cookedState === "busy"} onClick={() => void markCooked()}>
                {cookedState === "busy" ? "Recording…" : "Mark as cooked"}
              </button>
              {cookedState === "error" && <span role="alert">{cookedMsg}</span>}
            </>
          )}
        </div>
      )}

      {ingredients.length > 0 && (
        <div className="ot-cook-missing">
          <h3>Missing something?</h3>
          <ul className="ot-cook-missing-list">
            {ingredients.map((line) => (
              <li key={line}>
                <label>
                  <input type="checkbox" checked={missing.includes(line)} onChange={() => toggleMissing(line)} /> {line}
                </label>
              </li>
            ))}
          </ul>
          <button type="button" disabled={!missing.length || groceryState === "busy"} onClick={() => void addMissing()}>
            {groceryState === "busy" ? "Adding…" : `Add ${missing.length} missing to groceries`}
          </button>
          {groceryMsg && (
            <p role="status" data-testid="grocery-confirm">
              {groceryMsg} <Link href="/groceries">Open groceries ›</Link>
            </p>
          )}
        </div>
      )}
    </section>
  );
}
