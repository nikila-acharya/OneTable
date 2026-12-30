/**
 * POST /api/billing/checkout — R6 slice F2 (WP-7.2): start a Stripe TEST-mode
 * subscription Checkout for the signed-in household. 200 {url} | 503 while the
 * flag is off / keys are missing / the key is LIVE (§13.3 block) | 409 for a
 * household already on the household plan | 401. The tier itself is NOT
 * touched here — it flips only when the webhook reports a paid session.
 */
import { NextResponse } from "next/server";
import { requireUser, AuthenticationError } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { BillingError, billingStatusFor } from "@/lib/billing/config";
import { startCheckout } from "@/lib/billing/checkout";
import { serverError } from "@/lib/api/errors";

export async function POST(req: Request) {
  try {
    const { householdId } = await requireUser();
    // Return URLs come from the REQUEST's own origin — never a guessed
    // domain, and no new env name for something the request already knows.
    const origin = new URL(req.url).origin;
    const { url, sessionId } = await startCheckout(getDb(), { householdId, origin });
    return NextResponse.json({ url, sessionId });
  } catch (e) {
    if (e instanceof AuthenticationError) {
      return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
    }
    if (e instanceof BillingError) {
      return NextResponse.json(
        { error: e.code, ...(e.missing.length ? { missing: e.missing } : {}) },
        { status: billingStatusFor(e.code) },
      );
    }
    return serverError("api/billing/checkout", e);
  }
}
