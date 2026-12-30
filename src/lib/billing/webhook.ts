/**
 * WP-7.2 — the Stripe webhook: the ONE writer that may flip a household's
 * tier (PRD X-level: agents and users never write billing state directly;
 * only the webhook or an operator may — tier/service.ts says it, this is it).
 *
 * Auth is the Stripe signature, not a session: Stripe has no cookie. Same
 * rule as every secret-guarded route here: verify EXACTLY (constructEvent —
 * HMAC over `t.payload`, timestamp tolerance included; the SDK is the
 * battle-tested verifier, this file re-implements no crypto), fail closed,
 * never echo secret material into an error or a body.
 *
 * Events handled (test mode):
 *  - checkout.session.completed (mode=subscription, payment_status=paid)
 *      -> tier 'household', customer id stored so later checkouts re-attach.
 *  - customer.subscription.deleted
 *      -> tier 'free' (resolved via the household_id metadata that
 *         subscription_data.metadata pinned at checkout time).
 * Everything else is answered 200-and-ignored: a non-200 makes Stripe retry
 * forever on events we deliberately don't care about.
 *
 * Replays are safe by construction: both writes are idempotent sets, and the
 * tier column has no counter to double-increment.
 */
import Stripe from "stripe";
import { eq } from "drizzle-orm";
import { household } from "../../../db/schema";
import type { Db } from "../db";
import { setHouseholdTier } from "../tier/service";
import { BillingError, requireWebhookConfig } from "./config";

export interface WebhookOutcome {
  event: string;
  action: "tier_household" | "tier_free" | "ignored";
  /** Present when a tier write landed, for the log line and the tests. */
  householdId?: string;
}

type WebhookVerifier = Pick<Stripe, "webhooks">;

/** Tests inject the real Stripe client (constructEvent + generateTestHeaderString
 *  are pure local crypto — no network) or stand-in objects; nothing here
 *  hand-rolls HMAC. */
export function makeWebhookVerifier(secretKey: string): WebhookVerifier {
  return new Stripe(secretKey);
}

export async function handleStripeWebhook(
  db: Db,
  args: {
    rawBody: string;
    signatureHeader: string | null;
    env?: NodeJS.ProcessEnv;
    verifier?: WebhookVerifier;
  },
): Promise<WebhookOutcome> {
  const env = args.env ?? process.env;
  const { secretKey, webhookSecret } = requireWebhookConfig(env);

  if (!args.signatureHeader) throw new BillingError("bad_signature");
  const stripe = args.verifier ?? makeWebhookVerifier(secretKey);
  let event: Stripe.Event;
  try {
    event = stripe.webhooks.constructEvent(args.rawBody, args.signatureHeader, webhookSecret);
  } catch {
    // One code for "not Stripe's bytes" — signature, tolerance, or shape.
    throw new BillingError("bad_signature");
  }

  switch (event.type) {
    case "checkout.session.completed": {
      const session = event.data.object as Stripe.Checkout.Session;
      if (session.mode !== "subscription" || session.payment_status !== "paid") {
        return { event: event.type, action: "ignored" };
      }
      const householdId =
        typeof session.client_reference_id === "string"
          ? session.client_reference_id
          : String(session.metadata?.household_id ?? "");
      if (!householdId) return { event: event.type, action: "ignored" };
      const [hh] = await db
        .select({ id: household.id })
        .from(household)
        .where(eq(household.id, householdId));
      if (!hh) {
        // A paid event for a household that no longer exists (erased between
        // checkout and webhook) must not write anything; the refund/cancel
        // path is operator-side and outside this WP. Say so, ignore.
        return { event: event.type, action: "ignored" };
      }
      await setHouseholdTier(db, householdId, "household");
      // `customer` arrives either as an id string or expanded — accept both,
      // nothing else.
      const rawCustomer: unknown = session.customer;
      const customerId =
        typeof rawCustomer === "string"
          ? rawCustomer
          : rawCustomer && typeof rawCustomer === "object" && "id" in rawCustomer &&
              typeof (rawCustomer as { id: unknown }).id === "string"
            ? (rawCustomer as { id: string }).id
            : null;
      if (customerId) {
        await db
          .update(household)
          .set({ stripeCustomerId: customerId })
          .where(eq(household.id, householdId));
      }
      return { event: event.type, action: "tier_household", householdId };
    }
    case "customer.subscription.deleted": {
      const sub = event.data.object as Stripe.Subscription;
      const householdId = String(sub.metadata?.household_id ?? "");
      if (!householdId) return { event: event.type, action: "ignored" };
      const [hh] = await db
        .select({ id: household.id, tier: household.tier })
        .from(household)
        .where(eq(household.id, householdId));
      if (!hh) return { event: event.type, action: "ignored" };
      await setHouseholdTier(db, householdId, "free");
      return { event: event.type, action: "tier_free", householdId };
    }
    default:
      return { event: event.type, action: "ignored" };
  }
}
