"use client";

/**
 * The Inbox tab (WP-4.4 / AG05): every proposal the agents raised, decided
 * by the household. The live approvals API is the source of truth — cards
 * survive reloads because the registry and the check-off flow both persist
 * approval rows. Pending cards can be approved/declined; approved ones that
 * carry an applicable proposal (reflow day drafts, accept-plan) have Apply.
 * Below, the action log with 7-day undo for applied reversible actions.
 */
import { useCallback, useEffect, useState } from "react";
import "./inbox.css";

interface ApprovalItem {
  id: string;
  tool: string;
  status: "pending" | "approved" | "declined" | "expired";
  summary: string;
  createdAt: string;
}

interface ActionItem {
  id: string;
  agent: string;
  tool: string;
  level: string;
  createdAt: string;
  reversible: boolean;
  undoneAt: string | null;
  inputsSummary: Record<string, unknown>;
}

type State = "loading" | "ready" | "unauthenticated" | "error";

const TOOL_LABEL: Record<string, string> = {
  reflow_week: "Reflow the rest of the day",
  accept_plan: "Accept the drafted week",
  create_or_update_member: "Update a member profile",
  set_attendance: "Change attendance",
  change_household_settings: "Change household settings",
};

function labelOf(a: ApprovalItem): string {
  if (a.summary && a.summary !== a.tool) return a.summary;
  return TOOL_LABEL[a.tool] ?? a.tool;
}

export default function InboxPage() {
  const [state, setState] = useState<State>("loading");
  const [approvals, setApprovals] = useState<ApprovalItem[]>([]);
  const [actions, setActions] = useState<ActionItem[]>([]);
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    Promise.all([fetch("/api/approvals"), fetch("/api/actions")])
      .then(async ([ar, acr]) => {
        if (ar.status === 401) return setState("unauthenticated");
        if (!ar.ok || !acr.ok) return setState("error");
        const a = (await ar.json()) as { approvals: ApprovalItem[] };
        const c = (await acr.json()) as { actions: ActionItem[] };
        setApprovals(a.approvals);
        setActions(c.actions);
        setState("ready");
      })
      .catch(() => setState("error"));
  }, []);
  useEffect(load, [load]);

  const post = useCallback(
    async (url: string, body?: unknown, okNotice?: string) => {
      setBusy(true);
      setNotice("");
      try {
        const res = await fetch(url, {
          method: "POST",
          ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
        });
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        if (!res.ok) {
          setNotice(`That did not go through: ${data.error ?? "server said no"}.`);
        } else if (okNotice) {
          setNotice(okNotice);
        }
        load();
      } catch {
        setNotice("Network trouble — nothing changed.");
      } finally {
        setBusy(false);
      }
    },
    [load],
  );

  if (state === "loading") {
    return (
      <main className="ot-inbox-page">
        <p role="status">Loading your inbox…</p>
      </main>
    );
  }
  if (state === "unauthenticated") {
    return (
      <main className="ot-inbox-page">
        <p role="alert">Please sign in to see your approvals.</p>
        <a className="link" href="/onboarding">
          Go to sign in ›
        </a>
      </main>
    );
  }
  if (state === "error") {
    return (
      <main className="ot-inbox-page">
        <p role="alert">We could not load your inbox just now. Please try again.</p>
      </main>
    );
  }

  const pending = approvals.filter((a) => a.status === "pending");
  const decided = approvals.filter((a) => a.status !== "pending");

  return (
    <main className="ot-inbox-page">
      <h1>Inbox</h1>
      <p aria-live="polite" role="status" className="ot-inbox-msg">
        {notice}
      </p>

      <section aria-labelledby="ot-pending">
        <h2 id="ot-pending">Waiting for you ({pending.length})</h2>
        {pending.length === 0 && <p className="muted">Nothing needs a decision right now.</p>}
        <ul className="ot-approval-list">
          {pending.map((a) => (
            <li key={a.id} className="ot-approval-card">
              <p className="ot-approval-summary">{labelOf(a)}</p>
              <p className="muted">
                {a.tool} · raised {new Date(a.createdAt).toLocaleString()}
              </p>
              <div className="ot-approval-actions">
                <button
                  type="button"
                  className="ot-primary"
                  disabled={busy}
                  onClick={() => post(`/api/approvals/${encodeURIComponent(a.id)}`, { decision: "approve" }, "Approved — you can apply it now.")}
                >
                  Approve
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => post(`/api/approvals/${encodeURIComponent(a.id)}`, { decision: "decline" }, "Declined — nothing changed.")}
                >
                  Decline
                </button>
              </div>
            </li>
          ))}
        </ul>
      </section>

      <section aria-labelledby="ot-approved">
        <h2 id="ot-approved">Approved, not applied yet</h2>
        {approvals.filter((a) => a.status === "approved").length === 0 ? (
          <p className="muted">None.</p>
        ) : (
          <ul className="ot-approval-list">
            {approvals
              .filter((a) => a.status === "approved")
              .map((a) => (
                <li key={a.id} className="ot-approval-card">
                  <p className="ot-approval-summary">{labelOf(a)}</p>
                  <div className="ot-approval-actions">
                    <button
                      type="button"
                      className="ot-primary"
                      disabled={busy}
                      onClick={() => post(`/api/approvals/${encodeURIComponent(a.id)}/apply`, undefined, "Applied — see the action log.")}
                    >
                      Apply
                    </button>
                  </div>
                </li>
              ))}
          </ul>
        )}
      </section>

      <section aria-labelledby="ot-decided">
        <h2 id="ot-decided">Decided earlier ({decided.length})</h2>
        <ul className="ot-approval-list">
          {decided.slice(0, 10).map((a) => (
            <li key={a.id} className="ot-approval-card ot-approval-decided">
              <p>
                {labelOf(a)} — <strong>{a.status}</strong>
              </p>
            </li>
          ))}
        </ul>
      </section>

      <section aria-labelledby="ot-actions">
        <h2 id="ot-actions">Recent actions</h2>
        {actions.length === 0 && <p className="muted">The agents have not acted yet.</p>}
        <ul className="ot-action-list">
          {actions.slice(0, 15).map((x) => (
            <li key={x.id} className="ot-action-row">
              <span>
                {new Date(x.createdAt).toLocaleString()} — {x.agent}: {x.tool}{" "}
                <em>({x.level})</em>
              </span>{" "}
              {x.reversible && !x.undoneAt ? (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => post(`/api/actions/${encodeURIComponent(x.id)}/undo`, undefined, "Undone.")}
                >
                  Undo
                </button>
              ) : x.undoneAt ? (
                <span className="muted">undone</span>
              ) : null}
            </li>
          ))}
        </ul>
      </section>
    </main>
  );
}
