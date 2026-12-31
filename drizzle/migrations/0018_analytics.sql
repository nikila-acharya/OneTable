-- 0018_analytics — R6 slice F3 (WP-7.4, PRD M7): self-hosted, health-free,
-- opt-in analytics (NF-P2). Two changes, both PV03-reachable:
-- 1. household.analytics_opt_in — the switch, OFF by default. Nothing is
--    recorded until the household turns it on, and turning it OFF again
--    deletes every stored event (the toggle route does the DELETE; this
--    column is only the latch).
-- 2. analytics_event — event-level rows only. `props` is written EXCLUSIVELY
--    through sanitizeProps in src/lib/analytics/events.ts, which keeps only
--    whitelisted keys whose values are enum strings, booleans, or bounded
--    numbers. Free text (names, titles, notes, ingredient words — anything a
--    health value could ride) has no representation that survives the
--    sanitizer, so the table cannot accumulate health fields by construction,
--    not by scrubbing. FK cascade = household erasure (PV03) takes every
--    event with the household row; no cache, no side store.
ALTER TABLE "household" ADD COLUMN "analytics_opt_in" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
CREATE TABLE "analytics_event" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"household_id" uuid NOT NULL,
	"event" text NOT NULL,
	"props" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "analytics_event_household_id_household_id_fk" FOREIGN KEY ("household_id") REFERENCES "public"."household"("id") ON DELETE cascade ON UPDATE no action
);
--> statement-breakpoint
CREATE INDEX "analytics_event_household_idx" ON "analytics_event" USING btree ("household_id","event","occurred_at");
--> statement-breakpoint
CREATE INDEX "analytics_event_event_idx" ON "analytics_event" USING btree ("event","occurred_at");
