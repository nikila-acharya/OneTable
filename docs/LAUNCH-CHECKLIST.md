# OneTable — Launch Checklist (R7, 2026-12-31)

The single gate list for the owner's go/no-go. App:
https://one-table-gamma.vercel.app (Hobby). Repo truth: `docs/PRD.md`; sprint
truth: `docs/SPRINT-2W.md`. Evidence IDs below are GitHub Actions run ids /
PR numbers, all verifiable on the repo.

## 1. Build-complete state (engineerable work)
- [x] M0–M6 every WP merged + deployed (SPRINT-2W progress log, PRs #80–#111).
- [x] WP-7.1 stateless sample week — `/sample` live (PR #112; prod verified with a real 21-slot week).
- [x] WP-7.2 Stripe TEST-mode billing + per-tier agent budgets, flag-off by default (PR #115, deploy 52849822011).
- [x] WP-7.4 self-hosted opt-in health-free analytics + agent cost view (PR #116, deploy 52968481898; prod routes answer 401 pre-auth as contracted).
- [x] WP-7.3 privacy packet PRE-BUILT as **DRAFT only** (PR #111) — counsel-owned, see gate C.
- [ ] Nothing else open: any unmerged item appears under §6, never silently.

## 2. Gates (owner evidence only — code can never close these)
- [x] Gate A (parser harness) — PASS (WP-2.6, 89.7%, ADR-011 era).
- [x] RD alias table — PASS 2026-11-25 (203 records, migration 0010/0011).
- [x] Gate B (rule values + floors + time caps) — CLOSED 2026-12-18 (PR #102; sheet signed "nka 2026-12-17").
- [ ] Gate AG (chat-only week, owner family) — **starts 2027-01-02, ends 01-08**.
      The week itself is the evidence; nothing may claim "agents approved" before it.
- [ ] Gate C (privacy counsel) — packet forwarded 12-29; `PRIVACY-PACKET.md` stays
      **DRAFT** until a real REVIEWED stamp (name + date). App keeps pre-launch copy.

## 3. Owner decisions still owed (PRD 13.3)
- [ ] Model re-pin: `anthropic/claude-3.5-sonnet-20241022` retired on OpenRouter
      (ADR-016 pin 404s) — LLM-advisory paths degrade to the deterministic floor in
      prod. Recommendation on record: `anthropic/claude-sonnet-4.5`. EVAL_LIVE
      Gate-AG pre-check is BLOCKED until pinned.
- [ ] `CRON_SECRET` set in Vercel env (activates weekly-plan + nudge crons).
- [ ] Stripe: test-mode walkthrough (owner) → live keys or explicit defer.
      Code REFUSES `sk_live_` keys until approved (`billing_live_keys_not_approved`).
- [ ] Instacart real key: explicitly DEFERRED (flag off; mock handoff proven).
- [ ] YouTube reader + ADR-015 terms note (legacy, non-blocking).

## 4. Flags at deploy (prod defaults; all inert unless owner sets keys)
| Flag | Default | When on |
|---|---|---|
| `FEATURE_INSTACART` | off | mock hand-off cards (test-only until key decision) |
| `FEATURE_BILLING` | off | Stripe TEST checkout + webhook; live keys refused by code |
| analytics opt-in | per-household OFF | event ledger records; toggle-off DELETES all rows |
| `AGENT_MONTHLY_TOKEN_BUDGET_FREE/_HOUSEHOLD` | unset = no cap | PRD 10.4 monthly budgets enforced |
| `YOUTUBE_READER_ENABLED` | off | legacy owner decision |

## 5. Data hygiene (prod)
- [x] Disposable households (@onetable.test): **erased and verified 0** by the
      R7 part 2 drive (2026-12-31 17:00) — prod DB after sweep: 0 disposable users,
      0 households holding an @onetable.test user, 0 orphan households,
      **total households = 1** (the owner's real one, untouched). Erased through
      the PV03 service (`src/lib/consent/erase.ts`) — the same seam the app's
      DELETE /api/household uses, not a hand-written SQL path.
- [x] Prod creds: owner re-provisioned `.vercel/.produrl` (Neon; present since
      2026-12-30 10:25, not echoed anywhere). This unblocked both the live demo
      and the erasure sweep.
- [x] Hermes cron drives removed after R7 part 2 (this file's FINAL WEEK chain):
      job `73c0ad648ede` (07:00/17:00 drives) — removed by the same drive once
      this PR's Deploy + health check went green.

## 6. Known-open after build-complete (honest)
- Gate AG + Gate C + the §3 owner decisions above.
- §15 "visit-to-signup rate" untracked by design (NF-P2; stated in the dashboard).
- Card-editing UI absent → §15 "≤3 edits" metric reports "not instrumented".
- Nudge scan is DAILY on Hobby (15:45Z); hourly returns with a VPS worker by config.
- AG01 token streaming not implemented (documented since R1; evals assert whole replies).
- Local dev-DB churn: `ensure-starter-library` truncates `tip` (CI immune, fresh DB);
  a CI-parity seed guard is worth its own card.

## 7. Regression evidence (R7 part 1, 2026-12-31, head 88547a8 / PR #116)
- CI 5/5 on the F3 head (run 52964301379): ESLint · tsc strict · Unit (FULL vitest
  incl. deterministic team-evals vs PG16) · Rule-source + banned-copy (PRD 6.2/6.4) ·
  e2e Playwright + PG16 (all snapshot specs incl. /plan + /sample).
- Deploy 52968481898 green; `/api/health` 200; `/api/household/analytics` and
  `/api/analytics/summary` 401 unauthenticated (contract); `/settings` 200.
- Local full-suite chunks on the final tree all green (src 513; tests/unit 319;
  live-DB dirs 74+184+127+158; roots 50; re-run 11/11), `next build` ok.
- Deterministic evals CLI: **193/193, exit 0, all PRD 7.6 thresholds held** (892.3 s).
- Outstanding for "wrapped up" as of part 1: Gate AG (starts 01-02), Gate C (counsel),
  §3 decisions, R7 part 2 (demo + erase + HANDOFF) — closed the same evening, see §7b.

## 7b. Prod demo walkthrough + erasure evidence (R7 part 2, 2026-12-31 17:00 drive)
- Disposable household end-to-end against https://one-table-gamma.vercel.app on the
  public API surface: signup -> credentials sign-in -> onboarding (3 members, 3
  consents) -> POST /api/plans/first 201 (21 slots) -> alternates -> swap 200 ->
  action undo 200 -> approve (accepted) -> grocery draft 201 (14 items) ->
  tick {ok} -> missing {added:2 — limes+basil verified on the re-read list} ->
  day check-off {changed:2} -> dinner outcome {cooked} -> analytics summary
  {optIn:false, stored rows 0} -> GET /sample 200 + POST /api/sample/week 200
  (real week under the Gate-B ruleSetVersion, floorsReviewed:true) ->
  DELETE /api/household {deleted:true}.
- Honest planner behaviour observed live: the first 7 dinner slots answered 409
  no_alternates — correct under Maya+Leo's stacked peanut+milk exclusions; slot 8
  swapped cleanly. Starter-pool tightness for double-allergy households, not a defect.
- Erasure ran the PV03 service (eraseHousehold) against BOTH databases; prod ended
  at 1 household = the owner's, zero disposable users/rows, analytics_event 0/0
  (§5). A second failed-first-run household from the same demo was caught by the
  same sweep — the @onetable.test filter is what the sweep trusts, not its own ledger.

## 8. Sign-off line (fill at launch decision)
Gates outstanding: ___. Owner decision: ______ date: ___.
