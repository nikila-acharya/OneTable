-- 0015_nudges — R5 (WP-6.2 / AG03): the nudge engine's state columns.
-- PRD 10.3 keeps the table minimal (household, type, scheduled_for, sent_at);
-- these additions make an unattended scan idempotent and auditable:
--   status      pending -> sent|skipped (a stale unsent nudge is SKIPPED,
--               never delivered late — the moment it spoke about has passed)
--   reason      machine-readable why (item/rule/week ids; never health
--               values, NF-P6 — the engine writes this JSON itself)
--   dedupe_key  one row per household-event (NULL allowed; multiple NULLs
--               never collide in a Postgres unique index)
--   created_at  stale-window anchor (NUDGE_STALE_DAYS, nudges.ts)
-- Data-only additive change; every pre-existing row defaults to pending,
-- which the deliver pass treats exactly like a fresh schedule.

CREATE TYPE "nudge_status" AS ENUM ('pending', 'sent', 'skipped');--> statement-breakpoint
ALTER TABLE "nudge" ADD COLUMN "status" "nudge_status" NOT NULL DEFAULT 'pending';--> statement-breakpoint
ALTER TABLE "nudge" ADD COLUMN "reason" text;--> statement-breakpoint
ALTER TABLE "nudge" ADD COLUMN "dedupe_key" text;--> statement-breakpoint
ALTER TABLE "nudge" ADD COLUMN "created_at" timestamp with time zone NOT NULL DEFAULT now();--> statement-breakpoint
CREATE UNIQUE INDEX "nudge_dedupe_ux" ON "nudge" ("dedupe_key");--> statement-breakpoint
CREATE INDEX "nudge_pending_idx" ON "nudge" ("status", "scheduled_for");
