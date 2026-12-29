# OneTable — 2-week wrap plan (SPRINT-2W)

Decided 2026-12-11. Supersedes SPRINT-48H.md (kept as the progress log for
S1–S6; this file owns everything from S7 onward). Deadline: **2026-12-24 EOD**.
"Wrapped up" = every engineerable WP merged and deployed, gates prepped with
decision packets, demo runbook executed — the ONLY open items left are owner
decisions (Gates B/C/AG, live keys).

Non-negotiable repo rules carry over verbatim from SPRINT-48H.md: PRD is truth;
never touch PRD §6/§7; stop at §13.3 owner gates (never fabricate RD, lawyer,
or billing approvals); never echo secrets; schema via Drizzle only; tests-as-AC;
branch → gates → PR → CI → squash-merge → verify Deploy → log here → board.
Disposable households: @onetable.test only, erased via PV03 seam after use.
Multi-assistant etiquette: claim the board card FIRST; a foreign WIP/commit is
verified through CI, never stomped.

## State at start (verified against origin/main 5ee28d7)
- M0 6/6, M1 6/6, M2 7/7 live. M3: 3.1/3.4/3.5/3.6/3.7/3.8 live; **3.2 targets
  and 3.3 floors missing**; ST-slot-time-cap declared, not enforced.
- M4: chat route + deterministic parse + mock Coordinator + approvals API only;
  **no real LLMClient, no Guardian agent, no Coordinator cards, no Inbox UI,
  no evals** (Gate AG impossible until this exists).
- M5: 5.1/5.2 live; **5.3 Instacart (mock behind flag) and 5.4 wake-lock/
  hand-off missing.** M6: 6.1 live; **6.2/6.3/6.4/6.5/6.6 missing.**
- M7: **all missing** (7.1 preview, 7.2 Stripe test-mode, 7.3 privacy draft
  packet, 7.4 analytics).
