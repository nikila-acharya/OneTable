/**
 * WP-7.2 — the three billing routes as thin HTTP surfaces: auth FIRST on the
 * session routes, the webhook route trusts ONLY the signature gate (no
 * requireUser there — Stripe has no cookie), BillingError codes map to their
 * documented statuses, `missing` carries variable NAMES, and a GET of the
 * status route can never echo a value of any billing env var (the real
 * config view runs against canary values here).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => ({ householdId: null as string | null }));
const svc = vi.hoisted(() => ({
  checkout: null as ((a: { householdId: string; origin: string }) => Promise<{ url: string; sessionId: string }>) | null,
  webhook: null as ((a: { rawBody: string; signatureHeader: string | null }) => Promise<Record<string, unknown>>) | null,
  budget: { tier: "free", cap: null, used: 0, exceeded: false } as Record<string, unknown> | null,
}));

vi.mock("@/lib/auth", () => {
  class AuthenticationError extends Error {
    readonly status = 401;
  }
  return {
    AuthenticationError,
    requireUser: async () => {
      if (!auth.householdId) throw new AuthenticationError("not signed in");
      return { userId: "u", email: "x@x.invalid", householdId: auth.householdId };
    },
  };
});

vi.mock("@/lib/db", () => ({ getDb: () => ({}) }));

vi.mock("@/lib/billing/checkout", async () => {
  const real = await import("../../../src/lib/billing/checkout");
  return {
    ...real,
    startCheckout: (_db: unknown, args: { householdId: string; origin: string }) => {
      if (!svc.checkout) throw new Error("no checkout stub configured");
      return svc.checkout(args);
    },
  };
});

vi.mock("@/lib/billing/webhook", async () => {
  const real = await import("../../../src/lib/billing/webhook");
  return {
    ...real,
    handleStripeWebhook: (_db: unknown, args: { rawBody: string; signatureHeader: string | null }) => {
      if (!svc.webhook) throw new Error("no webhook stub configured");
      return svc.webhook(args);
    },
  };
});

vi.mock("@/lib/agents/budget", async () => {
  const real = await import("../../../src/lib/agents/budget");
  return {
    ...real,
    householdBudgetState: async () => svc.budget,
  };
});

import { POST as checkoutPOST } from "../../../src/app/api/billing/checkout/route";
import { POST as webhookPOST } from "../../../src/app/api/billing/webhook/route";
import { GET as statusGET } from "../../../src/app/api/billing/status/route";
import { BillingError } from "../../../src/lib/billing/config";

const req = (url: string, init?: RequestInit) => new Request(url, init);

beforeEach(() => {
  auth.householdId = "hh-1";
  svc.checkout = null;
  svc.webhook = null;
  svc.budget = { tier: "free", cap: null, used: 0, exceeded: false };
  process.env.FEATURE_BILLING = "1";
  process.env.STRIPE_SECRET_KEY = "sk_test_route_canary_value";
  process.env.STRIPE_WEBHOOK_SECRET = "whsec_route_canary_value";
  process.env.STRIPE_PRICE_HOUSEHOLD = "price_route_canary";
});
afterEach(() => {
  for (const k of ["FEATURE_BILLING", "STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET", "STRIPE_PRICE_HOUSEHOLD"]) {
    delete process.env[k];
  }
});

describe("POST /api/billing/checkout", () => {
  it("auth comes before everything (401 with no session)", async () => {
    auth.householdId = null;
    let called = false;
    svc.checkout = async () => {
      called = true;
      return { url: "x", sessionId: "y" };
    };
    const res = await checkoutPOST(req("https://app.test/api/billing/checkout", { method: "POST" }));
    expect(res.status).toBe(401);
    expect(called).toBe(false);
  });

  it("passes the session household + request origin, returns {url}", async () => {
    svc.checkout = async (a) => {
      expect(a).toEqual({ householdId: "hh-1", origin: "https://app.test" });
      return { url: "https://checkout.stripe.test/cs_1", sessionId: "cs_1" };
    };
    const res = await checkoutPOST(req("https://app.test/api/billing/checkout", { method: "POST" }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ url: "https://checkout.stripe.test/cs_1", sessionId: "cs_1" });
  });

  it("BillingError codes reach their documented statuses, with names-only 'missing'", async () => {
    svc.checkout = async () => {
      throw new BillingError("billing_not_configured", ["STRIPE_PRICE_HOUSEHOLD"]);
    };
    let res = await checkoutPOST(req("https://app.test/api/billing/checkout", { method: "POST" }));
    expect(res.status).toBe(503);
    let body = await res.json();
    expect(body).toEqual({ error: "billing_not_configured", missing: ["STRIPE_PRICE_HOUSEHOLD"] });

    svc.checkout = async () => {
      throw new BillingError("already_subscribed");
    };
    res = await checkoutPOST(req("https://app.test/api/billing/checkout", { method: "POST" }));
    expect(res.status).toBe(409);
    body = await res.json();
    expect(body).toEqual({ error: "already_subscribed" });
    expect(JSON.stringify(body)).not.toContain("sk_test_route_canary");
  });
});

describe("POST /api/billing/webhook", () => {
  it("has NO session dependency — the signature is the whole auth story", async () => {
    auth.householdId = null; // no signed-in user at all
    svc.webhook = async (a) => {
      expect(a.rawBody).toBe("{}");
      expect(a.signatureHeader).toBe("t=1,v1=x");
      return { event: "ping", action: "ignored" };
    };
    const res = await webhookPOST(
      req("https://app.test/api/billing/webhook", {
        method: "POST",
        headers: { "stripe-signature": "t=1,v1=x" },
        body: "{}",
      }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: true, event: "ping", action: "ignored" });
  });

  it("bad_signature is a 400; config gates are 503", async () => {
    svc.webhook = async () => {
      throw new BillingError("bad_signature");
    };
    let res = await webhookPOST(
      req("https://app.test/api/billing/webhook", { method: "POST", body: "x" }),
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "bad_signature" });

    svc.webhook = async () => {
      throw new BillingError("billing_disabled");
    };
    res = await webhookPOST(
      req("https://app.test/api/billing/webhook", { method: "POST", body: "x" }),
    );
    expect(res.status).toBe(503);
  });
});

describe("GET /api/billing/status", () => {
  it("401 unauthenticated first", async () => {
    auth.householdId = null;
    const res = await statusGET();
    expect(res.status).toBe(401);
  });

  it("reports names+booleans only — the canary values NEVER appear", async () => {
    svc.budget = { tier: "household", cap: 5000, used: 150, exceeded: false };
    const res = await statusGET();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({
      tier: "household",
      billing: { enabled: true, configured: true, liveKeysBlocked: false, missing: [] },
      agentBudget: { cap: 5000, used: 150, exceeded: false },
    });
    const text = JSON.stringify(body);
    expect(text).not.toContain("sk_test_route_canary");
    expect(text).not.toContain("whsec_route_canary");
    expect(text).not.toContain("price_route_canary");
  });

  it("null budget state (household gone) reports null, never a fake zero", async () => {
    svc.budget = null;
    const res = await statusGET();
    const body = await res.json();
    expect(body.agentBudget).toBeNull();
    expect(body.tier).toBeNull();
  });
});
