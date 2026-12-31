/**
 * The only way to grant or withdraw consent. HTTP and agent tools both call
 * these; no agent tool may call them (PRD 7.2: consent is X-level for agents).
 */
import type { Db } from "../db";
import { trackEventSafe } from "../analytics/track";
import { DELETIONS } from "./deletions";
import { recordEvent } from "./store";
import type { ConsentDataType } from "./types";
import { currentPolicyVersion } from "./policy";

export async function grantConsent(db: Db, householdId: string, dataType: ConsentDataType): Promise<void> {
  await recordEvent(db, householdId, dataType, true, currentPolicyVersion());
  // WP-7.4 (§15 Setup consent opt-in rate): granted/withdrawn counted; the
  // data TYPE is a consent category, not health data, but it still stays OUT
  // of the event — the ratio is all §15 asks for (NF-P2).
  await trackEventSafe(db, householdId, "consent_changed", { granted: true });
}

/** Withdrawal event + deletion of the data type, all-or-nothing. */
export async function withdrawConsent(db: Db, householdId: string, dataType: ConsentDataType): Promise<void> {
  await db.transaction(async (tx) => {
    await recordEvent(tx, householdId, dataType, false, currentPolicyVersion());
    await DELETIONS[dataType](tx, householdId);
  });
  await trackEventSafe(db, householdId, "consent_changed", { granted: false });
}
