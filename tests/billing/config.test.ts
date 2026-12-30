/**
 * WP-7.2 (R6 slice F2) — the billing config gate as AC:
 *  - flag default-off; anything but "1" fails closed;
 *  - the TEST-MODE-ONLY rule is CODE (sk_live_ refused even with the flag on)
 *    so the owner's deferred §13.3 live-billing decision cannot be overtaken
 *    by someone pasting a live key into Vercel;
 *  - refusal responses name the missing VARIABLES, never their VALUES;
 *  - gate order flag -> live -> presence is stable.
 */
import { describe, expect, it } from "vitest";
import {
  BillingError,
  billingConfigView,
  billingEnabled,
  billingStatusFor,
  requireCheckoutConfig,
  requireWebhookConfig,
} from "../../src/lib/billing/config";

/** ProcessEnv declares NODE_ENV as required in this TS/node version; the gate
 *  never reads it, so tests build env shards with this cast. */
const E = (o: Record<string, string | undefined>) => o as NodeJS.ProcessEnv;

const ON = E({ FEATURE_BILLING: "1" });
const TEST_KEY = "sk_test_local_config_gate_not_real";
const FULL = E({
  FEATURE_BILLING: "1",
  STRIPE_SECRET_KEY: TEST_KEY,
  STRIPE_WEBHOOK_SECRET: "whsec_local_config_gate_not_real",
  STRIPE_PRICE_HOUSEHOLD: "price_local_test",
});

describe("billingEnabled", () => {
  it("is OFF by default and for anything but the literal 1", () => {
    expect(billingEnabled(E({}))).toBe(false);
    expect(billingEnabled(E({ FEATURE_BILLING: "0" }))).toBe(false);
    expect(billingEnabled(E({ FEATURE_BILLING: "true" }))).toBe(false);
    expect(billingEnabled(FULL)).toBe(true);
  });
});

describe("requireCheckoutConfig / requireWebhookConfig", () => {
  it("flag off wins over everything else", () => {
    const off = E({ STRIPE_SECRET_KEY: "sk_live_paste_me_anyway" });
    expect(() => requireCheckoutConfig(off)).toThrowError(BillingError);
    try {
      requireCheckoutConfig(off);
    } catch (e) {
      expect((e as BillingError).code).toBe("billing_disabled");
    }
  });

  it("refuses a LIVE secret key even with the flag on (test-mode-only rule)", () => {
    for (const fn of [requireCheckoutConfig, requireWebhookConfig]) {
      const live = E({ ...FULL, STRIPE_SECRET_KEY: "sk_live_never_without_owner_decision" });
      expect(() => fn(live)).toThrow(BillingError);
      try {
        fn(live);
      } catch (e) {
        expect((e as BillingError).code).toBe("billing_live_keys_not_approved");
      }
    }
  });

  it("lists missing variable NAMES only", () => {
    try {
      requireCheckoutConfig(E({ ...ON, STRIPE_SECRET_KEY: TEST_KEY }));
      expect.unreachable();
    } catch (e) {
      const err = e as BillingError;
      expect(err.code).toBe("billing_not_configured");
      expect(err.missing).toEqual(["STRIPE_PRICE_HOUSEHOLD"]);
      expect(JSON.stringify(err.missing)).not.toContain(TEST_KEY);
    }
    try {
      requireWebhookConfig(E({ ...ON, STRIPE_SECRET_KEY: TEST_KEY, STRIPE_PRICE_HOUSEHOLD: "price_x" }));
      expect.unreachable();
    } catch (e) {
      const err = e as BillingError;
      expect(err.missing).toEqual(["STRIPE_WEBHOOK_SECRET"]);
    }
  });
});

describe("billingConfigView (status surface)", () => {
  it("names and booleans only — no env value ever appears", () => {
    const view = billingConfigView({ ...FULL, STRIPE_WEBHOOK_SECRET: "whsec_leak_canary" });
    expect(view).toEqual({ enabled: true, liveKeysBlocked: false, configured: true, missing: [] });
    expect(JSON.stringify(view)).not.toContain("whsec_leak_canary");
    expect(JSON.stringify(view)).not.toContain(TEST_KEY);
    expect(JSON.stringify(view)).not.toContain("price_local_test");
  });

  it("a live key is BLOCKED, not missing", () => {
    const view = billingConfigView(E({ ...ON, STRIPE_SECRET_KEY: "sk_live_x", STRIPE_WEBHOOK_SECRET: "whsec_x", STRIPE_PRICE_HOUSEHOLD: "price_x" }));
    expect(view).toEqual({ enabled: true, liveKeysBlocked: true, configured: false, missing: [] });
  });

  it("flag off + everything unset still names every required variable", () => {
    const view = billingConfigView(E({}));
    expect(view.enabled).toBe(false);
    expect(view.configured).toBe(false);
    expect(view.missing.sort()).toEqual(
      ["STRIPE_PRICE_HOUSEHOLD", "STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET"],
    );
  });
});

describe("billingStatusFor", () => {
  it("fails CLOSED: config problems are 503, never 200/401", () => {
    expect(billingStatusFor("billing_disabled")).toBe(503);
    expect(billingStatusFor("billing_not_configured")).toBe(503);
    expect(billingStatusFor("billing_live_keys_not_approved")).toBe(503);
    expect(billingStatusFor("bad_signature")).toBe(400);
    expect(billingStatusFor("already_subscribed")).toBe(409);
    expect(billingStatusFor("household_not_found")).toBe(404);
    expect(billingStatusFor("billing_upstream")).toBe(502);
    expect(billingStatusFor("billing_no_url")).toBe(502);
  });
});
