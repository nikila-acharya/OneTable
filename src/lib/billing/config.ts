/**
 * WP-7.2 (M7) — the billing config gate. TEST MODE ONLY, enforced here in
 * code, not in a comment: until the owner makes the deferred §13.3 decision
 * (plan of record: "Stripe live keys (owner, after test-mode passes)"),
 * any live secret key (`sk_live_…`) switches the whole surface OFF with
 * `billing_live_keys_not_approved`. That is stronger than a README warning —
 * a live key pasted into Vercel without the decision cannot start charging,
 * and a test pins it.
 *
 * Env names (this WP adds them to the §10.4 contract; documented in
 * .env.example and docs/API-REFERENCE.md — never invent variants):
 *   FEATURE_BILLING        "1" = on. Anything else (incl. unset) = off.
 *   STRIPE_SECRET_KEY      Stripe secret. Must be `sk_test_`. `sk_live_` = refused.
 *   STRIPE_WEBHOOK_SECRET  `whsec_…` signing secret for /api/billing/webhook.
 *   STRIPE_PRICE_HOUSEHOLD the recurring Price id (`price_…`) for the household plan.
 *
 * Failure codes are stable API identifiers (same rule as TierLimitError.code).
 * Missing-variable RESPONSES name the variables, never their values.
 */

export const BILLING_FLAG = "FEATURE_BILLING";
export const BILLING_ENV_NAMES = [
  "STRIPE_SECRET_KEY",
  "STRIPE_WEBHOOK_SECRET",
  "STRIPE_PRICE_HOUSEHOLD",
] as const;

export type BillingConfigErrorCode =
  | "billing_disabled"
  | "billing_not_configured"
  | "billing_live_keys_not_approved";

export type BillingErrorCode =
  | BillingConfigErrorCode
  | "household_not_found"
  | "already_subscribed"
  | "bad_signature"
  | "billing_upstream"
  | "billing_no_url";

export class BillingError extends Error {
  readonly code: BillingErrorCode;
  readonly missing: readonly string[];
  constructor(code: BillingErrorCode, missing: readonly string[] = []) {
    super(code);
    this.name = "BillingError";
    this.code = code;
    // Names only. A secret value must never ride an error, a log, or a body.
    this.missing = missing;
  }
}

/** HTTP mapping in ONE place so the three billing routes cannot disagree
 *  (repo precedent, /api/cron/*: a feature that is off/unconfigured fails
 *  closed with 503, never with a permissive 200 or a confusing 401). */
export function billingStatusFor(code: BillingErrorCode): number {
  switch (code) {
    case "billing_disabled":
    case "billing_not_configured":
    case "billing_live_keys_not_approved":
      return 503;
    case "bad_signature":
      return 400;
    case "already_subscribed":
      return 409;
    case "household_not_found":
      return 404;
    case "billing_upstream":
    case "billing_no_url":
      return 502;
  }
}

export function billingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[BILLING_FLAG] === "1";
}

function isLiveKey(key: string | undefined): boolean {
  return Boolean(key && key.startsWith("sk_live_"));
}

/** Ordered gate every billing entry point runs first: flag → live-key block →
 *  presence. Unset/anything-but-"1" fails closed with `billing_disabled`. */
function gate(env: NodeJS.ProcessEnv): { secretKey: string } {
  if (!billingEnabled(env)) throw new BillingError("billing_disabled");
  const secretKey = env.STRIPE_SECRET_KEY?.trim();
  if (isLiveKey(secretKey)) {
    // §13.3 owner decision pending — live billing is blocked even with the
    // flag on, so "temporarily testing with the live key" cannot happen.
    throw new BillingError("billing_live_keys_not_approved");
  }
  return { secretKey: secretKey ?? "" };
}

export function requireCheckoutConfig(
  env: NodeJS.ProcessEnv = process.env,
): { secretKey: string; priceId: string } {
  const { secretKey } = gate(env);
  const priceId = env.STRIPE_PRICE_HOUSEHOLD?.trim();
  const missing = [
    ...(secretKey ? [] : ["STRIPE_SECRET_KEY"]),
    ...(priceId ? [] : ["STRIPE_PRICE_HOUSEHOLD"]),
  ];
  if (missing.length) throw new BillingError("billing_not_configured", missing);
  return { secretKey, priceId: priceId! };
}

export function requireWebhookConfig(
  env: NodeJS.ProcessEnv = process.env,
): { secretKey: string; webhookSecret: string } {
  const { secretKey } = gate(env);
  const webhookSecret = env.STRIPE_WEBHOOK_SECRET?.trim();
  const missing = [
    ...(secretKey ? [] : ["STRIPE_SECRET_KEY"]),
    ...(webhookSecret ? [] : ["STRIPE_WEBHOOK_SECRET"]),
  ];
  if (missing.length) throw new BillingError("billing_not_configured", missing);
  return { secretKey, webhookSecret: webhookSecret! };
}

/** What GET /api/billing/status reports for the household: presence booleans
 *  and variable NAMES only — the values themselves never appear here. */
export function billingConfigView(env: NodeJS.ProcessEnv = process.env): {
  enabled: boolean;
  liveKeysBlocked: boolean;
  configured: boolean;
  missing: string[];
} {
  const enabled = billingEnabled(env);
  const secretKey = env.STRIPE_SECRET_KEY?.trim();
  const liveKeysBlocked = isLiveKey(secretKey);
  // A present-but-live key is BLOCKED, not missing — liveKeysBlocked says so;
  // it must not also be reported as absent.
  const missing = [
    ...(secretKey ? [] : ["STRIPE_SECRET_KEY"]),
    ...(env.STRIPE_WEBHOOK_SECRET?.trim() ? [] : ["STRIPE_WEBHOOK_SECRET"]),
    ...(env.STRIPE_PRICE_HOUSEHOLD?.trim() ? [] : ["STRIPE_PRICE_HOUSEHOLD"]),
  ];
  return {
    enabled,
    liveKeysBlocked,
    configured: !(liveKeysBlocked || missing.length > 0),
    missing,
  };
}
