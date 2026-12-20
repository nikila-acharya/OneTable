"use client";

/**
 * AG04 (R3) — "What your planner knows" (PRD 7.5 L524, Household tab L960).
 *
 * The page the User checks the Weekly Reviewer's memory against: every entry
 * with the SOURCE it came from, and edit/delete on each one. Editing goes
 * through the same guarded writer on the server, so a User cannot type a health
 * fact into memory either — the API answers 422 with the reason and the entry
 * stays as it was.
 *
 * R5 slice E3 (WP-6.6) adds the numeric half of "see, edit or reset": the
 * learned scoring weights the review paired with those entries, listed under
 * the same roof with a Reset on each one and a reset-all. Forgetting an entry
 * here ALSO clears the weight it learned from (the API does that pairing), so
 * the server's response to a delete tells us to reload both sections.
 */
import { useCallback, useEffect, useState } from "react";

interface MemoryEntry {
  id: string;
  memberId: string | null;
  memberName: string | null;
  type: string;
  value: unknown;
  source: string;
  createdAt: string;
  recipeName: string | null;
}

interface LearnedWeight {
  key: string;
  value: number;
  boundedMin: number;
  boundedMax: number;
  recipeId: string | null;
  recipeName: string | null;
}

const TYPES = ["dislike", "like", "cuisine_preference", "recipe_preference", "weeknight_pattern", "note"];

function valueToText(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value);
}

function renderValue(value: unknown, recipeName: string | null): string {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    const action = typeof o.action === "string" ? o.action : null;
    const count = typeof o.count === "number" ? o.count : null;
    if (recipeName || action) {
      const what = action ? [action, count !== null ? `×${count}` : null].filter(Boolean).join(" ") : null;
      return [recipeName ?? "a dish", what].filter(Boolean).join(" — ");
    }
    return JSON.stringify(value);
  }
  return String(value);
}

function weightWord(value: number): string {
  if (value > 1) return "more likely in next week's plan";
  if (value < 1) return "less likely in next week's plan";
  return "neutral";
}

