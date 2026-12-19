-- 0016_activity_tips — R5 slice E2 (WP-6.3 / WP-6.4): make the declared M1
-- activity + tip tables real, and seed the curated clinical tip table (HT01).
--
-- activity_checkin_status gains the PRD EX02 vocabulary (met / partly / not
-- this week). The old template values (done/missed) STAY in the enum — PG
-- cannot drop enum values without a rewrite, no live row uses them, and the
-- two existing fixtures that insert 'done' keep passing untouched.
--
-- activity_goal gains the EX01 band fields. target_sessions stays NOT NULL
-- (M1 shape) and is written as the weekly muscle-strengthening-day count,
-- which is what a "session" is under HHS guidance for adults (0 for bands
-- without a strengthening requirement).
--
-- The tip seed is HT01 clinical copy: quoted word for word by the agent,
-- source shown on the tip (PRD 5.6). Citations mirror
-- rules/activity_guidelines.yaml and the DGA/MyPlate/AAP/ADA pages; the
-- WP-0.3 rule-source CI gate does not scan SQL, so the service pins these
-- shapes instead (tests/activity/service.test.ts).
-- Data-only + additive: nothing pre-existing changes.

ALTER TYPE "activity_checkin_status" ADD VALUE IF NOT EXISTS 'met';--> statement-breakpoint
ALTER TYPE "activity_checkin_status" ADD VALUE IF NOT EXISTS 'partly';--> statement-breakpoint
ALTER TYPE "activity_checkin_status" ADD VALUE IF NOT EXISTS 'not_this_week';--> statement-breakpoint
ALTER TABLE "activity_goal" ADD COLUMN IF NOT EXISTS "age_band" text;--> statement-breakpoint
ALTER TABLE "activity_goal" ADD COLUMN IF NOT EXISTS "minutes_target" integer;--> statement-breakpoint
ALTER TABLE "activity_goal" ADD COLUMN IF NOT EXISTS "strength_days" smallint;--> statement-breakpoint
INSERT INTO "tip" ("text", "source_name", "source_url", "origin") VALUES
  ('Adults should do 150 to 300 minutes a week of moderate activity, like a brisk walk. More activity brings additional benefits.', 'U.S. HHS — Physical Activity Guidelines for Americans, 2nd ed.', 'https://www.physicalactivityguidelines.gov', 'clinical'),
  ('Muscle-strengthening activities on 2 or more days a week count — anything your muscles do against weight or resistance works.', 'U.S. HHS — Physical Activity Guidelines for Americans, 2nd ed.', 'https://www.physicalactivityguidelines.gov', 'clinical'),
  ('Every bit counts: activity of any length adds up toward your weekly total.', 'U.S. HHS — Physical Activity Guidelines for Americans, 2nd ed.', 'https://www.physicalactivityguidelines.gov', 'clinical'),
  ('Being less inactive is good for health — replacing sitting time with activity of any intensity has benefits.', 'U.S. HHS — Physical Activity Guidelines for Americans, 2nd ed.', 'https://www.physicalactivityguidelines.gov', 'clinical'),
  ('Kids and teens (6-17) should be active about 60 minutes every day, most of it aerobic, with vigorous play on at least 3 days.', 'U.S. HHS — Physical Activity Guidelines for Americans, 2nd ed.', 'https://www.physicalactivityguidelines.gov', 'clinical'),
  ('For young children, active play all through the day is how movement happens — there is no minute goal at this age.', 'U.S. HHS — Physical Activity Guidelines (preschool guidance); AAP HealthyChildren', 'https://www.healthychildren.org', 'clinical'),
  ('Vary the veggies — dark green, red and orange, beans and peas, starchy, and others all have a place.', 'USDA — MyPlate (Dietary Guidelines-aligned)', 'https://www.myplate.gov', 'clinical'),
  ('Make half your grains whole grains — oatmeal, brown rice, whole-wheat bread.', 'USDA — MyPlate (Dietary Guidelines-aligned)', 'https://www.myplate.gov', 'clinical'),
  ('Choose water and unsweetened drinks most of the time.', 'Dietary Guidelines for Americans (HHS/USDA)', 'https://www.dietaryguidelines.gov', 'clinical'),
  ('If a member of your household has diabetes, there is no single healthy eating pattern — talk it through with the care team before changing how you plan meals.', 'American Diabetes Association — nutrition guidance', 'https://www.diabetes.org/healthy-living', 'clinical');
