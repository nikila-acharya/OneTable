/**
 * Groceries tab body (WP-5.2, GL01): aisle-grouped list from the accepted
 * week, pantry ticks (user checkbox, never agent-ticked), Copy list
 * (clipboard + textarea fallback), Print (window.print + print CSS), and a
 * phone-friendly single-column layout. Notices come from the server's own
 * error message — never scripted copy.
 */
import { useState } from "react";

export interface GroceryItemView {
  id: string;
  food: string;
  qty: number | null;
  unit: string | null;
  display: string;
  aisle: string;
  pantrySkip: boolean;
  purchasedAt: string | null;
}

export interface GroceryView {
  listId: string;
  planId: string;
  weekStart: string;
  status: string;
  version: number;
  groups: Array<{ aisle: string; items: GroceryItemView[] }>;
  itemCount: number;
  shoppingCount: number;
  /** R4 / IC01 mock handoff (optional: older fixtures/clients without it). */
  handoff?: { url: string; sentAt: string; version: number } | null;
}

export function groceryText(view: GroceryView): string {
  const lines: string[] = [`OneTable grocery list — week of ${view.weekStart}`, ""];
  for (const g of view.groups) {
    const shopping = g.items.filter((i) => !i.pantrySkip);
    if (!shopping.length) continue;
    lines.push(g.aisle.toUpperCase());
    for (const it of shopping) lines.push(`  [ ] ${it.display}`);
    lines.push("");
  }
  return lines.join("\n").trimEnd();
}

export function GroceryList({ view, onChanged, instacartEnabled = false }: { view: GroceryView; onChanged?: () => void; instacartEnabled?: boolean }) {
  const [notice, setNotice] = useState("");
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [sending, setSending] = useState(false);
  const [sendNote, setSendNote] = useState("");

  const sendToInstacart = async () => {
    setSending(true);
    setSendNote("");
    const res = await fetch("/api/grocery/send", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ listId: view.listId }),
    }).catch(() => null);
    setSending(false);
    if (!res) {
      setSendNote("Network trouble — nothing was sent.");
      return;
    }
    if (res.status === 202) {
      setSendNote("Approval card raised — open your Inbox and approve it; only then does the handoff appear here. OneTable never places an order: you check out on Instacart yourself.");
      onChanged?.();
      return;
    }
    setSendNote("We could not raise the handoff card just now — please try again.");
  };

  const tick = async (item: GroceryItemView, next: boolean) => {
    setBusy(true);
    const res = await fetch("/api/grocery/tick", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ itemId: item.id, pantrySkip: next }),
    }).catch(() => null);
    setBusy(false);
    if (!res || !res.ok) {
      setNotice(res && res.status === 401 ? "Please sign in again." : "We could not save that tick. Please try again.");
      return;
    }
    setNotice("");
    onChanged?.();
  };

  const copy = async () => {
    const text = groceryText(view);
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setNotice("");
    } catch {
      // Clipboard API needs a secure context; the fallback keeps Copy honest.
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("aria-hidden", "true");
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      document.body.removeChild(ta);
      setCopied(ok);
      if (!ok) setNotice("Select the list and copy manually — your browser blocked clipboard access.");
    }
  };

  return (
    <section className="ot-grocery" aria-label="Grocery list">
      <div className="ot-grocery-head">
        <h1>Groceries</h1>
        <p className="muted">
          Week of {view.weekStart} · version {view.version} · {view.shoppingCount} to buy
          {view.itemCount > view.shoppingCount ? `, ${view.itemCount - view.shoppingCount} already in the pantry` : ""}
        </p>
        <div className="ot-grocery-actions">
          <button type="button" className="ot-primary" onClick={copy} aria-label="Copy list">
            Copy list
          </button>
          <button type="button" onClick={() => window.print()} aria-label="Print list">
            Print
          </button>
          <button type="button" onClick={onChanged} aria-label="Refresh list">
            Refresh
          </button>
          {instacartEnabled && !view.handoff && (
            <button type="button" disabled={sending || busy} onClick={sendToInstacart} aria-label="Send to Instacart">
              {sending ? "Raising the card…" : "Send to Instacart"}
            </button>
          )}
        </div>
        {sendNote && <p aria-live="polite" role="status" className="ot-grocery-note">{sendNote}</p>}
        {view.handoff && (
          <p className="ot-grocery-note" data-testid="instacart-handoff">
            Instacart handoff (v{view.handoff.version}) ready:{" "}
            <a className="link" href={view.handoff.url} target="_blank" rel="noreferrer">
              open your list on Instacart
            </a>{" "}
            — mock link, and you always check out yourself.
          </p>
        )}
        {copied && <p role="status" className="ot-grocery-note">List copied — paste it into any notes app or messages to take it to the store.</p>}
        {notice && <p role="alert" className="ot-grocery-note">{notice}</p>}
      </div>
      {view.groups.map((g) => (
        <div key={g.aisle} className="ot-grocery-aisle">
          <h2>{g.aisle}</h2>
          <ul>
            {g.items.map((it) => (
              <li key={it.id} className={it.pantrySkip ? "have-it" : undefined}>
                <label>
                  <input
                    type="checkbox"
                    checked={it.pantrySkip}
                    disabled={busy}
                    onChange={(ev) => void tick(it, ev.target.checked)}
                    aria-label={`Already have: ${it.display}`}
                  />
                  <span>{it.display}</span>
                </label>
              </li>
            ))}
          </ul>
        </div>
      ))}
      {!view.groups.length && <p className="muted">Nothing on the list.</p>}
    </section>
  );
}
