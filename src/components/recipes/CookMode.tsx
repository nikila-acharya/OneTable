"use client";

/**
 * WP-3.8 close-out (RX01 cook-mode-lite): a step-by-step view with the parsed
 * per-step timers (recipe_step.timer_seconds) ticking client-side. Deliberately
 * lite — wake lock, "mark as cooked" hand-off and "add missing items to
 * groceries" are WP-5.4 (M5), out of this sprint's scope.
 */
import { useEffect, useState } from "react";
import type { RecipeStepView } from "@/lib/recipes/detail";

/** 210 → "3:30", 45 → "0:45". */
export function formatClock(total: number): string {
  const m = Math.floor(Math.max(0, total) / 60);
  const s = Math.max(0, total) % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

export function CookMode({ steps }: { steps: RecipeStepView[] }) {
  const [index, setIndex] = useState(0);
  const [secondsLeft, setSecondsLeft] = useState<number | null>(steps[0]?.timerSeconds ?? null);
  const [running, setRunning] = useState(false);
  const step = steps[index] ?? null;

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
    </section>
  );
}
