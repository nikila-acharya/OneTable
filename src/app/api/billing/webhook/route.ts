/**
 * POST /api/billing/webhook — R6 slice F2 (WP-7.2): Stripe's signed events.
 * Auth is the signature (STRIPE_WEBHOOK_SECRET, verified by constructEvent
 * in src/lib/billing/webhook.ts), NOT a session — Stripe has no cookie. This
 * is the only writer that flips household.tier from outside the DB (PRD
 * X-level: no agent, no user request changes billing state).
 *
 * 200 {received:true, action} | 400 bad_signature | 503 flag-off/unset/
 * live-key-blocked. Unknown events are still 200 (anything else makes Stripe
 * retry forever).
 */
import { NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { BillingError, billingStatusFor } from "@/lib/billing/config";
import { handleStripeWebhook } from "@/lib/billing/webhook";
import { serverError } from "@/lib/api/errors";

export async function POST(req: Request) {
  try {
    const rawBody = await req.text();
    const outcome = await handleStripeWebhook(getDb(), {
      rawBody,
      signatureHeader: req.headers.get("stripe-signature"),
    });
    return NextResponse.json({ received: true, ...outcome });
  } catch (e) {
    if (e instanceof BillingError) {
      return NextResponse.json(
        { error: e.code, ...(e.missing.length ? { missing: e.missing } : {}) },
        { status: billingStatusFor(e.code) },
      );
    }
    return serverError("api/billing/webhook", e);
  }
}
