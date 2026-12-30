/**
 * WP-7.2 — Stripe TEST-mode Checkout for the household plan, behind
 * FEATURE_BILLING. This is the billing-stub upgrade the PRD 5.1 note asked
 * for M7: the tier flip is still NOT reachable from any agent tool (X-level —
 * "change billing" stays off-limits); the ONLY writer is the webhook, and the
 * only entry to that loop is this checkout.
 *
 * Zero-network by construction in tests: the Stripe client is injectable, and
 * every merged expectation drives a fake. Nothing here runs without the flag
 * (config.gate order: flag -> live-key block -> presence).
 */
import Stripe from "stripe";
import { eq } from "drizzle-orm";
import { household } from "../../../db/schema";
import type { Db } from "../db";
import { BillingError, requireCheckoutConfig } from "./config";

/** The only Stripe surface this module touches. */
export type StripeClient = Pick<Stripe, "checkout">;

export function makeStripeClient(secretKey: string): StripeClient {
  return new Stripe(secretKey);
}

export interface CheckoutResult {
  /** Hosted Stripe Checkout URL the browser is sent to. */
  url: string;
  sessionId: string;
}

/**
 * Create a subscription Checkout session for this household.
 *
 * `household_id` rides BOTH `client_reference_id` (arrives on
 * checkout.session.completed) and `subscription_data.metadata` (arrives on
 * every later subscription event, incl. deletion) — so neither leg of the
 * loop depends on guessing which payload field is populated.
 *
 * Idempotence in the honest direction: a household already on `household`
 * tier refuses with `already_subscribed` instead of opening a second
 * subscription — duplicate billing intent is a refusal, never a surprise.
 */
export async function startCheckout(
  db: Db,
  args: {
    householdId: string;
    /** Absolute origin for success/cancel return URLs (from the request). */
    origin: string;
    env?: NodeJS.ProcessEnv;
    client?: StripeClient;
  },
): Promise<CheckoutResult> {
  const env = args.env ?? process.env;
  const { secretKey, priceId } = requireCheckoutConfig(env);

  const [hh] = await db
    .select({ tier: household.tier, stripeCustomerId: household.stripeCustomerId })
    .from(household)
    .where(eq(household.id, args.householdId));
  if (!hh) throw new BillingError("household_not_found");
  if (hh.tier === "household") throw new BillingError("already_subscribed");

  const stripe = args.client ?? makeStripeClient(secretKey);
  try {
    const session = await stripe.checkout.sessions.create({
      mode: "subscription",
      line_items: [{ price: priceId, quantity: 1 }],
      client_reference_id: args.householdId,
      subscription_data: { metadata: { household_id: args.householdId } },
      metadata: { household_id: args.householdId, kind: "household_plan" },
      // The existing test-mode customer is RE-ATTACHED, never orphaned next
      // to a duplicate.
      ...(hh.stripeCustomerId ? { customer: hh.stripeCustomerId } : {}),
      // Stripe's embedded form collects the email — no user email is sent
      // from this server, one less PII copy leaves the building.
      success_url: `${args.origin}/settings?billing=success`,
      cancel_url: `${args.origin}/settings?billing=cancelled`,
    });
    if (!session.url) throw new BillingError("billing_no_url");
    return { url: session.url, sessionId: session.id };
  } catch (e) {
    if (e instanceof BillingError) throw e;
    // Upstream messages can carry request ids and config details; the
    // caller-visible error is the code, nothing else. (Stripe errors do not
    // contain secret keys — but they DO echo your own bad parameters, and
    // there is no reason to forward any of it.)
    throw new BillingError("billing_upstream");
  }
}
