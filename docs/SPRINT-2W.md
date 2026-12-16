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
  deleted). ~~cron~~ repointed. Outstanding: Gate B sheet due ~12-16 (R2 rule
  values unreviewed), Gate AG chat week 12-19, Gate C packet 12-19.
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
