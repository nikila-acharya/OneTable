/**
 * WP-7.4 (M7) — the ONLY writer for analytics_event.
 *
 * Two rules, both pinned by tests:
 *  1. Opt-in first. trackEvent reads household.analytics_opt_in on every call
 *     and writes NOTHING while it is false (the deployed default). Reading
 *     per call costs one indexed PK select — analytics sits under chat/plan
 *     actions that already do dozens of queries, and correctness of the
 *     consent latch beats the saved query.
 *  2. Analytics must never break the product. Every product-seam call goes
 *     through trackEventSafe: any throw (opt-in read failed, DB blip, the
 *     rare constraint surprise) is swallowed with a console.warn naming only
 *     the event name — never props, never household contents — and the
 *     product action proceeds as if analytics were off. A household that
 *     opts in accepts metric counting, not new failure modes.
 */
import { and, eq } from "drizzle-orm";
import { analyticsEvent, household } from "../../../db/schema";
import type { Db } from "../db";
import { isAnalyticsEventName, sanitizeProps, type AnalyticsEventName } from "./events";

/** Executor union like consent/store's — a transaction handle is accepted so
 *  post-commit call sites may batch, but product seams should prefer passing
 *  the committed `db` (analytics must never ride inside a product tx where a
 *  surprise failure could roll real data back). */
export type TrackDb = Db | Parameters<Parameters<Db["transaction"]>[0]>[0];

export interface TrackResult {
  readonly tracked: boolean;
  readonly reason: "recorded" | "opted_out" | "unknown_event";
}

export async function trackEvent(
  db: TrackDb,
  householdId: string,
  event: AnalyticsEventName,
  props?: Record<string, unknown>,
): Promise<TrackResult> {
  if (!isAnalyticsEventName(event)) return { tracked: false, reason: "unknown_event" };

  const [hh] = await db
    .select({ optIn: household.analyticsOptIn })
    .from(household)
    .where(eq(household.id, householdId))
    .limit(1);
  if (!hh?.optIn) return { tracked: false, reason: "opted_out" };

  await db.insert(analyticsEvent).values({
    householdId,
    event,
    props: sanitizeProps(event, props),
  });
  return { tracked: true, reason: "recorded" };
}

/** Fire-and-forget wrapper for product seams. See header rule 2. */
export async function trackEventSafe(
  db: TrackDb,
  householdId: string,
  event: AnalyticsEventName,
  props?: Record<string, unknown>,
): Promise<void> {
  try {
    await trackEvent(db, householdId, event, props);
  } catch (e) {
    // Name and error class only. A warn is fine (the repo logs server errors
    // through serverError); analytics never surfaces a user-visible failure.
    console.warn(`[analytics] event '${event}' dropped: ${e instanceof Error ? e.name : "unknown"}`);
  }
}

/** Count of stored rows for one household (the toggle-off message and the
 *  settings page both show the truth instead of a promise). */
export async function analyticsRowCount(db: Db, householdId: string): Promise<number> {
  const rows = await db
    .select({ id: analyticsEvent.id })
    .from(analyticsEvent)
    .where(eq(analyticsEvent.householdId, householdId));
  return rows.length;
}

/** Delete every stored event for one household. Returns the deleted count.
 *  Called when the household turns the switch OFF — the opt-in is a lease,
 *  not a gift — and by nothing else (PV03 cascade covers erasure itself). */
export async function deleteAnalyticsEvents(db: Db, householdId: string): Promise<number> {
  const deleted = await db
    .delete(analyticsEvent)
    .where(and(eq(analyticsEvent.householdId, householdId)))
    .returning({ id: analyticsEvent.id });
  return deleted.length;
}
