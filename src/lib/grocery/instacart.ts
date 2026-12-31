/**
 * WP-5.3 / IC01 — Instacart HANDOFF service (R4, mock behind a flag).
 *
 * PRD 5.5 is the contract this file keeps:
 * - "The app and the agent never place an order." There is no order call
 *   anywhere here: the handoff is a LIST link the User opens and checks out
 *   themselves.
 * - Real Instacart API calls are explicitly DEFERRED (plan of record): the
 *   link is a deterministic mock string built locally, so with the flag on or
 *   off there is zero network traffic to instacart.com from this code path.
 *   "AC: with the flag off, there is no network call to Instacart" holds
 *   trivially — the flag OFF rejects before any state is touched.
 * - "AC: the Instacart tool cannot run without an approval record for that
 *   list version" — the version is bound into the proposal payload by the
 *   registry's P flow and RE-CHECKED here at apply time: a re-draft after
 *   approval (new version) invalidates the handoff instead of silently
 *   forwarding a different basket.
 */
import { and, desc, eq } from "drizzle-orm";
import { groceryList, plan as planTable } from "../../../db/schema";
import type { Db } from "../db";
import { trackEventSafe } from "../analytics/track";
import { GroceryError } from "./service";

/** Feature flag: unset/anything-but-1 = OFF. The real API key is deferred to
 *  the owner; even with INSTACART_API_KEY present the feature stays off
 *  without the flag, and nothing here ever reads that key. */
export function instacartEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.FEATURE_INSTACART === "1";
}

export interface InstacartHandoff {
  listId: string;
  version: number;
  /** Deterministic MOCK link (no network). Clearly labelled in the UI. */
  url: string;
  mock: true;
}

/** The newest list for this household (must belong to one of ITS plans). */
export async function latestListForHousehold(
  db: Db,
  householdId: string,
): Promise<{ listId: string; version: number } | null> {
  const [row] = await db
    .select({ id: groceryList.id, version: groceryList.version })
    .from(groceryList)
    .innerJoin(planTable, eq(groceryList.planId, planTable.id))
    .where(eq(planTable.householdId, householdId))
    .orderBy(desc(groceryList.createdAt))
    .limit(1);
  return row ? { listId: row.id, version: row.version } : null;
}

/** Resolve + household-scope a list id (a foreign id reads as not_found). */
export async function resolveHouseholdList(
  db: Db,
  householdId: string,
  listId: string,
): Promise<{ listId: string; version: number }> {
  const [row] = await db
    .select({ id: groceryList.id, version: groceryList.version })
    .from(groceryList)
    .innerJoin(planTable, eq(groceryList.planId, planTable.id))
    .where(and(eq(groceryList.id, listId), eq(planTable.householdId, householdId)));
  if (!row) throw new GroceryError("not_found", "no such grocery list for this household");
  return { listId: row.id, version: row.version };
}

/** Mock URL: deterministic, no request, contains no household name, member
 *  data or item text — ids only. Mock-labelled by construction. */
export function mockHandoffUrl(listId: string, version: number): string {
  return `https://www.instacart.com/mock-handoff/onetable/lists/${encodeURIComponent(listId)}?version=${version}`;
}

/**
 * Execute an ALREADY-APPROVED handoff. grocery_list versions are separate
 * rows, so the meaningful invariant is not "this row still says v1" (it
 * always does) but "v1 is still the household's CURRENT list" — if the week
 * was re-drafted after the card was raised, the approved basket is stale and
 * the handoff is refused instead of forwarding a superseded list.
 */
export async function recordInstacartHandoff(
  db: Db,
  householdId: string,
  args: { listId: string; version: number },
): Promise<InstacartHandoff> {
  await resolveHouseholdList(db, householdId, args.listId); // foreign ids: not_found
  const latest = await latestListForHousehold(db, householdId);
  if (!latest || latest.listId !== args.listId || latest.version !== args.version) {
    throw new GroceryError(
      "not_found",
      `the grocery list is now version ${latest?.version ?? "?"}; the approved handoff was for version ${args.version} — send the current list instead`,
    );
  }
  const url = mockHandoffUrl(latest.listId, latest.version);
  await db
    .update(groceryList)
    .set({ instacartUrl: url, instacartSentAt: new Date(), instacartVersion: latest.version })
    .where(eq(groceryList.id, latest.listId));
  // WP-7.4 (§15 "Lists sent to Instacart"): counted at the real handoff write,
  // so a refused version-mismatch handoff above never ticks.
  await trackEventSafe(db, householdId, "instacart_link_created");
  return { listId: latest.listId, version: latest.version, url, mock: true };
}
