-- 0013_ag06_settings — R3 slice C2 (WP-4.10 / AG06): one settings row per
-- household for the autonomy page. Absent row = every PRD default, so no
-- backfill is needed (the service synthesizes defaults). ask_first_tools can
-- only ever hold manifest-A names (PRD 7.2: tools move DOWN only, A -> P);
-- that is validated in the service layer, not by a DB enum, because the tool
-- set grows with each milestone (schedule_nudge is A today, WP-6.2 ships its
-- engine). The pause switch itself is household.agent_paused from WP-0.2.
-- quiet_hours/nudge_cap columns land here because AG06 names ONE settings
-- page; WP-6.2 (R5) enforces them when the nudge engine exists.

CREATE TABLE "household_agent_settings" (
  "household_id" uuid PRIMARY KEY NOT NULL,
  "ask_first_tools" text[] DEFAULT '{}'::text[] NOT NULL,
  "weekly_run_weekday" integer DEFAULT 0 NOT NULL,
  "weekly_run_hour" integer DEFAULT 9 NOT NULL,
  "quiet_start_minute" integer DEFAULT 1260 NOT NULL,
  "quiet_end_minute" integer DEFAULT 420 NOT NULL,
  "nudge_cap_per_day" integer DEFAULT 2 NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "household_agent_settings_household_id_household_id_fk" FOREIGN KEY ("household_id") REFERENCES "public"."household"("id") ON DELETE cascade ON UPDATE no action,
  CONSTRAINT "household_agent_settings_weekday_check" CHECK ("weekly_run_weekday" >= 0 AND "weekly_run_weekday" <= 6),
  CONSTRAINT "household_agent_settings_hour_check" CHECK ("weekly_run_hour" >= 0 AND "weekly_run_hour" <= 23),
  CONSTRAINT "household_agent_settings_quiet_start_check" CHECK ("quiet_start_minute" >= 0 AND "quiet_start_minute" <= 1440),
  CONSTRAINT "household_agent_settings_quiet_end_check" CHECK ("quiet_end_minute" >= 0 AND "quiet_end_minute" <= 1440),
  CONSTRAINT "household_agent_settings_cap_check" CHECK ("nudge_cap_per_day" >= 0 AND "nudge_cap_per_day" <= 24)
);
