-- 0017_stripe_customer — R6 slice F2 (WP-7.2, PRD M7 billing): the Stripe
-- test-mode billing stub gets the one column the loop needs. A household that
-- completes a TEST-mode Checkout keeps the Stripe customer id so a later
-- checkout re-attaches to the same customer instead of orphaning one; the
-- tier flip itself rides the existing household.tier column. Nullable, and it
-- dies with the row through PV03 (it lives ON the household row — no cache,
-- so household erasure cannot leave billing identity behind, per the M6 rule
-- that in-memory household state is outside PV03's reach).
ALTER TABLE "household" ADD COLUMN "stripe_customer_id" text;
