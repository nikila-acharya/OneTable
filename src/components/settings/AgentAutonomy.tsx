"use client";

/**
 * AG06 (R3 slice C2) — "Agent autonomy & schedule" on the Settings page.
 *
 * PRD 8, AG06: ONE page with (1) per-tool "act and tell me" vs "ask me
 * first", (2) the scheduled run's day and time, (3) quiet hours + the nudge
 * cap, (4) an "agent paused" switch. Everything reads and writes through
 * /api/agents/settings — the validation authority — so the page cannot
 * express an illegal setting: the only controls offered are the manifest-A
 * tools (PRD 7.2 movement is DOWN only; R/P/X tools are not listed because
 * their behaviour is not a user choice).
 *
 * Quiet hours + cap persist today and are ENFORCED when the nudge engine
 * ships with WP-6.2 (R5); the copy says so rather than implying more.
 */
import { useCallback, useEffect, useState } from "react";

interface SettingsView {
  agentPaused: boolean;
  weeklyRunWeekday: number;
  weeklyRunHour: number;
  quietStartMinute: number;
  quietEndMinute: number;
  nudgeCapPerDay: number;
  tools: { name: string; level: "A" | "P" }[];
}

/** The user's words for each A tool, per PRD 7.2's tool names. A tool the
 *  manifest grows past this list still renders (label = its name) — the
 *  server list is the authority, this map is copy only. */
const TOOL_LABELS: Record<string, string> = {
  import_recipe_url: "Import a recipe from a link",
  draft_plan: "Draft the week's plan",
  propose_swap: "Swap a meal",
  reflow_week: "Reflow the week",
  draft_grocery_list: "Draft the grocery list",
  record_meal_outcome: "Record a meal outcome",
  record_checkin: "Record a check-in",
  write_memory: "Write to household memory",
  update_scoring_weights: "Tune the planner weights",
  schedule_nudge: "Schedule a reminder nudge",
};

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

