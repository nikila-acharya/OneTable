"use client";

/**
 * WP-6.3 / WP-6.4 (R5 slice E2) — "Activity & tips" on the Settings page.
 *
 * EX02's "one tap per member per week": met / partly / not this week, straight
 * through /api/household/activity (user-UI write — no agent, no card, exactly
 * like the pantry tick). EX01's opt-in offers ONLY numbers inside the HHS band
 * the server sent; the band copy and the source line come from
 * rules/activity_guidelines.yaml, never typed here. Under-6s get the
 * throughout-the-day guidance and no input can put a number on them (the POST
 * derives the band from the member server-side — this component simply never
 * offers the field).
 *
 * HT01: tips render word-for-word with their source, as the API returned them.
 * HT02: pool tips arrive already filtered (hide-only, src/lib/activity/tips);
 * the hidden count is stated so the filter is visible, never silent.
 */
import { useCallback, useEffect, useState } from "react";

interface MemberRow {
  memberId: string;
  name: string;
  band: "adult" | "child" | "under6";
  weekStart: string;
  goal: { band: string | null; minutesTarget: number | null; strengthDays: number | null } | null;
  checkin: { status: string } | null;
}
interface TipRow {
  text: string;
  sourceLabel: string;
  sourceUrl: string | null;
  origin: string;
}
interface View {
  weekStart: string | null;
  members: MemberRow[];
  tips: TipRow[];
  hiddenPoolCount: number;
  guidance: {
    adult: { minutesMin: number; minutesMax: number; strengthDaysMin: number; source: string };
    child: { minutesPerDay: number; source: string };
    under6: { guidance: string; source: string };
  };
}

type LoadState = "loading" | "ready" | "unauthenticated" | "error";

const STATUS_LABELS: Record<string, string> = {
  met: "Met",
  partly: "Partly",
  not_this_week: "Not this week",
};

