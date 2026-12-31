"use client";

/**
 * Household settings — built for the PV03 debt item (WP-1.5): the User must be
 * able to delete their own data without emailing support. The delete button
 * goes through DELETE /api/household (the tested eraseHousehold service: every
 * household-owned row including agent memory, conversations and action logs,
 * then the household itself), and the exact-phrase confirmation lives here in
 * the UI as the friction step. Sessions are JWTs that cannot be revoked
 * server-side, so the page signs the user out immediately on success (the
 * ≤900 s maxAge is the hard window, pinned by an auth test).
 */
import { useCallback, useEffect, useState } from "react";
import { signOut } from "next-auth/react";
import { PlannerKnows } from "@/components/settings/PlannerKnows";
import { AgentAutonomy } from "@/components/settings/AgentAutonomy";
import { ActivityGoals } from "@/components/settings/ActivityGoals";
import { Analytics } from "@/components/settings/Analytics";

const CONFIRM_PHRASE = "DELETE MY DATA";

type State = "loading" | "ready" | "unauthenticated" | "error";

export default function SettingsPage() {
  const [state, setState] = useState<State>("loading");
  const [hh, setHh] = useState<{ name: string; members: number } | null>(null);
  const [typed, setTyped] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    fetch("/api/household")
      .then(async (res) => {
        if (res.status === 401) return setState("unauthenticated");
        if (!res.ok) return setState("error");
        setHh(await res.json());
        setState("ready");
      })
      .catch(() => setState("error"));
  }, []);

  const erase = useCallback(async () => {
    setBusy(true);
    setNotice("");
    try {
      const res = await fetch("/api/household", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ confirmation: typed }),
      });
      if (res.ok) {
        // The rows are gone; the only honest remaining step is ending this session.
        await signOut({ callbackUrl: "/" });
        return;
      }
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      setNotice(
        data.error === "confirmation_mismatch"
          ? "The confirmation text did not match — nothing was deleted."
          : "We could not delete the household just now. Nothing was changed.",
      );
    } catch {
      setNotice("Network trouble — nothing was deleted.");
    } finally {
      setBusy(false);
    }
  }, [typed]);

  if (state === "loading") {
    return (
      <main className="ot-settings-page">
        <p role="status">Loading settings…</p>
      </main>
    );
  }
  if (state === "unauthenticated") {
    return (
      <main className="ot-settings-page">
        <p role="alert">Please sign in to manage your household.</p>
        <a className="link" href="/onboarding">
          Go to sign in ›
        </a>
      </main>
    );
  }
  if (state === "error") {
    return (
      <main className="ot-settings-page">
        <p role="alert">We could not load settings just now. Please try again.</p>
      </main>
    );
  }

  return (
    <main className="ot-settings-page">
      <h1>Household settings</h1>
      {hh && (
        <p>
          <strong>{hh.name}</strong> · {hh.members} member{hh.members === 1 ? "" : "s"}
        </p>
      )}

      <PlannerKnows />

      <AgentAutonomy />

      <ActivityGoals />

      <Analytics />

      <section aria-labelledby="ot-danger" className="ot-danger-zone">
        <h2 id="ot-danger">Delete household and all data</h2>
        <p>
          This permanently removes every member profile, recipe, plan, grocery list, consent
          record, agent conversation and action log for this household, then the account itself.
          It cannot be undone.
        </p>
        <label htmlFor="ot-erase-confirm">
          Type <code>{CONFIRM_PHRASE}</code> to enable deletion
        </label>
        <input
          id="ot-erase-confirm"
          type="text"
          autoComplete="off"
          spellCheck={false}
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
        />
        <button
          type="button"
          className="ot-danger"
          disabled={busy || typed.trim() !== CONFIRM_PHRASE}
          onClick={() => void erase()}
        >
          {busy ? "Deleting…" : "Delete my data"}
        </button>
        <p aria-live="polite" role="status" className="ot-settings-msg">
          {notice}
        </p>
      </section>
    </main>
  );
}
