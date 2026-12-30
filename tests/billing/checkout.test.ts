/**
 * WP-7.2 — startCheckout with an INJECTED Stripe client: the session
 * parameters are the contract (household id rides both reference channels so
 * no webhook leg has to guess; an existing test customer is RE-ATTACHED; a
 * second subscription is a 409-class refusal, not a surprise), the URL comes
 * back untouched, and an upstream Stripe failure NEVER forwards its message.
 * Zero network by construction: the fake is the only client these tests
 * hand it, and the production fetch is spied anyway.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BillingError } from "../../src/lib/billing/config";
import { startCheckout, type StripeClient } from "../../src/lib/billing/checkout";

const ENV = {
  FEATURE_BILLING: "1",
  STRIPE_SECRET_KEY: "sk_test_checkout_gate_not_real",
  STRIPE_PRICE_HOUSEHOLD: "price_test_household",
} as unknown as NodeJS.ProcessEnv;
const NO_ENV = {} as NodeJS.ProcessEnv;

function dbWith(row: { tier: string; stripeCustomerId: string | null } | null) {
  return {
    select: () => ({
      from: () => ({ where: () => Promise.resolve(row ? [row] : []) }),
    }),
  } as never;
}

interface Captured {
  params: Record<string, unknown>;
}

function fakeStripe(
  capture: Captured,
  result: { url: string | null; id: string; failWith?: string },
): StripeClient {
  return {
    checkout: {
      sessions: {
        create: async (params: Record<string, unknown>) => {
          capture.params = params;
          if (result.failWith) {
            throw new Error(`${result.failWith} (contains prereq detail: price_test_household)`);
          }
          return { url: result.url, id: result.id };
        },
      },
    },
  } as unknown as StripeClient;
}

let fetchSpy: ReturnType<typeof vi.fn>;
beforeEach(() => {
  fetchSpy = vi.fn(async () => {
    throw new Error("network during a checkout unit test is a defect");
  });
  vi.stubGlobal("fetch", fetchSpy);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("startCheckout", () => {
  it("refuses before touching the client when the flag is off, and the fetch spy proves zero network", async () => {
    const capture: Captured = { params: {} };
    await expect(
      startCheckout(dbWith({ tier: "free", stripeCustomerId: null }), {
        householdId: "hh-1",
        origin: "https://app.example.test",
        env: NO_ENV,
        client: fakeStripe(capture, { url: "x", id: "y" }),
      }),
    ).rejects.toMatchObject({ code: "billing_disabled" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("a household already on the plan is REFUSED, not double-subscribed", async () => {
    const capture: Captured = { params: {} };
    await expect(
      startCheckout(dbWith({ tier: "household", stripeCustomerId: "cus_1" }), {
        householdId: "hh-1",
        origin: "https://app.example.test",
        env: ENV,
        client: fakeStripe(capture, { url: "x", id: "y" }),
      }),
    ).rejects.toMatchObject({ code: "already_subscribed" });
    expect(capture.params).toEqual({}); // never reached the client
  });

  it("missing household row -> household_not_found", async () => {
    const capture: Captured = { params: {} };
    await expect(
      startCheckout(dbWith(null), {
        householdId: "hh-ghost",
        origin: "https://app.example.test",
        env: ENV,
        client: fakeStripe(capture, { url: "x", id: "y" }),
      }),
    ).rejects.toMatchObject({ code: "household_not_found" });
  });

  it("builds the contract session and returns the hosted URL", async () => {
    const capture: Captured = { params: {} };
    const res = await startCheckout(dbWith({ tier: "free", stripeCustomerId: null }), {
      householdId: "11111111-1111-4111-8111-111111111111",
      origin: "https://app.example.test",
      env: ENV,
      client: fakeStripe(capture, { url: "https://checkout.stripe.test/cs_live_ok", id: "cs_live_ok" }),
    });
    expect(res).toEqual({ url: "https://checkout.stripe.test/cs_live_ok", sessionId: "cs_live_ok" });
    expect(capture.params).toMatchObject({
      mode: "subscription",
      line_items: [{ price: "price_test_household", quantity: 1 }],
      client_reference_id: "11111111-1111-4111-8111-111111111111",
      subscription_data: { metadata: { household_id: "11111111-1111-4111-8111-111111111111" } },
      metadata: { household_id: "11111111-1111-4111-8111-111111111111", kind: "household_plan" },
      success_url: "https://app.example.test/settings?billing=success",
      cancel_url: "https://app.example.test/settings?billing=cancelled",
    });
    // No email is sent FROM the server — Stripe's form collects it.
    expect(capture.params).not.toHaveProperty("customer_email");
    // And no prior customer -> no re-attach field.
    expect(capture.params).not.toHaveProperty("customer");
  });

  it("re-attaches a stored test customer instead of orphaning a duplicate", async () => {
    const capture: Captured = { params: {} };
    await startCheckout(dbWith({ tier: "free", stripeCustomerId: "cus_existing" }), {
      householdId: "hh-1",
      origin: "https://app.example.test",
      env: ENV,
      client: fakeStripe(capture, { url: "u", id: "cs_2" }),
    });
    expect(capture.params).toMatchObject({ customer: "cus_existing" });
  });

  it("a session without a URL fails as billing_no_url (never a silent success)", async () => {
    const capture: Captured = { params: {} };
    await expect(
      startCheckout(dbWith({ tier: "free", stripeCustomerId: null }), {
        householdId: "hh-1",
        origin: "https://app.example.test",
        env: ENV,
        client: fakeStripe(capture, { url: null, id: "cs_no" }),
      }),
    ).rejects.toMatchObject({ code: "billing_no_url" });
  });

  it("an upstream Stripe failure keeps its detail PRIVATE (billing_upstream only)", async () => {
    const capture: Captured = { params: {} };
    try {
      await startCheckout(dbWith({ tier: "free", stripeCustomerId: null }), {
        householdId: "hh-1",
        origin: "https://app.example.test",
        env: ENV,
        client: fakeStripe(capture, { url: "unused", id: "cs_up", failWith: "No such price: price_test_household (request id req_42)" }),
      });
      expect.unreachable();
    } catch (e) {
      const err = e as BillingError;
      expect(err).toBeInstanceOf(BillingError);
      expect(err.code).toBe("billing_upstream");
      expect(err.message).toBe("billing_upstream");
      expect(err.message).not.toContain("req_42");
      expect(err.message).not.toContain(ENV.STRIPE_PRICE_HOUSEHOLD);
    }
  });
});