const toMinutes = (hhmm: string): number => {
  const [h, m] = hhmm.split(":").map((n) => parseInt(n, 10));
  return (Number.isFinite(h) ? h : 0) * 60 + (Number.isFinite(m) ? m : 0);
};
const toClock = (min: number): string =>
  `${String(Math.floor(min / 60) % 24).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;

type LoadState = "loading" | "ready" | "unauthenticated" | "error";

export function AgentAutonomy() {
  const [state, setState] = useState<LoadState>("loading");
  const [paused, setPaused] = useState(false);
  const [askFirst, setAskFirst] = useState<Set<string>>(new Set());
  const [toolNames, setToolNames] = useState<string[]>([]);
  const [day, setDay] = useState(0);
  const [hour, setHour] = useState(9);
  const [quietStart, setQuietStart] = useState("21:00");
  const [quietEnd, setQuietEnd] = useState("07:00");
  const [cap, setCap] = useState(2);
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    fetch("/api/agents/settings")
      .then(async (res) => {
        if (res.status === 401) {
          if (alive) setState("unauthenticated");
          return null;
        }
        if (!res.ok) throw new Error("load_failed");
        return (await res.json()) as SettingsView;
      })
      .then((data) => {
        if (!alive || !data) return;
        setPaused(data.agentPaused);
        setToolNames(data.tools.map((t) => t.name));
        setAskFirst(new Set(data.tools.filter((t) => t.level === "P").map((t) => t.name)));
        setDay(data.weeklyRunWeekday);
        setHour(data.weeklyRunHour);
        setQuietStart(toClock(data.quietStartMinute));
        setQuietEnd(toClock(data.quietEndMinute));
        setCap(data.nudgeCapPerDay);
        setState("ready");
      })
      .catch(() => {
        if (alive) setState("error");
      });
    return () => {
      alive = false;
    };
  }, []);

  const toggleTool = useCallback((name: string) => {
    setNotice("");
    setAskFirst((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  }, []);

  const save = useCallback(async () => {
    setBusy(true);
    setNotice("");
    try {
      const res = await fetch("/api/agents/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          agentPaused: paused,
          askFirstTools: [...askFirst].sort(),
          weeklyRunWeekday: day,
          weeklyRunHour: hour,
          quietStartMinute: toMinutes(quietStart),
          quietEndMinute: toMinutes(quietEnd),
          nudgeCapPerDay: cap,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (res.ok) {
        setNotice("Saved. The next agent run already uses these settings.");
      } else if (data.error === "invalid_askFirstTools") {
        setNotice("That combination was refused: only act-then-notify tools can move to ask-me-first. Nothing changed.");
      } else {
        setNotice("We could not save just now. Nothing has been changed.");
      }
    } catch {
      setNotice("Network trouble — nothing has been changed.");
    } finally {
      setBusy(false);
    }
  }, [paused, askFirst, day, hour, quietStart, quietEnd, cap]);

  if (state === "loading") {
    return (
      <section aria-labelledby="ot-ag-autonomy">
        <h2 id="ot-ag-autonomy">Agent autonomy &amp; schedule</h2>
        <p role="status">Loading agent settings…</p>
      </section>
    );
  }
  if (state === "unauthenticated" || state === "error") {
    return (
      <section aria-labelledby="ot-ag-autonomy">
        <h2 id="ot-ag-autonomy">Agent autonomy &amp; schedule</h2>
        <p role="alert">
          {state === "unauthenticated"
            ? "Please sign in to manage agent settings."
            : "We could not load the agent settings just now. Please try again."}
        </p>
      </section>
    );
  }

  return (
    <section aria-labelledby="ot-ag-autonomy">
      <h2 id="ot-ag-autonomy">Agent autonomy &amp; schedule</h2>

      <p>
        <label>
          <input type="checkbox" checked={paused} onChange={(e) => setPaused(e.target.checked)} />
          {" "}Pause the agents
        </label>
      </p>
      <p className="ot-settings-note">
        Paused means no agent runs at all — chat replies and the weekly draft stop. The rest of the app keeps
        working by hand.
      </p>

      <h3>Weekly planning run</h3>
      <p>
        <label htmlFor="ot-ag-day">Day&nbsp;</label>
        <select id="ot-ag-day" value={day} onChange={(e) => setDay(Number(e.target.value))}>
          {DAYS.map((d, i) => (
            <option key={d} value={i}>
              {d}
            </option>
          ))}
        </select>{" "}
        <label htmlFor="ot-ag-hour">at&nbsp;</label>
        <select id="ot-ag-hour" value={hour} onChange={(e) => setHour(Number(e.target.value))}>
          {Array.from({ length: 24 }, (_, h) => (
            <option key={h} value={h}>
              {String(h).padStart(2, "0")}:00
            </option>
          ))}
        </select>
      </p>

      <h3>Quiet hours &amp; nudge cap</h3>
      <p>
        <label htmlFor="ot-ag-qs">From&nbsp;</label>
        <input id="ot-ag-qs" type="time" value={quietStart} onChange={(e) => setQuietStart(e.target.value || "21:00")} />
        {" "}
        <label htmlFor="ot-ag-qe">until&nbsp;</label>
        <input id="ot-ag-qe" type="time" value={quietEnd} onChange={(e) => setQuietEnd(e.target.value || "07:00")} />
        {" "}
        <label htmlFor="ot-ag-cap">Max nudges/day&nbsp;</label>
        <input
          id="ot-ag-cap"
          type="number"
          min={0}
          max={24}
          value={cap}
          onChange={(e) => setCap(Math.max(0, Math.min(24, Number(e.target.value) || 0)))}
          style={{ width: "4rem" }}
        />
      </p>
      <p className="ot-settings-note">Saved now; enforced from the first automatic nudge (planned with reminders).</p>

      <h3>Ask before acting</h3>
      <p className="ot-settings-note">
        These are the actions the agent may take and tell you about. Switch one on to require your approval first.
        Safety checks and approvals can never be switched off.
      </p>
      <ul className="ot-ag-tools" style={{ listStyle: "none", padding: 0 }}>
        {toolNames.map((name) => (
          <li key={name}>
            <label>
              <input type="checkbox" checked={askFirst.has(name)} onChange={() => toggleTool(name)} />{" "}
              {TOOL_LABELS[name] ?? name}
            </label>
          </li>
        ))}
      </ul>

      <button type="button" disabled={busy} onClick={() => void save()}>
        {busy ? "Saving…" : "Save agent settings"}
      </button>
      <p aria-live="polite" role="status" className="ot-settings-msg">
        {notice}
      </p>
    </section>
  );
}
