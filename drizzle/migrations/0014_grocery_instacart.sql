-- 0014_grocery_instacart — R4 (WP-5.3 / IC01): the grocery list carries the
-- Instacart HANDOFF, not an order. The app never places orders (PRD 5.5):
-- the User approves a handoff card, and the mock link is stored here so the
-- Groceries tab can show what was sent and when. instacart_version binds the
-- handoff to the exact list version the approval covered (PRD 5.5 AC "the
-- tool cannot run without an approval record for that list version").
-- Nullable on purpose: every pre-existing list has never been sent.

ALTER TABLE "grocery_list" ADD COLUMN "instacart_url" text;--> statement-breakpoint
ALTER TABLE "grocery_list" ADD COLUMN "instacart_sent_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "grocery_list" ADD COLUMN "instacart_version" integer;
