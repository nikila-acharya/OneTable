# OneTable — 48h Sprint Plan (owner deadline was 2026-11-25 + 10d → 2026-12-05)

> **SUPERSEDED 2026-12-11 by `docs/SPRINT-2W.md`** (owner: wrap up within 2 weeks,
> deadline 2026-12-24). This file remains the append-only progress log for
> S1–S6; from S7 onward, log progress in SPRINT-2W.md. Drive loop and rules
> below still apply verbatim.

Reality: no commits landed 11-25 → 12-03 (lost window, no scheduler existed). This file +
the `onetable` kanban board + a twice-daily Hermes cron job are the durable plan. Every
session (this one or the cron's) does the same loop:

1. `git fetch` — if origin/main moved since the last line of §Progress, another assistant
   drove: read their commits, verify through CI, do NOT redo their scope.
2. Take the highest unclaimed §Sprint item, branch `build/<wp-slug>` from main, build with
   tests-as-AC, pass local gates (`npm run lint` 0 errors; `node node_modules/typescript/bin/tsc
   --noEmit`; full `npx vitest run` — background it; `npm run build`).
3. PR → watch `gh pr checks` → squash-merge → `gh run list --workflow Deploy` until green.
4. Append one line to §Progress (commit, PR, evidence) and update the board card (--result).

Non-negotiable repo rules: PRD.md source of truth; never touch PRD §6/§7; stop at §13.3
owner gates (never fabricate RD/lawyer/billing approvals); never echo secrets; schema
changes = schema.ts + committed migration + journal, never rewrite an applied migration.

## Sprint scope (achievable by 2026-12-05, ordered — do not reorder)

- S1 WP-3.6 backend: `draft_plan` / `propose_swap` / slot·day·week regenerate as lib+tools
  with action-log + approval integration; tests on real rows. (`src/lib/planning/*`)
- S2 WP-3.6 UI: Plan tab (week grid, member badges, locked chips), swap-sheet with 3
  alternates, approve/edit/decline flow; axe AA; Playwright snapshots on ubuntu.
- S3 WP-3.1 rule engine: YAML rule set loader + rule-set versioning + `plan_rule_check`
  writes (bands/floors currently hardcoded in planner move into rules/*.yaml with provenance).
- S4 WP-3.7 safety suite: property-based, ≥1,000 seeded generations per guardrail
  (allergen exclusion, under-18 maintenance-only, slot time caps, attendance).
- S5 WP-5.1/5.2 grocery list: ingredient merge + unit normalization + aisle grouping from the
  approved week; pantry ticks; print/copy/phone views; `draft_grocery_list` tool.
- S6 WP-6.1 check-off: UI + chat check-off, reflow remainder of day, cook-mode-lite (RX01:
  step view + timers + servings scaling) closing WP-3.8.
- S7 Regression + demo: full e2e pass, prod deploy green, demo-week walkthrough doc.

## OUT of this window (needs owner inputs or is honestly bigger than 48h)
- M4 chat UI + evals + Gate AG (owner must run a chat-only week), Gate B RD review of rule
  set/energy floors (data ships in S3 with `reviewed: false` per WP-3.3 — RD signs later),
  Instacart real key, Stripe live billing, privacy lawyer (Gate C), sample-week, analytics,
  120-recipe starter expansion, WP-2.7 ADR-015 sign-off, YouTube reader flag.
  These stay in STATUS §Blocked — the cron must NOT silently start them.

## Progress log (append-only, one line per merged PR)
- 2026-12-03 a8a9017 base: #64 aliases + #65 FDC hardening + #66 RD flip all live in prod.
- 2026-12-03 8041be7 S1 DONE (PR #68, CI 5/5): slot-actions backend — alternates/swap/lock/regenerate/undo + /api/plans/current; 6 live-DB AC. Board t_8d16ed72 complete. Next: S2 (Plan tab UI, t_68afdbdb — now the only ready card).
- 2026-12-03 21fb9b7 S2 DONE (PR #70, driven+merged by co-agent 16:44 EST; cron verified branch CI + main CI/Deploy green): /plan Plan tab — week grid, swap sheet with pool-safe alternates, lock/reroll/new week/approve/undo, 6 RTL AC + jest-axe; Playwright /plan snapshot deferred to S7. Board t_68afdbdb complete. Next: S3 rule engine (t_a6fb9463) — co-agent LIVE on it (main-tree WIP, mtimes advancing 17:05 EST); cron stands down, verifies their PR via CI, does not double-build.
- 2026-12-03 3bbdf91 S3 DONE (PR #72, co-agent authored+merged 17:27 EST; cron verified 5/5 CI incl live-DB vitest + Playwright, Deploy run success): rules/planner_rules.yaml = planner truth — 8 cited rules, content-hash versioned fail-closed loader, bands/floors consumed via bandsFromSet(), plan_rule_check on every plan write, SG02 enforced:false, reviewed_by null pending Gate B. Board t_a6fb9463 complete. Next: S4 property-based safety suite (t_159719fb — now the only ready card).
- 2026-12-04 145bc70 S4 DONE (PR #74, cron-driven; CI 5/5 incl live-DB + Playwright, Deploy green): tests/safety 8 property tests, ≥1,000 seeded generations per guardrail — allergen hard exclusion (planner+agent union+swap guard+ADR-120 vocabulary), SG02 no-deficit target (1k households), attendance never relaxes exclusion; NEW declared rule ST-slot-time-cap enforced:false (time caps NOT yet enforced — tripwire pin, Gate B sees it). MealPlannerAgent.getPlanOptions() audit accessor. Board t_159719fb complete. Next: S5 grocery list (t_37532c33 — now the only ready card).
- 2026-12-04 1adc91d S5 DONE (PR #76, cron-driven; CI 5/5 incl live-DB + Playwright, Deploy green): GL01 grocery list from the ACCEPTED week only — src/lib/grocery merge engine (safe unit conversion, top-of-range, servings scaling, 8 PRD aisles, order-independent), service with per-draft versions + pantry-tick carry + A-level draft_grocery_list action (grocery_list undo payload wired into revertSlotAction), /groceries tab (aisles, user-only ticks, Copy/Print/phone views, jest-axe), /api/grocery/{current,draft,tick}, API-REFERENCE updated. 24 new tests (12 pure + 6 live-DB + 6 RTL). Board t_37532c33 complete. Next: S6 check-off + cook-mode-lite (t_ca3fd2e6 — now the only ready card).
- 2026-12-04 498dcbb S6 DONE (PR #78, cron-driven; prior co-agent claim on the card was dead — lock expired 10:47, empty scratch workspace, no push — reclaimed, CI 5/5 incl 93/93 live-DB files + Playwright, Deploy verified): MP02 check-off in src/lib/tracking/outcome.ts — setSlotOutcome (cooked/skipped/eaten out; DB slot_outcome enum pre-existed, NO migration) A-level with slot_outcome/slot_outcomes undo wired through revertSlotAction, one-tap dinner + bulk breakfast/lunch/snack per day, neutral copy pinned by no-lecture tests; chat check-off = deterministic parse in /api/agents/chat BEFORE the mock Coordinator (no LLM write path, unnamed meals fall through); a skip DRAFTS the rest-of-day reflow as a PENDING approval (pool-safe ADR-120 draws, never over locks, week untouched) applied only via NEW POST /api/approvals/[id]/apply — approve-gated, double-apply refused, one undoable slot_recipes action. RX01 cook-mode-lite closes WP-3.8: getRecipeDetail returns structured method (+timer_seconds), scalable ingredients, yield, per-serving nutrition; recipe screen gains servings stepper (free-text lines verbatim) and step view with client timers; wake-lock/grocery hand-off stay WP-5.4. record_meal_outcome tool enum fixed to DB vocabulary ('modified' never existed). 43 new tests (6 live-DB, 17 pure, 10 route-mapping, 10 RTL incl axe); API-REFERENCE route-index guard updated. Board t_ca3fd2e6 complete. Next: S7 regression + prod demo walkthrough (t_2506f9f8 — the only ready card).