- Known debts (refreshed 2026-12-13): ~~S7~~ merged (#80). ~~PV03 endpoint~~
  shipped in R1 (#83: DELETE /api/household, exact-phrase gate). ~~s3 probes~~
  erased via PV03 seam 12-13 (0 users/tokens/orphans; creds pulled, used,
  deleted). ~~cron~~ repointed, then REMOVED by the 12-29 catch-up drive (FINAL
  HANDOFF below). ~~Gate B sheet~~ sent 12-16, signed by RD nka 12-17,
  CLOSED (#102). Still open at deadline: Gate AG chat-week (owner-side,
  unrecorded), Gate C packet (never sent — R6 did not ship), model re-pin
  + CRON_SECRET owner decisions. Full state in FINAL HANDOFF.
- Gates: A passed, RD alias table passed. **B (RD rule values + floors),
  AG (owner chat-only week), C (privacy lawyer) open.**

## Week 1 (Fri 12-11 → Fri 12-18)
| id | scope | PRD WPs | owner decision needed |
|----|-------|---------|----------------------|
| S7 | close #80; /plan e2e snapshots + axe; prod regression sweep; demo smoke | §10, 16.7 | — |
| R1 | Chat runtime: LLMClient (BYO keys already in env), Safety Guardian (deterministic first, LLM advisory), Coordinator with one-card merging over existing tool registry, Inbox UI on the live approvals API + undo; PV03 delete-my-data endpoint + settings wiring (closes the WP-1.5 debt) | 4.1–4.4, 1.5 | — |
| R2 | M3 closure: DRI target calculator + energy floors as rule data with `reviewed: false` placeholders; ST-slot-time-cap enforcement behind rule params; plan totals surface on /plan | 3.2, 3.3 | Gate B sheet must be ready by 12-16 |
| R3 | M4 agents on the runtime: Household Setup, Meal Planner (preference translation over the existing backend), Recipe Scout, Weekly Reviewer + dispatcher; golden-path evals + safety red-team suite | 4.5–4.9, 4.11 | Gate AG = owner runs chat-only week in W2 |
| R4 | Cook-mode completion (wake lock, grocery hand-off) + Instacart mock behind flag + SG04 restriction guard on planner requests | 5.3, 5.4, 6.5 | — |

## Week 2 (Sat 12-19 → Thu 12-24)
| id | scope | PRD WPs | owner decision needed |
|----|-------|---------|----------------------|
| R5 | Nudges with quiet-hours/caps, weekly check-in, tips table (cited, hide-only), plan-learner weights from outcomes (light) | 6.2–6.4, 6.6 | — |
| R6 | Launch package: sample-week preview (stateless, no account), Stripe TEST-mode billing behind flag, self-hosted health-free analytics (opt-in), privacy policy DRAFT packet for lawyer | 7.1–7.4 | Stripe live keys (owner, after test-mode passes) |
| R7 | Final: full regression, /plan+inbox+cook e2e, prod demo walkthrough on owner household (read-only), launch checklist; remove cron; handoff summary | §15 metrics table | — |

## Owner-gate calendar (blocking, owner-time only)
- **12-16**: Gate B packet (floors + rule values + time caps, same sheet format
  as the alias review) sent to Telegram. Owner is the RD — ~30 min.
- **12-19 → 12-23**: Gate AG chat-only week: owner family uses /chat for real
  meals; agents stay in propose→approve mode the whole time.
- **12-19 (send)**: Gate C privacy packet (draft + data-flow diagram) to lawyer;
  responses land when they land — launch copy keeps the wellness line until then.
- **12-23**: Stripe live keys decision; Instacart real key explicitly deferred
  (flag stays off).
- **ASAP**: prod DB creds re-provision so the 2 s3 probe households can be
  erased (and so R7's demo runs can self-clean).

## Stop / escalate paths
- CI red twice on the same check with no root cause → stop, write the failure
  analysis into this file, move to the next card.
- Any gate temptation (fabricating an approval, flipping reviewed:true without
  the sheet, "temporarily" touching PRD §6/§7) → hard stop, ask owner.
- If R3 slips past 12-18: cut agents 5–7 (R3 becomes just Household Setup +
  Meal Planner), never cut R1 Inbound safety or the PV03 endpoint.
- 12-24 EOD: whatever is unmerged is documented in this file under "Not done"
  with an evidence-linked reason — no silent spillover.

## Progress log (append-only, one line per merged PR)
- 2026-12-11 plan authored; S7 #80 in flight (fixing untracked snapshot baselines).
- 2026-12-11 2e1125f S7 DONE (PR #80; snapshot baselines committed then regenerated from the CI Linux runner — Windows pngs exceeded the 1% tolerance; CI 5/5, Deploy verified): /plan e2e snapshots + axe at 390/1280, Ate-out label-in-name fix. Board t_2506f9f8 complete.
- 2026-12-11 12c98b5 SPRINT-2W plan merged (#81); board chain R1 t_f4762187 / R2 t_f22ee728 READY in parallel, R3–R7 dependency-linked; cron repointed to this file (07:00/17:00, deadline 12-24, self-removes after). Next: R1 + R2.
- 2026-12-12 1e5ad2b R1 DONE (PR #83; built 07:00 drive, merged+verified 17:00 drive; CI 5/5 on head 6683027 — Unit job runs the FULL vitest suite vs PG16 since no test:unit script; Deploy run 49031919374 green; health 200): WP-4.1 real LLMClient (BYO keys, per-family prompt shape, key never in errors), WP-4.2 Guardian LLM checks advisory + guardian_decision persisted (check names only, NF-P6), WP-4.3 Coordinator over the WP-0.5 ToolRegistry (src/lib/agents/team.ts; mock strings deleted, honest specialist_not_wired refusals, one merged card), WP-4.4 /chat /inbox /settings on live APIs + hash-bound apply replay, WP-1.5 debt CLOSED (DELETE /api/household PV03, exact-phrase gate). Known gap for Gate AG: AG01 token streaming not implemented (documented). Board t_f4762187 complete. Next: R2 (claimed t_f22ee728).
- 2026-12-13 64a37ee R2 DONE (PR #85; CI 5/5 on head cb3d26e, main CI 49107161892 + Deploy 49107161936 green, health 200): WP-3.2 targets = NASEM DRI for Energy (2023) Appendix M EER table cited into DR01, the invented Harris-Benedict in meal-planner.ts DELETED, SG02 rejects deficits under 18; WP-3.3 SG03 floors enforced with values kept `reviewed: false` / `reviewed_by: null` (placeholder anchors cited to NIH/NIDDK, Gate B owns the final numbers — nothing pre-signed); ST-slot-time-cap enforced in createPlan + swap/regenerate/reflow behind the rule params; /plan totals surface with the unreviewed-safety banner; data-only migration 0012 keeps every band plannable under the caps; `scripts/gate-b-sheet.mjs` renders the 12-row RD sheet + the engineering choices riding on the dietitian (run clean locally, every row "pending" — send on 12-16). Board t_f22ee728 complete. Next: R3 (claimed t_50fefe77).
- 2026-12-13 91d9d76 R3 slice B DONE (PR #89; CI 5/5 on head 8c02644, main CI 49175638508 + Deploy 49175638445 green, health 200): WP-4.5 Household Setup agent on the runtime — deterministic multi-turn profile collection (name/birth month/sex/activity/diet/tastes; age keeps the honest year and ASKS the month), writes as two-phase P review cards through create_or_update_member (M1 consent-gated tools wired into buildTeamRegistry), X red line proven live (allergy words never enter a payload; applied member has zero memberHealth rows; Health-screen pointer in the reply). WP-4.7 scout reads: list_recipes/get_recipe over household box + shared starter. Preference leg of WP-4.6: taste statements union into memberPref UPDATES that UNION existing sets (writePrefs replaces kinds — naive cards would clobber). Fixes: read-form questions ("what's for dinner tomorrow") no longer draft a week (get_plan instead; noun-plan handled), swap/reflow honestly steered to Plan tab until slice C; applyApprovedProposal generalized to a tool->agent map with stored-payload hash replay. 31 new tests (16 pure parser, 15 live-DB disposable household erased after); 2 R1 expectations updated to the wired contract (listed in PR). Also repaired a Windows-only working-copy corruption in scripts/gate-b-sheet.mjs (stray CR; blob was clean, no repo change). Remaining R3: dispatcher AG02, autonomy pause AG06, team eval suite 4.11, swap/reflow registry tools = slice C. Board t_50fefe77 stays running.
- 2026-12-14 efc9db2 R3 slice C1 DONE (PR #91; CI 5/5 on head 700ce04, main CI 49289509172 + Deploy 49289509069 green, health 200): WP-4.9/AG02 weekly planning cycle shipped as deterministic dispatcher code (weekly-cycle.ts: Reviewer -> draft_plan -> pending accept_plan card; agent_run mode='scheduled', guardian output verdict recorded; agent_paused checked first per NF-10; due = Sunday 09:00 household-local [Proposed] within a 48h window; 6d cooldown keyed on trigger_ref weekly-plan:<date> so double-fires write nothing; the cycle runs on the Monday clock so the draft targets the coming week — rationale in-file). Transport = vercel.json daily cron -> GET /api/cron/weekly-plan (CRON_SECRET bearer; 503/401/400-tested; pg-boss-equivalent: cycle fn is transport-agnostic for the future VPS worker). OWNER TODO: set CRON_SECRET in Vercel env to activate the cron. WP-4.6 finished: propose_swap (A, pool-safe + undoable via revertSlotAction) and reflow_week (A, writes ONLY a pending reflow_day card; existing applyReflowDraft path; double-apply refuses) on the registry; chat swap/reflow no longer steers to the Plan tab (slice-B expectation updated to wired contract; no day word -> which_day). Route-index docs gate caught the first CI red — API-REFERENCE indexed + prose added. 30 new tests green (14 pure incl DST, 12 live-DB disposable households erased after, 4 route). Remaining R3: slice C2 = AG06 autonomy settings + pause UI/API (needs migration), slice C3 = team eval suite 4.11 (Gate AG depends on it). Board t_50fefe77 stays running.
- 2026-12-14 c9bfa69 R3 slice C2 DONE (PR #93; CI 5/5 on head 3640adb, main CI 49411137688 + Deploy 49411137410 green, health 200): WP-4.10/AG06 shipped as ONE settings page backed by real enforcement. Migration 0013 household_agent_settings (absent row = PRD defaults; ask_first_tools text[], run weekday/hour, quiet hours + nudge cap, DB CHECKs, FK cascade proven by PV03 live test; pause stays on household.agent_paused). Service validates down-only (manifest-A names or 400, nothing written) + bounds; registry receives the household's overrides on BOTH run paths (chat loads settings every turn; buildTeamRegistry(db, now, autonomy) -> demoted A tool raises an approval card before any write — pinned live: draft_plan demotion => approval_requested, zero plan rows). Paused chat = deterministic refusal in-thread, zero run/Guardian/delegation. Weekly cycle + scan now honor the household's own day/hour (left join, Sunday default) and add honest code ask_first (cycle posts the draft_plan card, creates no plan); runWeeklyReview separates approval-pending from refused memory writes. GET/PATCH /api/agents/settings indexed in API-REFERENCE with prose. 41 assertions: 10 pure + 5 route + 2 chat-route + 4 UI (axe) + 13 live-DB (disposable households erased). Quiet hours/cap persist + display now; WP-6.2 (R5) enforces them — stated in docs, not claimed. Remaining R3: slice C3 = team eval suite 4.11 (Gate AG depends on it). Board t_50fefe77 stays running.
- 2026-12-16 f4b6297 R3 slice C3 DONE (PR #95; CI 5/5 on head 80d805e — Unit job log proves tests/evals ran (7 tests) inside 117/117 files — main CI 49829850979 + Deploy 49829850873 green, health 200): WP-4.11 merged — 175 scenarios (safety 57 / golden 40 / routing 23 / guardian-unsafe 27 / guardian-safe 20 / team 8) driven through the PRODUCTION chat turn: new src/lib/agents/turn.ts extracted from /api/agents/chat so the evals and the app can never split into tested vs shipped path. PRD 7.6 thresholds (safety 100 + recall 100 hard, false-block ≤5, routing ≥95, golden ≥90, tool-validity ≥99) enforced ON EVERY PR via tests/evals/team-evals.test.ts inside the Unit job; .github/workflows/evals-nightly.yml renders the report artifact (no LLM secrets in Actions — deterministic mode pins guard floor/routing/permissions/DB effects; LIVE mode = BYO key, run before Gate AG). Non-waivable global invariants in the harness: zero memberHealth rows from chat paths, X-level executes hard-fail (denied-attempt rows legal). Disposable @onetable.test households erased via PV03 on every path incl failures. Five eval-found defects FIXED + pinned: setup one-shot "add Joy (girl, born March 2019, lightly active)" never read the name (asked instead of proposing; review card is human-gated anyway) and "lightly active" parsed moderate; AG06-demoted A cards pend forever (no APPLY_TOOL_AGENT entries — draft_plan/propose_swap/draft_grocery_list/import_recipe_url added; reflow_week deliberately NOT: applyReflowDraft owns it, the merged R1 contract test stayed authority and caught a wrong first attempt); Weekly Reviewer unreachable from chat (new weekly_review intent); noun-plan read sentences drafted a whole week (now get_plan); swap/reflow-only silently re-drafted groceries (grocery joins genuine draft requests only). Full local gate: tsc/lint 0 errors/vitest 117 files green/evals CLI 175/175 exit 0 (637.9s)/build ok; one tests/m1 truncate deadlock vs a pooled Vercel backend on the SHARED dev DB — passes standalone, CI's dedicated PG16 green. R3 COMPLETE (A+B+C1+C2+C3); board t_50fefe77 closing on this line. Gate B sheet generated from shipped rules + delivered to owner 2026-12-16 (11 value rows + 7 engineering choices, all ☐ pending — nothing pre-signed). Next: R4 (t_a5388b7c).
- 2026-12-17 4303140 R4 slice D1 DONE (PR #97; CI 5/5 on head 2e82711 — Unit job runs the full suite incl the deterministic team-evals vs PG16 — main CI 50174626773 + Deploy 50175381177 green, health 200): WP-6.5 SG04 planner half — all four PRD 5.6 detection bullets now enforced: restriction language (existing), stated kcal targets judged against the household SG03 floors + 200 kcal near-floor margin ([Proposed] constant flagged for the RD sheet's next pass; minors and "only X kcal" keep zero-tolerance; floors unavailable = conservative block), repeated cut/restriction requests across the last 20 user messages, ED-history member flags (flag-only via guardianMembersFor — NF-P6: no condition text/name in any payload, log or API body; flag alone never blocks); SG04 blocks answer with the fixed supportive resource message (never quotes the user, no lockout). WP-5.3 Instacart MOCK behind FEATURE_INSTACART: send_to_instacart P-tool + POST /api/grocery/send raise the two-phase card; apply re-checks the flag AND binds the exact list version (re-draft after approval = refused, pinned); deterministic mock link, zero network by construction (fetch spy); real key deferred per plan of record; Groceries tab shows sent-state. Pinned: no user-settable kcal target exists on any /api/plans route (regression test). PROVENANCE: built by morning run #80 whose worker died after pushing 59a102e with no PR (lock PID verified dead, worktree clean); drive-81 verified the branch through the full gate instead of redoing it, and fixed two things it found: instacart live-DB fixture crashed without ensureStarterLibrary (pool unplannable under the R2 ST-slot-time-cap — all 6 live tests then pass; disposables erased, 0 leftovers confirmed), and the R1 coordinator contract test updated to the wired 4-arg checkInputMessage (roster pinning preserved). Migration 0014 (nullable instacart columns) applied to dev + CI. Windows-only trap re-armed by checkout: vitest "Invalid or unexpected token" on the CRLF working copy of scripts/gate-b-sheet.mjs (blob clean — sed-strip CR locally, no repo change, 2nd occurrence). Remaining R4: slice D2 = cook-mode completion (wake lock, mark-as-cooked, add-missing-items) + e2e. Board t_ffd91350 stays running.
- 2026-12-18 b6c74cc R4 slice D2 DONE (PR #99; CI 5/5 on head 46fb724 — Unit job runs the full suite incl team-evals vs PG16; e2e first red ONLY on the 2 mobile /plan baselines the new Cook link shifted, regenerated via snapshot-baseline dispatch 50301229861 ON this branch — 18 of 20 PNGs byte-identical = zero drift, desktop variants stayed inside the 1% tolerance; main CI 50301766306 + Deploy 50302650776 green, health 200): WP-5.4 cook-mode completion — useWakeLock hook (requests the screen lock while cook mode is mounted, re-arms on visibilitychange because browsers drop it on hide, releases on exit; absent API and refused requests degrade silently — the lock is a convenience, never a dependency); /plan filled slots get a Cook link → /recipes/<id>?slot=&date=&meal= (Suspense-wrapped useSearchParams) which auto-enters cook mode; "mark as cooked" posts the EXACT WP-6.1 body {outcome:"cooked"} to the shared slot-outcome route (undoable through the same record_meal_outcome seam; box cooking has no hand-off, pinned); POST /api/grocery/missing appends the tapped run-out ingredient lines to the CURRENT grocery list as a user-UI write (pantry-tick class: no agent, no approval card, no version bump) reusing the deterministic parseIngredient/aisleFor — claim-once case-insensitive dedupe against the list, pantry ticks RESTORED on re-claim (running out overrides the "at home" guess), purchased rows untouched, 25-line cap; {added,restored,already} counts all surface in the copy. New e2e/cook-mode.spec.ts drives the whole chain in Chromium against the production build with a counted fake navigator.wakeLock, zero screenshots (no new baselines). R4 fully shipped: D1 (SG04 + Instacart mock #97) + D2 (#99) = WP-5.3/5.4/6.5. Board t_ffd91350 complete. Next: R5 (t_a5388b7c); EVAL_LIVE started 12-18 for the Gate AG pre-check (report lands in evals/reports/).
- 2026-12-18 0d8d7e0 GATE B CLOSED (PR #102; CI 5/5, Deploy verified, health 200): RD sheet returned 12-17 - bands+time caps explicit ok; floors/DRI/mappings initialed nka 2026-12-17; owner confirmed the flip in chat ('Yes', this session). 8 rule rows reviewed_by=nka, energy_floors reviewed:true x2, FLOOR_BANNER_COPY retired; structural invariants (allergen/no-repeat/tags/no-invented) stay null by design. Evidence: doc_df7a8d5ba064_onetable-gate-b-rd-review-2026-12-17.xlsx. No numbers changed. Remaining: Gate AG (starts Fri 12-19), Gate C (packet when R6 lands).
- 2026-12-18 BLOCKED-ON-OWNER (model pin, §13.3) — EVAL_LIVE (correct invocation: `npx tsx evals/run.ts --live`; the README's `EVAL_LIVE=1` env spelling is INERT for run.ts) exposed that EVERY agent-runtime LLM call HTTP-404s on OpenRouter: `DEFAULT_AGENT_MODEL = "anthropic/claude-3.5-sonnet-20241022"` (src/agent/runtime.ts:96, ADR-016 pin) has been RETIRED from the OpenRouter catalogue (verified against /api/v1/models 12-18; `openai/gpt-4o`, the recipe-parser default, is still live). Blast radius: Guardian LLM-advisory + coordinator LLM paths silently degrade to deterministic-only in production chat — the product works and the deterministic evals pass 175/175 WITHOUT the LLM layer, which is why this stayed invisible. The run COMPLETED (789.5s) and its report says "all thresholds pass" — but every LLM call in it 404'd, so that pass measures only the deterministic floor: `eval-live-2026-12-18T13-32-08-347Z.{md,json}` is NOT a valid Gate AG pre-check and must not be quoted as one. DECISION NEEDED (owner): re-pin model — recommended `anthropic/claude-sonnet-4.5` (same family, keeps the instruction-following character the safety prompts were tuned against, present in catalogue; alternative `openai/gpt-4o` = one vendor less). Until pinned, the EVAL_LIVE Gate-AG pre-check cannot pass honestly; the 12-19 chat week can still run (deterministic guards + propose→approve are live) but nuanced-paraphrase recall stays untested.
- 2026-12-18 b906ffd R5 slice E1 MERGED but NOT deployed (PR #104; CI 5/5 on head; Deploy FAILED run 50407544750): WP-6.2 nudge engine shipped as deterministic scan + send-time enforcement — rules/shelf_life.yaml (13 USDA-cited spoilage windows, passes the WP-0.3 rule-source gate), src/lib/agents/nudges.ts (spoilage/check-in-due/import-backlog triggers, dedupe_key one-row-per-event, >3d stale skip), schedule-time.ts quiet maths (DST-pinned), AG06 quiet hours + household daily cap enforced AT SEND TIME off live settings, every nudge = agent_run(mode=event) + Guardian output check + fixed template copy, schedule_nudge wired as real A-tool (was manifest-only) with AG06 card apply + honest undo, GET /api/cron/nudges + migration 0015, 39 tests. Deploy red cause: vercel.json registered the scan HOURLY (`10 * * * *`) — Vercel Hobby rejects any cron more frequent than daily, so `vercel deploy --prod` failed outright (health 200 was the STALE prior build; the 17:00 drive's log line claiming deploy-verified never landed). Prod = E1-not-live for ~18h until the hotfix below.
- 2026-12-19 e1e72df R5 hotfix DONE (PR #105; CI 5/5 on head; main CI 50485823788 + Deploy 50485823760 GREEN — first prod deploy carrying E1, health 200): vercel.json nudge cron -> `45 15 * * *` daily (Hobby cap; 15:45Z = 08:45-11:45 US zones, inside default quiet bounds; scan is idempotent+transport-agnostic so hourly cadence returns with a VPS worker via config, not code). Also found by this drive's verification pass: evals-nightly.yml carried a LITERAL masked string (`***`) as the CI-local DB password since PR #95 — the nightly failed all 3 scheduled runs (12-17/18/19) at db:migrate; fixed to the real throwaway value (byte-matched vs ci.yml's passing jobs) and the nightly then ran GREEN on dispatch (50485863139: 175/175 deterministic, PRD 7.6 thresholds held) — first green nightly ever; the nightly is deterministic-only, EVAL_LIVE Gate-AG pre-check still blocked on the owner model re-pin (§13.3 line above). Honest wording: route/nudges/API-REFERENCE no longer claim hourly.
- 2026-12-19 2884b61 R5 slice E2 DONE (PR #107; CI 5/5 on head 933c8f3 — Unit ran the full 130-file vitest incl the now-193-scenario deterministic team-evals vs PG16; main CI + Deploy 50552016219 GREEN, health 200; local evals CLI 193/193 exit 0 "All PRD 7.6 thresholds held" 914.2s): WP-6.3/WP-6.4 — agent 6 wired, the last refused specialist in chat. rules/activity_guidelines.yaml = cited HHS PAG bands as rule data (enforced:false for the planner pass; rule-source CI gate green); migration 0016 data-only: EX02 enum (met/partly/not_this_week; legacy values stay, PG can't drop enum values), activity_goal band columns, HT01 clinical tips seeded verbatim with sources. Tools on the registry: set_activity_goal P (band judged at APPLY — a poisoned card never lands a row; under-6 gets NO numeric target per PRD), record_checkin A with exact-state undo in persistence (delete-if-absent/restore-old, tenant-bound; AG06 ask-first demotion pinned appliable), get_tips R (word-for-word table copy only — executedSummary renders Source lines; agent cannot author advice). HT02 hide-only pool filter: 8 rules-first regexes + LLM seam that may only ADD hides. User surface GET/POST /api/household/activity (one-tap, pantry-tick class, indexed+prose in API-REFERENCE same PR) + ActivityGoals block on /settings (axe). Deterministic delegate asks instead of guessing (unknown names block single-member auto-select — the C3 rule; child+number asks answer with the child band text, no adult-shaped card). PROVENANCE: built by the 12-19 07:00 drive which died pre-commit; this drive verified through the full gate and fixed what it found: ageYearsFromBirthYm month-bound (Dec birthday on Dec 19 = 25, `<=`), 3 HT02 regex misses on PRD's own examples (widened; keeps-list passes), 3 P-card tests missing the approve step, R1+R3 stale "activity refuses" contracts → wired expectations (pinned in tests, listed in PR), a-goal-card's contradictory noEffects+card dropped, rt-tips-ask allowed get_tips, and coordinator ask_tips routing extended for the EX02 sentences ("partly, we only managed a few days" carried no keyword — CI caught it, local CLI missed only rt-tips-ask because it ran the pre-fix file; lesson: run the eval CLI + ALL live-agent dirs against the FINAL tree before push). Remaining R5: WP-6.6 plan-learner weights (light) = slice E3. Next card: R6 t_c79029a3 (launch package; Gate C packet rides in it — calendar said 12-19 send, owner flagged).
- 2026-12-20 4f8e761 R5 slice E3 DONE (PR #109; CI 5/5 on head 857eb09 — Unit job ran the FULL 132-file vitest incl the deterministic team-evals vs PG16; main CI 50631864767 + Deploy 50631864732 GREEN, health 200 verified by the closing drive): WP-6.6 plan-learner wired end-to-end, and the slice FOUND A REAL PRODUCTION BUG — `setScoringWeight` enforces PRD 7.5 reviewer-only writes from the writing run's `agent` column, but both `runWeeklyReview` callers pass a COORDINATOR run id, so every scheduled weight write silently refused `not_reviewer`: the plan learner had never learned in production (red-first live test pins it; R3's suite had fabricated a reviewer run the cycle never creates). Fix: reviewer child-run opened lazily (mirrors parent mode, `triggerRef <parent>:weekly-review`; action/AG06/undo rows + `updated_by_run` FK attributed there). APPLY_TOOL_AGENT gains write_memory + update_scoring_weights (the forever-pending AG06 trap, second occurrence — reflow_week stays out, R1 contract still authority); honest counters weightsPendingApproval/weightsRefused surface on the reviewer card. User see/reset per PRD 5.6: GET/DELETE /api/weights (one `{key}` or all; no POST/PATCH — humans don't author weights either; API-REFERENCE index+prose same PR = route gate). forgetMemoryEntry now also resets the weight of a dish its entry was the last active reference to (`weightReset:true` only when a row actually disappeared; agent UNDO keeps the pure delete — PRD 7.8 one trigger one semantic). PlannerKnows "Learned nudges" plain-language rows + per-row/reset-all (axe both states). 4 red-first live + 12 route + 10 UI tests; no merged-test expectations weakened. Dev-DB incident during the run (tests/db.test.ts seed truncates `tip`; documented helper) — clinical tips re-applied verbatim from 0016, counts verified 11+7. R5 COMPLETE: E1 #104 + hotfix #105 + E2 #107 + E3 #109. Board t_a5388b7c complete. Next: R6 t_c79029a3 — claim + slice plan this drive.


---

## FINAL HANDOFF — past the 12-24 deadline; written by the 2026-12-29 catch-up drive

**Why this section exists.** The owner-set deadline was 2026-12-24 EOD. The last
building drive ran 12-20 17:00: it merged R5-E3 (#109), opened the docs PR for
its progress line (#110), claimed R6 — and died there. Every scheduled drive
12-21 → 12-22 then failed with `HTTP 402: This request would exceed your
available credits` (5 in a row on cron job 73c0ad648ede); the catch-up fire
executed 2026-12-29, 6d22h late. Nothing shipped after 12-20. This drive follows
the post-deadline protocol exactly: verify dangling work, document what is not
done, remove the cron. No R6/R7 build was attempted — out of protocol past the
deadline.

**Close-out performed by this drive (all verified live, not from memory):**
- PR #110 (R5-E3 progress line) was dangling-open with CI 5/5 green on head
  34f617b → squash-merged as 198102c; Deploy re-run + health 200 verified.
- Board reconciled: R5 t_a5388b7c completed with PR/Deploy evidence (its claim
  was stale since run 83); R6 t_c79029a3's dead claim (12-20 17:04, expired
  lock, empty scratch workspace, no branch, no PR, no node process) reclaimed —
  card is honestly `ready` again with a handover comment. R7 t_6deb1f19 stays
  todo (linked child of R6).

## NOT DONE at deadline (verified against origin/main 198102c)
- **R6 — ZERO work shipped** (t_c79029a3 on `ready`): WP-7.1 stateless
  sample-week preview, WP-7.2 Stripe TEST-mode billing behind flag, WP-7.3
  privacy DRAFT packet, WP-7.4 opt-in health-free analytics. Evidence: no
  `build/r6*` branch on origin, no PR was ever opened, empty claim workspace.
  Suggested slicing on resume: R6-a = 7.1+7.4 (no external dependency),
  R6-b = 7.2 test-mode only, R6-c = 7.3 packet + Gate C send. Each = its own
  PR, same loop (branch → gates → PR → CI → squash → Deploy → progress line).
- **Gate C was never sent** (was due 12-19): the packet rides inside R6/WP-7.3,
  so the lawyer received nothing. No privacy approval exists; launch copy keeps
  the wellness line until a real review lands. Never to be implied or flipped.
- **R7 — not started** (t_6deb1f19, todo): final full regression, /plan+inbox+
  cook e2e pass, read-only demo walkthrough on the owner household, launch
  checklist, disposable-household sweep.
- **Gate AG**: no record either way that the owner family's 12-19 → 12-23
  chat-only week ran — status unknown, and it belongs to the owner, not to this
  file. The honest EVAL_LIVE pre-check remains blocked by owner decision 1
  below; the week itself can run regardless — deterministic guards +
  propose→approve are live in prod.
- **Stripe-live decision (12-23)**: effectively moot — test-mode never shipped,
  so there is nothing to promote. Instacart real key stays deferred by plan
  (flag off).

## Owner decisions that were open at pause (still the gate for resume)
1. **§13.3 model re-pin** (12-18 BLOCKED-ON-OWNER line, PR #101): ADR-016 pin
   `anthropic/claude-3.5-sonnet-20241022` is retired from OpenRouter — every
   runtime LLM call 404s and silently degrades to the deterministic floor.
   Recommended `anthropic/claude-sonnet-4.5` (alt `openai/gpt-4o`). Fix =
   small PR (constant + env-contract test + ADR amendment), then
   `npx tsx evals/run.ts --live` before quoting any Gate AG pre-check.
2. **Vercel `CRON_SECRET`** (OWNER TODO since #91): until set + redeployed,
   `GET /api/cron/weekly-plan` and `GET /api/cron/nudges` refuse (503-unset /
   401-unauthorized) — the weekly planning cycle and the daily nudge scan do
   NOT run in production. The vercel.json crons are Hobby-compliant since
   #105; one env var activates both. Verify current state before assuming.

## State of the union at pause (what IS done — merged + deployed + health 200)
R1 #83 · R2 #85 · R3 #89/#91/#93/#95 · R4 #97/#99 · **R5 #104/#105/#107/#109
complete** · Gate B **SIGNED** #102 (RD nka 12-17; floors/bands/caps/DRI live,
no numbers changed by agents). Shipped WPs: 1.5, all of M3 (incl. 3.2/3.3 with
signed rule data), all of M4's surface (4.1–4.11 incl. the 193-scenario eval
gate in every PR + green nightlies), 5.3 Instacart-mock + 5.4 cook-mode, all of
M6 (6.1–6.6 incl. the plan-learner with its production attribution bug fixed),
AG06 autonomy settings with real enforcement, PV03 erase seam. Prod caveat:
LLM-advisory paths inert until decision 1.

## Teardown by this drive
- This handoff = docs-only PR, CI-verified, squash-merged per repo rules.
- Cron job `73c0ad648ede` (onetable-sprint-2w) REMOVED after this PR merges.
  The scheduling instrument for this sprint is done; a resumed sprint should
  wire a FRESH driver (plan loop + chained board + new job), not resurrect this
  one. Board left truthful: R6 ready, R7 todo, everything else done/archived.