export function PlannerKnows() {
  const [entries, setEntries] = useState<MemoryEntry[] | null>(null);
  const [weights, setWeights] = useState<LearnedWeight[] | null>(null);
  const [error, setError] = useState("");
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState({ type: "note", value: "", source: "" });
  const [busy, setBusy] = useState(false);

  // Same shape as the settings page's own loader: a fetch chain, so no state
  // write happens synchronously inside the effect body. Both sections reload
  // together because a FORGET can reset an orphaned weight server-side.
  const load = useCallback(async () => {
    return Promise.all([
      fetch("/api/memory").then(async (res) => {
        if (!res.ok) throw new Error("load_failed");
        return (await res.json()) as { entries: MemoryEntry[] };
      }),
      fetch("/api/weights").then(async (res) => {
        if (!res.ok) throw new Error("load_failed");
        return (await res.json()) as { weights: LearnedWeight[] };
      }),
    ])
      .then(([mem, w]) => {
        setEntries(Array.isArray(mem?.entries) ? mem.entries : []);
        setWeights(Array.isArray(w?.weights) ? w.weights : []);
        setError("");
      })
      .catch(() => {
        setEntries([]);
        setWeights([]);
        setError("We could not load what the planner knows. Nothing has been changed.");
      });
  }, []);

  useEffect(() => {
    let alive = true;
    Promise.all([
      fetch("/api/memory").then(async (res) => {
        if (!res.ok) throw new Error("load_failed");
        return (await res.json()) as { entries: MemoryEntry[] };
      }),
      fetch("/api/weights").then(async (res) => {
        if (!res.ok) throw new Error("load_failed");
        return (await res.json()) as { weights: LearnedWeight[] };
      }),
    ])
      .then(([mem, w]) => {
        if (!alive) return;
        setEntries(Array.isArray(mem?.entries) ? mem.entries : []);
        setWeights(Array.isArray(w?.weights) ? w.weights : []);
      })
      .catch(() => {
        if (!alive) return;
        setEntries([]);
        setWeights([]);
        setError("We could not load what the planner knows. Nothing has been changed.");
      });
    return () => {
      alive = false;
    };
  }, []);

  const startEdit = (e: MemoryEntry) => {
    setEditing(e.id);
    setDraft({ type: e.type, value: valueToText(e.value), source: e.source });
  };

  const save = useCallback(
    async (id: string) => {
      setBusy(true);
      setError("");
      let value: unknown = draft.value;
      if (draft.value.trim().startsWith("{") || draft.value.trim().startsWith("[")) {
        try {
          value = JSON.parse(draft.value) as unknown;
        } catch {
          setError("That structured note is not valid JSON — nothing was saved.");
          setBusy(false);
          return;
        }
      }
      try {
        const res = await fetch(`/api/memory/${id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ type: draft.type, value, source: draft.source }),
        });
        const data = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
        if (res.ok) {
          setEditing(null);
          await load();
          return;
        }
        setError(
          res.status === 422
            ? data.message ?? "That entry was refused because it mentions a health fact. Use the member profile instead."
            : data.error === "not_found"
              ? "That entry is gone — it may have been deleted already."
              : "We could not save that note. Nothing has been changed.",
        );
      } catch {
        setError("Network trouble — nothing has been changed.");
      } finally {
        setBusy(false);
      }
    },
    [draft, load],
  );

  const forget = useCallback(
    async (id: string) => {
      setBusy(true);
      try {
        const res = await fetch(`/api/memory/${id}`, { method: "DELETE" });
        if (res.ok) await load();
        else setError("We could not delete that entry. Nothing has been changed.");
      } catch {
        setError("Network trouble — nothing has been changed.");
      } finally {
        setBusy(false);
      }
    },
    [load],
  );

  // R5 slice E3: reset one weight or all of them (user control, PRD 5.6
  // L367). A 404 means the row is already gone — reloading is the honest
  // answer, not an error banner.
  const resetWeight = useCallback(
    async (key: string) => {
      setBusy(true);
      setError("");
      try {
        const res = await fetch("/api/weights", {
          method: "DELETE",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ key }),
        });
        if (res.ok || res.status === 404) await load();
        else setError("We could not reset that weight. Nothing has been changed.");
      } catch {
        setError("Network trouble — nothing has been changed.");
      } finally {
        setBusy(false);
      }
    },
    [load],
  );

  const resetAllWeights = useCallback(async () => {
    setBusy(true);
    setError("");
    try {
      const res = await fetch("/api/weights", { method: "DELETE" });
      if (res.ok) await load();
      else setError("We could not reset the learned weights. Nothing has been changed.");
    } catch {
      setError("Network trouble — nothing has been changed.");
    } finally {
      setBusy(false);
    }
  }, [load]);

  return (
    <section aria-labelledby="ot-planner-knows">
      <h2 id="ot-planner-knows">What your planner knows</h2>
      <p>
        Preferences the Weekly Reviewer learned from your choices. Health facts (allergies, conditions,
        measurements) are never stored here — they live only in your member profiles.
      </p>
      {entries === null ? (
        <p role="status">Loading…</p>
      ) : entries.length === 0 ? (
        <p role="status">Nothing yet. The reviewer writes here after a week has ended.</p>
      ) : (
        <ul className="ot-memory-list">
          {entries.map((e) => (
            <li key={e.id} className="ot-memory-item">
              <div>
                <strong>{renderValue(e.value, e.recipeName)}</strong>
                <span className="ot-memory-meta">
                  {" "}
                  · {e.type}
                  {e.memberName ? ` · ${e.memberName}` : ""} · from {e.source}
                </span>
              </div>
              {editing === e.id ? (
                <div className="ot-memory-edit">
                  <label htmlFor={`ot-memory-type-${e.id}`}>Kind</label>
                  <select
                    id={`ot-memory-type-${e.id}`}
                    value={draft.type}
                    onChange={(ev) => setDraft((d) => ({ ...d, type: ev.target.value }))}
                  >
                    {TYPES.map((t) => (
                      <option key={t} value={t}>
                        {t}
                      </option>
                    ))}
                  </select>
                  <label htmlFor={`ot-memory-value-${e.id}`}>Note</label>
                  <textarea
                    id={`ot-memory-value-${e.id}`}
                    value={draft.value}
                    onChange={(ev) => setDraft((d) => ({ ...d, value: ev.target.value }))}
                  />
                  <label htmlFor={`ot-memory-source-${e.id}`}>Source</label>
                  <input
                    id={`ot-memory-source-${e.id}`}
                    type="text"
                    value={draft.source}
                    onChange={(ev) => setDraft((d) => ({ ...d, source: ev.target.value }))}
                  />
                  <button type="button" disabled={busy} onClick={() => void save(e.id)}>
                    {busy ? "Saving…" : "Save"}
                  </button>
                  <button type="button" disabled={busy} onClick={() => setEditing(null)}>
                    Cancel
                  </button>
                </div>
              ) : (
                <div className="ot-memory-actions">
                  <button type="button" disabled={busy} onClick={() => startEdit(e)}>
                    Edit
                  </button>
                  <button type="button" disabled={busy} onClick={() => void forget(e.id)}>
                    Forget
                  </button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      <section aria-labelledby="ot-planner-weights">
        <h3 id="ot-planner-weights">Learned nudges in the plan</h3>
        <p>
          How your check-offs nudge next week&apos;s picks: a cooked dish shows up more easily, a repeatedly
          skipped one less. These only reorder what the rules already allow — nothing here can push a meal past
          a safety rule. Forgetting the last note about a dish above also clears its nudge.
        </p>
        {weights === null ? (
          <p role="status">Loading…</p>
        ) : weights.length === 0 ? (
          <p role="status">No learned weights yet.</p>
        ) : (
          <>
            <ul className="ot-memory-weights-list">
              {weights.map((w) => (
                <li key={w.key} className="ot-memory-item">
                  <div>
                    <strong>{w.recipeName ?? "A dish no longer in the box"}</strong>
                    <span className="ot-memory-meta">
                      {" "}
                      · {weightWord(w.value)} · {w.value.toFixed(2)}×
                    </span>
                  </div>
                  <div className="ot-memory-actions">
                    <button type="button" disabled={busy} onClick={() => void resetWeight(w.key)}>
                      Reset
                    </button>
                  </div>
                </li>
              ))}
            </ul>
            <button type="button" disabled={busy} onClick={() => void resetAllWeights()}>
              Reset all learned weights
            </button>
          </>
        )}
      </section>
      <p aria-live="polite" role="status" className="ot-settings-msg">
        {error}
      </p>
    </section>
  );
}
