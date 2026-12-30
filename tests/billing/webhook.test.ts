/**
 * WP-7.2 — the webhook loop against the REAL crypto (constructEvent +
 * generateTestHeaderString are pure local functions — zero network) and a
 * live disposable household: a paid test session flips the tier and stores
 * the customer; a subscription deletion flips it back; a forged/unsigned/
 * wrong-secret body never writes; events for erased households are 200-
 * ignored writes of NOTHING; the flag-off and live-key gates fire before any
 * DB touch. Households are erased in afterAll (PV03 seam) — disposable
 * @onetable.test territory per the plan of record.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import Stripe from "stripe";
import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { openDb, type Db } from "../../db/index";
import { household } from "../../db/schema";
import { eraseHousehold } from "../../src/lib/consent/erase";
import { BillingError } from "../../src/lib/billing/config";
import { handleStripeWebhook } from "../../src/lib/billing/webhook";

const hasDb = Boolean(process.env.DATABASE_URL);

const ENV_RAW = {
  FEATURE_BILLING: "1",
  STRIPE_SECRET_KEY: "sk_test_webhook_local_not_real",
  STRIPE_WEBHOOK_SECRET: "whsec_webhook_local_not_real",
};
const ENV = ENV_RAW as unknown as NodeJS.ProcessEnv;
const OFF_ENV = {} as NodeJS.ProcessEnv;
const LIVE_ENV = { ...ENV_RAW, STRIPE_SECRET_KEY: "sk_live_never" } as unknown as NodeJS.ProcessEnv;
const WRONG_SECRET = "whsec_attacker_forgery_not_the_real_one";

const stripe = new Stripe(ENV_RAW.STRIPE_SECRET_KEY);
const sign = (payload: string, secret = ENV_RAW.STRIPE_WEBHOOK_SECRET) =>
  stripe.webhooks.generateTestHeaderString({ payload, secret });

function sessionCompleted(householdId: string, over: Record<string, unknown> = {}) {
  return JSON.stringify({
    id: `evt_${randomBytes(4).toString("hex")}`,
    object: "event",
    type: "checkout.session.completed",
    data: {
      object: {
        object: "checkout.session",
        id: "cs_test_loop",
        mode: "subscription",
        payment_status: "paid",
        client_reference_id: householdId,
        customer: "cus_test_loop",
        subscription: "sub_test_loop",
        metadata: { household_id: householdId, kind: "household_plan" },
        ...over,
      },
    },
  });
}

function subscriptionDeleted(householdId: string | null) {
  return JSON.stringify({
    id: `evt_${randomBytes(4).toString("hex")}`,
    object: "event",
    type: "customer.subscription.deleted",
    data: {
      object: {
        object: "subscription",
        id: "sub_test_loop",
        ...(householdId ? { metadata: { household_id: householdId } } : {}),
      },
    },
  });
}

describe.skipIf(!hasDb)("billing webhook (live DB)", () => {
  let db: Db;
  let hhId: string;
  const created: string[] = [];

  async function tierOf(id: string) {
    const [row] = await db
      .select({ tier: household.tier, customerId: household.stripeCustomerId })
      .from(household)
      .where(eq(household.id, id));
    return row;
  }

  beforeAll(async () => {
    db = openDb().db;
    const [hh] = await db
      .insert(household)
      .values({ name: `billing-loop-${randomBytes(4).toString("hex")}`, timezone: "UTC" })
      .returning();
    hhId = hh!.id;
    created.push(hhId);
  });

  afterAll(async () => {
    for (const id of created) await eraseHousehold(db, id);
  });

  it("a paid test checkout flips the tier AND stores the customer id", async () => {
    const raw = sessionCompleted(hhId);
    const out = await handleStripeWebhook(db, {
      rawBody: raw,
      signatureHeader: sign(raw),
      env: ENV,
      verifier: stripe,
    });
    expect(out).toMatchObject({ event: "checkout.session.completed", action: "tier_household" });
    expect(await tierOf(hhId)).toMatchObject({ tier: "household", customerId: "cus_test_loop" });
  });

  it("an unpaid / non-subscription session changes NOTHING", async () => {
    const raw = sessionCompleted(hhId, { payment_status: "unpaid", mode: "payment" });
    const out = await handleStripeWebhook(db, { rawBody: raw, signatureHeader: sign(raw), env: ENV, verifier: stripe });
    expect(out.action).toBe("ignored");
    expect(await tierOf(hhId)).toMatchObject({ tier: "household" }); // untouched by the bad event
  });

  it("a subscription deletion flips back to free (metadata is the reference)", async () => {
    const raw = subscriptionDeleted(hhId);
    const out = await handleStripeWebhook(db, { rawBody: raw, signatureHeader: sign(raw), env: ENV, verifier: stripe });
    expect(out).toMatchObject({ event: "customer.subscription.deleted", action: "tier_free" });
    expect(await tierOf(hhId)).toMatchObject({ tier: "free" });
  });

  it("forgery and absence of a signature are rejected without touching state", async () => {
    // flip back to household first so a silent write would be VISIBLE:
    await db.update(household).set({ tier: "household" }).where(eq(household.id, hhId));
    const raw = subscriptionDeleted(hhId);
    for (const [sig, code] of [
      [sign(raw, WRONG_SECRET), "bad_signature"],
      ["t=1,v1=deadbeef", "bad_signature"],
      [null, "bad_signature"],
    ] as const) {
      await expect(
        handleStripeWebhook(db, { rawBody: raw, signatureHeader: sig, env: ENV, verifier: stripe }),
      ).rejects.toMatchObject({ code });
    }
    expect((await tierOf(hhId))!.tier).toBe("household"); // every rejection wrote nothing
    await db.update(household).set({ tier: "free" }).where(eq(household.id, hhId)); // reset for the next case
  });

  it("events whose household no longer exists are ignored, never resurrected", async () => {
    const raw = sessionCompleted("00000000-0000-4000-8000-000000000000");
    const out = await handleStripeWebhook(db, { rawBody: raw, signatureHeader: sign(raw), env: ENV, verifier: stripe });
    expect(out.action).toBe("ignored");
  });

  it("unknown event types are 200-ignored (a non-200 means infinite Stripe retries)", async () => {
    const raw = JSON.stringify({
      id: "evt_x",
      object: "event",
      type: "customer.created",
      data: { object: { object: "customer", id: "cus_x" } },
    });
    const out = await handleStripeWebhook(db, { rawBody: raw, signatureHeader: sign(raw), env: ENV, verifier: stripe });
    expect(out).toEqual({ event: "customer.created", action: "ignored" });
  });

  it("flag off and live keys refuse BEFORE any DB work", async () => {
    const raw = sessionCompleted(hhId);
    await expect(
      handleStripeWebhook(db, { rawBody: raw, signatureHeader: sign(raw), env: OFF_ENV, verifier: stripe }),
    ).rejects.toBeInstanceOf(BillingError);
    await expect(
      handleStripeWebhook(db, {
        rawBody: raw,
        signatureHeader: sign(raw),
        env: LIVE_ENV,
        verifier: stripe,
      }),
    ).rejects.toMatchObject({ code: "billing_live_keys_not_approved" });
    expect(await tierOf(hhId)).toMatchObject({ tier: "free" });
  });
});