export function ActivityGoals() {
  const [state, setState] = useState<LoadState>("loading");
  const [view, setView] = useState<View | null>(null);
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);

  const reload = useCallback(async () => {
    const res = await fetch("/api/household/activity");
    if (res.status === 401) return setState("unauthenticated");
    if (!res.ok) return setState("error");
    setView((await res.json()) as View);
    setState("ready");
  }, []);

  // Same loader shape as AgentAutonomy/PlannerKnows: fetch().then(...) with an
  // alive guard, so no setState is reachable synchronously from the effect.
  useEffect(() => {
    let alive = true;
    fetch("/api/household/activity")
      .then(async (res) => {
        if (!alive) return;
        if (res.status === 401) return setState("unauthenticated");
        if (!res.ok) return setState("error");
        const body = (await res.json()) as View;
        if (!alive) return;
        setView(body);
        setState("ready");
      })
      .catch(() => {
        if (alive) setState("error");
      });
    return () => {
      alive = false;
    };
  }, []);

  const post = useCallback(
    async (body: Record<string, unknown>, quiet?: string) => {
      setBusy(true);
      setNotice("");
      try {
        const res = await fetch("/api/household/activity", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        if (!res.ok) {
          const data = (await res.json().catch(() => ({}))) as { error?: string };
          setNotice(
            data.error === "goal_out_of_band"
              ? "That number is outside the HHS guidance band — pick one inside it."
              : "We could not save that just now. Nothing was changed.",
          );
          return;
        }
        if (quiet) setNotice(quiet);
        await reload();
      } finally {
        setBusy(false);
      }
    },
    [reload],
  );

  if (state === "loading") return <section aria-label="Activity and tips">Loading…</section>;
  if (state === "unauthenticated") return null;
  if (state === "error" || !view) {
    return <section aria-label="Activity and tips">The activity board could not load.</section>;
  }

  const bandCopy = (m: MemberRow): string => {
    if (m.band === "under6") return view.guidance.under6.guidance;
    if (m.band === "child") return `About ${view.guidance.child.minutesPerDay} minutes of activity a day.`;
    const g = view.guidance.adult;
    return `${g.minutesMin}-${g.minutesMax} minutes a week, plus muscle-strengthening on ${g.strengthDaysMin} or more days.`;
  };

  return (
    <section aria-label="Activity and tips">
      <h2>Activity &amp; tips</h2>
      <p className="settings-hint">
        Opt-in weekly goals from the HHS Physical Activity Guidelines{view.weekStart ? ` — week of ${view.weekStart}` : ""}.
        No calorie counting, ever.
      </p>

      <ul className="activity-members" style={{ listStyle: "none", padding: 0 }}>
        {view.members.map((m) => (
          <li key={m.memberId} className="activity-member" style={{ marginBottom: "1rem" }}>
            <strong>{m.name}</strong>
            <div className="settings-hint">{bandCopy(m)}</div>
            {m.band === "adult" &&
              (m.goal ? (
                <div>
                  Goal: {m.goal.minutesTarget ?? view.guidance.adult.minutesMin} min/week,{" "}
                  {m.goal.strengthDays ?? view.guidance.adult.strengthDaysMin} strengthening days.{" "}
                  <button type="button" disabled={busy} onClick={() => void post({ memberId: m.memberId, action: "goal-off" }, `Stopped tracking ${m.name}'s goal for this week.`)}>
                    Stop tracking
                  </button>
                </div>
              ) : (
                <button type="button" disabled={busy} onClick={() => void post({ memberId: m.memberId, action: "goal" }, `${m.name}'s goal is set for this week.`)}>
                  Opt in to the HHS goal
                </button>
              ))}
            {m.band !== "adult" &&
              (m.goal ? (
                <div>
                  Tracking the daily guidance.{" "}
                  <button type="button" disabled={busy} onClick={() => void post({ memberId: m.memberId, action: "goal-off" }, `Stopped tracking ${m.name}'s goal for this week.`)}>
                    Stop tracking
                  </button>
                </div>
              ) : (
                <button type="button" disabled={busy} onClick={() => void post({ memberId: m.memberId, action: "goal" }, `${m.name} is tracked against the daily guidance.`)}>
                  Opt in to tracking
                </button>
              ))}
            {m.goal && (
              <div role="group" aria-label={`Check-in for ${m.name}`} style={{ marginTop: "0.25rem" }}>
                {m.checkin ? (
                  <span>
                    This week: {STATUS_LABELS[m.checkin.status] ?? m.checkin.status}. Change it:{" "}
                  </span>
                ) : (
                  <span>This week: not answered yet. </span>
                )}
                {(["met", "partly", "not_this_week"] as const).map((s) => (
                  <button
                    key={s}
                    type="button"
                    disabled={busy || m.checkin?.status === s}
                    onClick={() => void post({ memberId: m.memberId, action: "checkin", status: s }, `Noted: ${STATUS_LABELS[s]} for ${m.name}.`)}
                  >
                    {STATUS_LABELS[s]}
                  </button>
                ))}
              </div>
            )}
          </li>
        ))}
      </ul>

      {notice ? (
        <p role="status" className="settings-notice">
          {notice}
        </p>
      ) : null}

      <h3>Tips</h3>
      <ul className="activity-tips" style={{ listStyle: "none", padding: 0 }}>
        {view.tips.map((t, i) => (
          <li key={`${i}-${t.sourceLabel}`} style={{ marginBottom: "0.5rem" }}>
            “{t.text}” — Source:{" "}
            {t.sourceUrl ? (
              <a href={t.sourceUrl} rel="noreferrer" target="_blank">
                {t.sourceLabel}
              </a>
            ) : (
              t.sourceLabel
            )}
          </li>
        ))}
      </ul>
      {view.hiddenPoolCount > 0 ? (
        <p className="settings-hint">
          {view.hiddenPoolCount} tip{view.hiddenPoolCount === 1 ? "" : "s"} from your sources stay hidden because they
          contradict clinical guidance.
        </p>
      ) : null}
    </section>
  );
}
