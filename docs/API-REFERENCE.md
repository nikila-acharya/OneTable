# OneTable API Reference

Documents the API surface. The **complete route index** further down is generated
from `src/app/**/route.ts` and kept honest by `tests/unit/docs/route-index.test.ts`;
the prose sections describe a subset in detail. Anything not in that index is not
implemented — including `/api/analytics/*` and `/api/audit/*`, which were
described in an earlier draft of this file but never built.

The library modules behind those names (`src/lib/analytics.ts`,
`src/lib/audit.ts`, `src/lib/monitoring.ts`) were **deleted** rather than left as
unrouted scaffolding — see `docs/decisions/118-remove-dead-m6-observability-scaffolding.md`.
Real analytics belongs to WP-7.4 against the PRD §15 event names, and must be
storage-backed so PV03 erasure reaches it.

## Authentication

Every route below except `GET /api/health`, `GET /api/monitoring/status`,
`POST /api/sample/week` and `POST /api/billing/webhook` calls `requireUser()`
(`/api/billing/webhook` is authenticated by the Stripe signature, not a
session — see its section), which resolves the session cookie to an
`AuthContext`:

```ts
{ userId: string; email: string; householdId: string }
```

The household is taken from the session and **never** from the request body or
query string. That is what keeps one household from reading another's rows: every
query in `src/lib/agents/persistence.ts` puts `householdId` in the `WHERE` clause.

Error responses use this shape (matching the existing M2 routes):

```json
{ "error": "unauthenticated" }
```

| Status | Meaning |
|--------|---------|
| 400 | `invalid_json`, `message_required`, `decision_required` |
| 401 | `unauthenticated` |
| 404 | `not_found` (unknown id, or id is not a UUID) |
| 409 | `already_decided`, `not_reversible` |
| 410 | `undo_window_closed` |
| 500 | `server_error` |

---

## Complete route index

Every handler under `src/app/**/route.ts` (generated from the tree;
`tests/unit/docs/route-index.test.ts` fails if this list drifts). Prose sections
below cover the ones an integrator is most likely to call; the rest are real
routes whose contract is defined by their handler and tests.

| Path | Methods | Documented below |
| --- | --- | --- |
| `/api/actions` | GET | yes |
| `/api/actions/[id]/undo` | POST | yes |
| `/api/agents/chat` | GET, POST | yes |
| `/api/agents/settings` | GET, PATCH | yes |
| `/api/analytics/event` | POST | yes |
| `/api/analytics/summary` | GET | yes |
| `/api/approvals` | GET | yes |
| `/api/approvals/[id]` | POST | yes |
| `/api/auth/[...nextauth]` | (Auth.js catch-all) | no - owned by Auth.js |
| `/api/billing/checkout` | POST | yes |
| `/api/billing/status` | GET | yes |
| `/api/billing/webhook` | POST | yes |
| `/api/consent` | GET, POST | no |
| `/api/cron/nudges` | GET | yes |
| `/api/cron/weekly-plan` | GET | yes |
| `/api/health` | GET | yes |
| `/api/household` | GET, DELETE | yes |
| `/api/household/activity` | GET, POST | yes |
| `/api/household/analytics` | GET, PATCH | yes |
| `/api/insights` | GET | yes |
| `/api/memory` | GET | yes |
| `/api/memory/[id]` | PATCH, DELETE | yes |
| `/api/monitoring/status` | GET | yes |
| `/api/onboarding/complete` | POST | no |
| `/api/onboarding/summary` | GET | no |
| `/api/plans/first` | POST | yes |
| `/api/plans/current` | GET | yes |
| `/api/grocery/current` | GET | yes |
| `/api/grocery/draft` | POST | yes |
| `/api/grocery/missing` | POST | yes |
| `/api/grocery/send` | POST | yes |
| `/api/grocery/tick` | POST | yes |
| `/api/plans/slots/[slotId]/alternates` | POST | yes |
| `/api/plans/slots/[slotId]/swap` | POST | yes |
| `/api/plans/slots/[slotId]/lock` | POST | yes |
| `/api/plans/[planId]/regenerate` | POST | yes |
| `/api/plans/[planId]/approve` | POST | yes |
| `/api/plans/[planId]/checkoff` | POST | yes |
| `/api/plans/slots/[slotId]/outcome` | POST | yes |
| `/api/approvals/[id]/apply` | POST | yes |
| `/api/plans/actions/[actionId]/undo` | POST | yes |
| `/api/recipes/[id]` | GET | no |
| `/api/recipes/[id]/review` | GET, POST | no |
| `/api/recipes/box` | GET | no |
| `/api/recipes/import` | POST | no |
| `/api/recipes/manual` | POST | no |
| `/api/recipes/review` | GET | no |
| `/api/sample/week` | POST | yes |
| `/api/signup` | POST | no |
| `/api/sources` | GET, POST | no |
| `/api/sources/[id]/website` | POST | no |
| `/api/sources/import` | POST | yes |
| `/api/weights` | GET, DELETE | yes |

---

## POST /api/sources/import

Imports the household's **linked** sources in bulk. Optional body `{limit}`
(clamped 1..5). Composes the single-link importer with the post-import
enrichment, so it is the step that turns linked sites into planable recipes:

```json
{
  "imported": [{ "url": "https://example.test/r", "status": "imported", "recipeId": "…",
                 "parseMethod": "markup", "nutrition": "mapped",
                 "allergenFlaggedLines": 2, "dietTags": ["vegetarian"] }],
  "skipped": [{ "url": "http://localhost:5432/x", "status": "skipped",
                "reason": "That link is not a public web page, so it was not fetched." }],
  "alreadyImported": 1,
  "remaining": 3,
  "llmFallbackConfigured": true,
  "nutritionConfigured": true,
  "plannerReady": 1
}
```

- **200** the run completed (individual URLs may be `skipped`, in plain words);
  **401** no session; **409** `no_sources`.
- At most 5 URLs per call, because the fetcher waits 1s between requests per
  domain and honours `crawl-delay`; press again for the rest via `remaining`.
- URLs already stored as recipes are skipped **without a network call**, so
  repeating is cheap and cannot duplicate.
- Each link is re-checked with `checkPublicUrl` at fetch time (SSRF defence in
  depth, see ADR-121) and social hosts are never fetched (ADR-015).
- `nutrition` is `"mapped"` | `"unavailable"` | `"skipped"`. `"skipped"` means no
  `FDC_API_KEY`; such recipes stay excluded from planning as `no_nutrients`.
  Nothing here estimates calories.

## POST /api/plans/first

Drafts the household's plan for the week containing today and persists it.
Session required; **no request body at all** — household, members, health and
candidate recipes are derived server-side, so a caller cannot name a household.

Idempotent per week: a second press returns the existing plan with
`created: false` and HTTP 200, not a second week.

```json
{
  "created": true,
  "planId": "6f0a…",
  "weekStart": "2026-11-16",
  "seed": 1830049772,
  "slots": 21,
  "status": "draft",
  "meals": [{ "date": "2026-11-16", "mealType": "breakfast", "recipeId": "…", "recipeName": "…" }]
}
```

| Case | Status | `error` |
| --- | --- | --- |
| Created | **201** | — |
| This week already planned (nothing written) | **200** | — |
| No session | **401** | `unauthenticated` |
| Household has no members | **409** | `no_members` |
| Nothing edible: no recipes, or every candidate excluded by an unconfirmed allergen, or no nutrition rollup | **409** | `no_recipes` |
| Pool too small or too uniform for a meal band | **409** | `planner_refused` |
| Household declares vegetarian / vegan / pescatarian / halal / kosher | **501** | `pool_blocked` |
| Unexpected | **500** | `server_error` |

The 501 is a deliberate capability gap, not a bug: stored recipes carry no diet
provenance (`recipe` has no diet tags), and guessing suitability from ingredient
strings is the hand-rolled word list the safety rules forbid. Refusing is the
safe answer until intake records tags. See `docs/decisions/119-planner-uses-declared-recipe-pools.md`.

`seed` is derived from `household id + week`, so a retry reproduces the same
week; `plan_slot.shared_recipe_id` always references a real `recipe` row owned by
the household or from the shared starter library.

---

## WP-3.6 plan editing — shared rules (MP02, AG05)

All routes below derive the household from the session; slot/plan/action ids
belonging to another household answer 404, never someone else's week.
Alternates, swaps and regenerations draw only from the household's planable
pool (`loadPlanningContext`): allergen-safe, diet-proven, banded for the slot
(ADR-120/124), so a manual choice cannot cross a safety line (422
`recipe_not_pool_safe`). Locked slots are honoured by every write and survive
regenerate. Swap/lock/regenerate are A-level writes: one transaction mutates
and records the agent_run/agent_action pair with a real undo payload.

## GET /api/plans/current

The household's week as the Plan tab renders it: `{plan: null | {planId,
weekStart, seed, status, slots[]}}` with per-slot recipe title, kcal and
attending member ids.

## POST /api/plans/slots/[slotId]/alternates

Read-only: up to 3 safe swaps (not current, not same-day ADR-124, in-band,
from the pool), deterministic per (plan seed, slot). 409 `no_alternates` when
the pool cannot offer a different dish.

## POST /api/plans/slots/[slotId]/swap

Body `{recipeId}`. 409 `slot_locked` / `already_current`, 422
`recipe_not_pool_safe`, 404 unknown-or-foreign slot. On success:
`{actionId, previousRecipeId}` and an undoable A-level action row.

## POST /api/plans/slots/[slotId]/lock

Body `{locked: boolean}`. Idempotent (no action logged when unchanged), so a
double press from a laggy UI is safe.

## POST /api/plans/[planId]/regenerate

Body `{scope: {kind: "week"|"day"|"meal_type", date?, mealType?}, nonce?}`.
Re-draws unlocked in-scope slots with pool rules and a seed derived from
(plan seed, nonce); returns `{actionId, changed}`; a single undo restores the
whole prior week mapping.

## POST /api/plans/[planId]/approve

Body: none. draft → approved (idempotent, A-level when it changes, undoable).

## Grocery (WP-5.1/5.2)

## GET /api/grocery/current

`{view: null | {listId, planId, weekStart, status, version, groups[{aisle,
items[{id, food, qty, unit, display, aisle, pantrySkip, purchasedAt}]}],
itemCount, shoppingCount}}` — the newest list for the household's most recent
ACCEPTED week, grouped into the eight PRD aisles.

## POST /api/grocery/draft

Body `{planId?}` (default: newest plan). Merges the accepted week's ingredients
(unit-normalized where safe, scaled by who eats, deterministic) into a new
grocery_list version; pantry ticks carry forward. A-level: logs
draft_grocery_list with a `grocery_list` undo payload. 409
`plan_not_accepted`, 404 `no_plan`, 409 `empty_list`. On success 201
`{listId, version, items, actionId}`.

## POST /api/grocery/tick

Body `{itemId, pantrySkip: boolean}`. The user's "already have it" checkbox —
never ticked by an agent (PRD §7). 404 for foreign/unknown items.

## POST /api/grocery/missing

Body `{items: string[]}` — 1–25 raw ingredient lines the cook tapped as run-out
in cook mode (WP-5.4 "add missing items to groceries"). A USER-UI write onto
the household's CURRENT grocery list, like the pantry tick: no agent tool, no
approval card, no version bump. Lines are parsed with the same deterministic
parser as the merge, deduped claim-once per call against the list's existing
foods; a ticked "we have this" row is un-ticked (running out overrides the
guess), a purchased row is left alone. 200
`{listId, version, added, restored, already}`; 400 shape/over-cap; 409
`no_list` (no approved week drafted into a list yet) or `empty_selection`;
401 without a session.

## POST /api/grocery/send

Body `{listId?}` (default: newest list). Raises the WP-5.3 Instacart HANDOFF
approval card through the registry's two-phase P flow for
`{listId, version}` — nothing is sent and NO network call to Instacart ever
happens from this route; the handoff is a deterministic MOCK link built on
apply (real API keys are deferred to the owner). Gated behind
`FEATURE_INSTACART=1`: flag off → 501 `instacart_disabled`, no approval row.
On success 202 `{approvalId, listId, version}`; the Inbox apply then re-checks
the flag AND that the approved version is still the household's current list
(a re-draft invalidates it) and records `{instacartUrl, instacartSentAt,
instacartVersion}` on the list — the app never places an order (PRD §5.5).
404 foreign list, 409 `no_grocery_list`.

## POST /api/plans/actions/[actionId]/undo

Restores the state recorded in the action's undo payload within 7 days
(AG05). Answers `reverted`, 404 `not_found`, 409 `not_reversible` /
`window_closed`. Since WP-6.1 this also reverts check-off marks
(`slot_outcome` / `slot_outcomes`) and applied reflows (`slot_recipes`).

## POST /api/plans/slots/[slotId]/outcome

WP-6.1 meal check-off (MP02). Body `{outcome: "cooked" | "skipped" | "moved"
| "eaten_out"}`. A-level: logs `record_meal_outcome` with a `slot_outcome`
undo payload; re-pressing the same mark logs nothing and returns an empty
`actionId`. `"skipped"` additionally DRAFTS a reflow of the rest of that day
(never touching the week, never proposing over a lock) and returns its
pending approval id. 200 `{actionId, outcome, reflowApprovalId}`; 422
`unknown_outcome`; 404 `not_found` (also for another household's slot).

## POST /api/plans/[planId]/checkoff

WP-6.1 bulk day check-off: body `{date: "YYYY-MM-DD"}` marks that day's
breakfast/lunch/snack slots cooked as ONE undoable action; dinner keeps its
one-tap endpoint, and already-marked slots are left alone. 200
`{actionId, changed}` (`changed: 0` when nothing was unchecked); 404
`not_found`; 422 `date_required`.

## POST /api/approvals/[id]/apply

Executes an ALREADY-APPROVED proposal. Two kinds apply here: reflow drafts
(WP-6.1) and registry proposals such as `accept_plan` raised from chat (R1) or
the setup agent's `create_or_update_member` / `set_attendance` cards (R3) —
the latter replay through the ToolRegistry, which re-checks household match,
status, expiry and the exact payload hash before the handler runs. Reflow
proposals with `tool="reflow_week"` and
`kind="reflow_day"` re-check each slot at write time (newly locked/marked
slots stay), log
`reflow_week_apply` with a `slot_recipes` undo payload, and refuse
double-apply (accept_plan is idempotent by service design). 200
`{actionId, changed, keptLocked}` / `{tool, result}`; 404 `not_found`
(foreign/unknown id); 409 `not_approved` / `already_applied` /
`empty_day`.

## GET /api/cron/nudges

The AG03 event/nudge trigger (R5 slice E1 / WP-6.2). Vercel Cron calls it
once daily (vercel.json; Vercel Hobby caps crons at daily granularity — the
scan is idempotent, so a finer-grained transport later needs no code change);
for every **unpaused** household the scan schedules
due events and delivers pending nudges. Scheduling rules live in
`src/lib/agents/nudges.ts`; quiet hours and the per-day cap come from the
household's live AG06 settings (`household_agent_settings`), evaluated at
SEND time — a nudge lined up before the family changed its quiet hours still
honors the new values. Triggers: spoilage window (purchase date × the cited
`rules/shelf_life.yaml`), weekly activity check-in outstanding (once per
week), import review backlog (once per local day). Every delivered nudge is
an `agent_run` with `mode='event'`, passes the Guardian output check, and
lands as an assistant message in the household's chat thread. Not a
household user endpoint — auth is the Vercel CRON_SECRET bearer convention.

| Status | When |
| --- | --- |
| 200 | scan done: `{ok, households, scheduled, deduped, sent, deferredQuiet, deferredCap, skipped}` (per-household failures count as zeros and retry on the next hour) |
| 401 | missing or wrong bearer token |
| 503 | `cron_not_configured` — CRON_SECRET unset; the endpoint is never open by default |

Idempotent per event: `nudge.dedupe_key` is unique, so a double-fired scan
schedules nothing twice. An unsent nudge older than 3 days is marked
`skipped` — its moment (spoil window, that check-in week) has passed and
late advice is not advice. The meal-skipped/moved AG03 event is NOT here:
it drafts its reflow card at the WP-6.1 check-off seam.

## GET /api/cron/weekly-plan

The AG02 dispatcher trigger (R3 / WP-4.9). Vercel Cron calls it on the schedule
in `vercel.json` (daily); for every unpaused household whose scheduled
occurrence (PRD default Sunday 09:00 household-local, `household.timezone`)
passed within the last 48 hours it runs the weekly planning cycle: Weekly
Reviewer → `draft_plan` (next week) → a pending `accept_plan` card in the
Inbox. Not a household user endpoint — auth is the Vercel CRON_SECRET bearer
convention.

| Status | When |
| --- | --- |
| 200 | scan done: `{ok, due, processed, deferred, results:[{householdId, code, weekStart, approvalId}]}`; codes: `ran` / `already_ran` / `agent_paused` / `planner_refused` / `failed` (one household never starves the rest) |
| 401 | missing or wrong bearer token |
| 503 | `cron_not_configured` — CRON_SECRET unset; the endpoint is never open by default |

The cycle is idempotent: a recent `agent_run` with
`trigger_ref = weekly-plan:<occurrence-date>` reports `already_ran` and writes
nothing, so an accidental double-fire cannot draft twice.

## GET /api/health

Unauthenticated liveness check. Runs `select 1` against Neon.

```json
{ "status": "ok", "db": "ok", "latencyMs": 43 }
```

Returns **503** `{ "status": "degraded", "db": "unreachable" }` when the database
cannot be reached. The driver error is intentionally not echoed — it can contain
the connection host and user.

---

## GET /api/monitoring/status

Operational status for the operator, not for a household. Guarded by a shared
secret instead of a session, so it works when no user is signed in:

```
x-monitoring-token: <MONITORING_TOKEN>
```

The comparison is exact and constant-time (SHA-256 of both sides, then
`timingSafeEqual`), so a prefix of the token does not authenticate.

| Case | Status | Body |
| --- | --- | --- |
| `MONITORING_TOKEN` unset in the environment | **501** | `{ "error": "monitoring_not_configured" }` |
| Header missing or wrong | **401** | `{ "error": "unauthorized" }` |
| Database reachable | **200** | `status: "ok"` |
| Database unreachable | **503** | `status: "degraded"` |

```json
{
  "status": "ok",
  "generatedAt": "2026-11-20T18:04:12.921Z",
  "scope": "instance",
  "scopeNote": "Serverless: figures describe this instance since its last cold start, not the deployment.",
  "uptimeSec": 41,
  "checks": { "database": { "status": "ok", "latencyMs": 14 } },
  "errorReporting": "not_implemented",
  "persistedMetrics": false,
  "alerting": "not_implemented"
}
```

Read the three flags at the bottom as the honest state of observability, not as
future work that is already done:

- **`errorReporting: "not_implemented"`** — errors are logged per request (see
  `serverError()` in `src/lib/api/errors.ts`) but nothing is collected anywhere.
- **`persistedMetrics: false`** — nothing is stored across requests, so there is
  no series and no history.
- **`alerting: "not_implemented"`** — nothing notifies anyone. There is
  deliberately no vendor-key presence block: the code that would have used
  `PAGERDUTY_KEY` / `DATADOG_API_KEY` / `SENTRY_DSN` was removed in ADR-118, so
  setting them does nothing.

No household, member, user or health field appears in this response, and the
token itself is never echoed. See
`src/app/api/monitoring/status/route.ts` for why this reports only facts
knowable inside one request.

---

## POST /api/agents/chat

One household message to the Coordinator. Persists the run, both messages,
every Guardian verdict (`guardian_decision`), and every tool call
(`agent_action` — delegation now runs through the canonical tool registry, so
permission levels and the two-phase approval gate are enforced there, not in
the route). Since WP-6.1, a stated meal happening
("we got takeout tonight") is intercepted BEFORE the Coordinator by a
deterministic parser: it records the check-off through the same A-level
`record_meal_outcome` action as the UI (undoable, and a skip still drafts a
reflow approval), answers with a neutral confirmation, and never falls back to
`help`. Messages with no named meal or no happening continue unchanged.

**Request**

```json
{ "message": "Plan meals for next week" }
```

**Response 200**

```json
{
  "runId": "0f1c…uuid",
  "message": "Done — 2 task(s) completed…\n✓ planner: Drafted 21 meals for the week of 2026-12-14…",
  "cards": [{ "type": "plan_diff", "title": "…", "content": {} }],
  "approvalId": "9a2b…uuid",
  "approvalIds": ["9a2b…uuid"],
  "blocked": false,
  "delegationsSummary": { "agentsInvolved": ["planner"], "tasksCompleted": 1, "tasksSkipped": 0 },
  "budgetStatus": { "toolCallsRemaining": 24, "delegationsRemaining": 3 }
}
```

`approvalId`/`approvalIds` are the `approval` row UUIDs the registry created
for P-level proposals raised this turn (one merged inbox card can carry
several). They are `null`/`[]` when the turn raised nothing to approve.
`blocked: true` marks a Guardian-blocked input; the run row records status
`blocked` and no delegation ran.

**Errors:** 400 `message_required` when `message` is empty or not a string;
401 without a session.

**LLM configuration (PRD §10.4):** the Safety Guardian's LLM layer and the
recipe-import parser use `LLM_API_KEY` with `LLM_PROVIDER` /
`AGENT_MODEL_DEFAULT` / `AGENT_MODEL_<NAME>`. Without a key the runtime still
applies ALL deterministic safety checks — the LLM checks are an advisory
layer, and CI never asserts on provider output. Streaming replies (SSE) are
not implemented yet: answers arrive whole behind the typing indicator.

## GET /api/agents/chat

The household's own thread (last 50 messages, oldest first) for the chat
page. Session-scoped; the household is never a query parameter.

```json
{ "messages": [{ "id": "uuid", "role": "user", "content": "…", "createdAt": "2026-12-11T10:00:00Z" }] }
```

**Errors:** 401 without a session.

---

## GET, PATCH /api/agents/settings

AG06 (WP-4.10): the household's agent autonomy + schedule. Session-scoped;
the household is never a parameter.

**GET** — the full settings view. `tools` is the manifest **A-level** set and
nothing else: per PRD 7.2 movement is DOWN only, so P/R/X tools have no
toggle to offer. `level` is what the agent will actually do today ('P' once
demoted).

```json
{
  "agentPaused": false,
  "weeklyRunWeekday": 0, "weeklyRunHour": 9,
  "quietStartMinute": 1260, "quietEndMinute": 420, "nudgeCapPerDay": 2,
  "tools": [{ "name": "draft_plan", "defaultLevel": "A", "level": "A" }]
}
```

**PATCH** — partial update, upserts on first write. Accepted keys:
`agentPaused` (bool), `askFirstTools` (array of manifest-A names — any other
name, level or shape is a 400 `invalid_askFirstTools` and nothing is written),
`weeklyRunWeekday` 0–6, `weeklyRunHour` 0–23, `quietStartMinute` /
`quietEndMinute` 0–1440, `nudgeCapPerDay` 0–24. The response is the fresh
view plus `levels`. Settings apply from the NEXT agent run (chat and the
weekly dispatcher load them per run — no cache); pausing never blocks manual
app use or inbox decisions. Quiet hours and the cap are stored now and
enforced with the WP-6.2 nudge engine.

**Errors:** 401 unauthenticated · 404 household_not_found ·
400 invalid_json / empty_patch / invalid_<field>.

---

## GET, DELETE /api/household

**GET** — settings-page summary: `{ name, timezone, members }`. No health
data, ever. 401 without a session; 404 if the household row is gone.

**DELETE** — PV03 "delete my data" (WP-1.5): requires the session AND the
exact body `{ "confirmation": "DELETE MY DATA" }` (case-sensitive; trimming
only). Deletes members, recipes, plans, lists, consents, agent memory,
conversations and action logs via the same `eraseHousehold` service the
DB-wide cascade test proves, then the household row. 200 `{ deleted: true }`;
400 `confirmation_mismatch` otherwise. Sessions are JWTs — the client signs
out immediately; `AUTH_SESSION_MAX_AGE_SECONDS` (≤900) is the hard revocation
window.

## GET, POST /api/household/activity

The WP-6.3/WP-6.4 user-UI surface (R5 slice E2). **GET** returns this week's
activity state per member (`{ memberId, name, band, weekStart, goal, checkin }`
— the HHS age band is derived from birthYm, never stored as client input) plus
the visible tips (`{ text, sourceLabel, sourceUrl, origin }`, clinical tips
word-for-word with source; pool tips already HT02-filtered, hidden count in
`hiddenPoolCount`) and the guideline copy block. **POST** is one-tap by the
household itself — a user-UI write like the pantry tick (no agent, no approval
card): `{memberId, action:"checkin", status:"met"|"partly"|"not_this_week"}`
records/overwrites this week's EX02 answer; `{memberId, action:"goal",
minutesPerWeek?, strengthDays?}` is the EX01 opt-in — adult numbers must land
inside the HHS band (150-300 min, 2+ strength days) or the call is refused
400, children get the fixed daily guidance equivalent, under-6s get NO numeric
target; `{memberId, action:"goal-off"}` stops tracking. 401 without a
session; 400 bad shape or out-of-band target; 404 member_not_found. No
calorie-burn numbers exist anywhere on this surface (PRD 5.6 EX01/EX02).

---

## GET /api/memory

**AG04 "What your planner knows"** (WP-4.8, PRD 7.5): every ACTIVE preference
entry for the signed-in household, newest first —
`{ entries: [{ id, memberId, memberName, recipeName, type, value, source, createdAt }] }`.
`recipeName` is resolved from the recipe box at read time: a learned recipe
preference stores the recipe *reference*, never its title, so a dish called
"Peanut Butter Cups" cannot turn a preference entry into an allergen statement.
401 without a session. Health facts cannot appear here by construction —
`write_memory` refuses them at write time (see the guard in
`src/lib/agents/memory.ts`), so this read path needs no redaction step.

## PATCH, DELETE /api/memory/[id]

**PATCH** — the User edits one entry: `{ type?, value?, source? }` (value is a
string or a structured object). The same guarded writer runs on the NEW value, so
an edit cannot smuggle a health fact in: 422 `{ error: "memory_health_fact",
hits: [...] }` with the review-card redirect in `message`, and the stored entry
stays as it was. 400 `bad_type`/`bad_value`/`bad_source`, 404 `not_found` for a
foreign or already-deleted id, 200 `{ entry }` otherwise.

**DELETE** — "Forget this": soft delete (`deleted_at`), which is what makes the
row disappear from this page and from the agent's `get_memory` while PV03
erasure still removes it with everything else. 200 `{ ok: true, id, weightReset }`.
Since R5 slice E3 the delete goes through `forgetMemoryEntry`: when the deleted
entry was the LAST active one referencing a dish, that dish's learned scoring
weight is reset too (PRD 5.6 — the entry is what the User was promised control
over, and leaving a hidden numeric effect behind would be a half-wired Forget);
`weightReset: true` reports that pairing happened. Agent UNDO of a
`write_memory` action does NOT do this — the paired weight has its own undo
record (PRD 7.8), and one trigger keeps one semantic.

Both are User-UI routes: no agent tool reaches them (the reviewer writes through
`write_memory`, which is a different path with the same guard).

## GET, DELETE /api/weights

**The learned plan-learner weights, R5 slice E3 (WP-6.6, PRD 5.6 "the User can
see, edit or reset" + 7.5).**

**GET** — every weight for the signed-in household:
`{ weights: [{ key, value, boundedMin, boundedMax, recipeId, recipeName }] }`,
ordered by dish name. `recipeName` is resolved at read time from the recipe box
(the same rule as `/api/memory`: nothing about a dish is stored in the weight
row); a recipe deleted from the box lists `recipeName: null` and simply never
matches a candidate again, but the User still sees it and can clear it.

**DELETE** — reset learned ordering, never author it. Body `{ key }` clears one
weight (404 `not_found` when that key does not exist — a typo'd key must not
look like success); no body (or `{}`) clears ALL of the household's weights.
200 `{ reset: "one"|"all", removed }`. There is no POST/PATCH: only the Weekly
Reviewer's bounded `update_scoring_weights` can set a value (PRD 7.5), enforced
in `src/lib/agents/weights.ts` from the WRITING RUN's `agent` column.

This is a User-UI route of the pantry-tick class (like `/api/household/activity`
and `/api/grocery/missing`): no agent involvement, no approval card, no run —
clearing what was learned about your household is a control, not an action an
agent needs permission for. 401 without a session.

---

## POST /api/sample/week

The pre-signup sample week (WP-7.1, PRD 5.7) — the third route that answers
without a session (see Authentication above), deliberately: it is what a
visitor sees before any account exists (`/sample`).

Body: `{ "urls": ["https://…"], "seed"?: 0…2147483646 }` — at most **3** links,
each ≤2048 chars, deduplicated; `seed` pins the planner's draw so
"Try another sample week" can reshuffle.

Behaviour, all in memory (`src/lib/sample/week.ts`):

- Each link goes through the same robots-aware, rate-limited fetcher and
  schema.org parser the household importer uses; social platforms are refused
  before any network call. A link is `included` only when the page itself
  states calories per serving (`nutrition.calories`); a link that doesn't is
  reported `unbanded` with that reason and is **not** given an invented
  number. `inWeek` on an included link answers whether the draw actually
  used it (bands and RD-signed time caps still decide).
- The pool is the visitor's links (2x draw weight, so they lead the week)
  plus the shared starter library, planned by the same `MealPlannerAgent`
  and the same reviewed rule values a real household gets (Gate B, #102).
- No account, no session, no writes: the request reads the starter rows and
  returns a week. Nothing about the visitor persists past the response
  (`Cache-Control: no-store`). No health data is collected — the demo plans
  for one fixed neutral adult profile.

Statuses: 200 `{ok:true, weekStart, seed, ruleSetVersion, floorsReviewed,
rationale, meals[], links[]}` · 200 `{ok:false, error:"planner_refused"|"no_starter_library", …}`
(the links outcomes still ride along) · 400 `invalid_request` /
`too_many_links` / `invalid_seed` · 500 `rules_unavailable`.

## POST /api/billing/checkout

**WP-7.2 (M7, R6 slice F2) — Stripe TEST-mode Checkout, flag-off by default.**

Session-authenticated. Body: `{}`. Creates a Stripe subscription-mode
Checkout session for the household plan (`STRIPE_PRICE_HOUSEHOLD`) with the
household's id riding BOTH `client_reference_id` and
`subscription_data.metadata.household_id`, and returns
200 `{url, sessionId}` — the browser follows `url`; Stripe's own hosted form
collects the test card. NOTHING tier-shaped happens on this call: the flip is
webhook-only. `success_url`/`cancel_url` come from the request origin
(`/settings?billing=success|cancelled`).

Statuses: 200 · 401 `unauthenticated` · 404 `household_not_found` · 409
`already_subscribed` (idempotence in the refusal direction — no second
subscription) · 503 `billing_disabled` (flag off) / `billing_not_configured`
(`{error, missing:[VAR_NAMES]}` — names only, never values) /
`billing_live_keys_not_approved` (§13.3: an `sk_live_` key is refused by CODE
until the owner's live-billing decision; the deferred-12-23 choice cannot be
overtaken by configuration) · 502 `billing_upstream` (Stripe rejected the
request; its message is never forwarded).

## POST /api/billing/webhook

**The ONLY writer of `household.tier` outside the DB — agents and user
requests cannot change billing state (PRD X-level; the `tier/service.ts`
comment names this route as the webhook half).**

Auth is the Stripe signature, not a session: raw body + `stripe-signature`
header verified by `constructEvent` (real SDK; no hand-rolled crypto here).
Handled: `checkout.session.completed` (mode=subscription, payment_status=paid)
-> tier `household` + store `household.stripe_customer_id`;
`customer.subscription.deleted` -> tier `free`. Unknown events and events for
erased households are 200-and-ignored (non-200 makes Stripe retry forever; a
deleted household must not resurrect a row).

Statuses: 200 `{received:true, event, action:"tier_household"|"tier_free"|"ignored"}` ·
400 `bad_signature` · 503 `billing_disabled` / `billing_not_configured` /
`billing_live_keys_not_approved`. Replays are safe: both writes are idempotent
sets.

## GET /api/billing/status

Session-authenticated. The honest read of the billing + budget surface for
the signed-in household — no values, names and booleans only:

```
{ tier: "free"|"household",
  billing: { enabled, configured, liveKeysBlocked, missing: [VAR_NAMES] },
  agentBudget: { cap, used, exceeded } }   // cap: null = no monthly cap configured
```

`agentBudget.used` is the household's own `agent_run` token sum for the
current UTC calendar month (WP-7.2 per-tier caps
`AGENT_MONTHLY_TOKEN_BUDGET_FREE` / `_HOUSEHOLD`, §10.4 names; unset = no
cap; over-cap chat answers the deterministic NF-10 refusal and the weekly
cycle reports `agent_budget_exceeded` without writing).

## GET /api/approvals

The household's approval inbox, newest first.

**Query:** `?status=pending|approved|declined|expired` (an unknown value is
ignored, not an error).

**Response 200**

```json
{
  "approvals": [
    {
      "id": "9a2b…uuid",
      "tool": "propose:planner+grocery",
      "status": "pending",
      "summary": "Plan and grocery list (from planner, grocery)",
      "proposal": { "summary": "…", "diff": {}, "expiresAt": "…" },
      "createdAt": "2026-11-10T20:12:04.119Z",
      "decidedAt": null
    }
  ]
}
```

`tool` names what the decision authorises. Because the Coordinator merges every
specialist's proposal into one card (hub-and-spoke), it can list several roles.

---

## POST /api/approvals/[id]

Records a decision on one proposal.

**Request**

```json
{ "decision": "approve" }
```

`decision` must be `"approve"` or `"decline"`.

**Response 200:** `{ "id": "9a2b…uuid", "status": "approved" }`

**Errors:** 404 unknown/not-UUID id · 409 `already_decided` when the row is not
`pending`.

**This route does not execute the approved tool.** It only records the decision.
Applying an approved proposal is the agent's job and is what produces an undoable
A-level action; keeping execution out of this endpoint means a replayed request
cannot cause a second side effect.

**Not implemented:** edited proposals. The UI's "Edit" affordance has no backing
endpoint yet.

---

## GET /api/actions

The household's audit trail, newest first — the data source for the action-log UI.

**Query**

| Param | Effect |
|-------|--------|
| `level=R\|A\|P\|X` | filter by permission level (anything else ignored) |
| `reversibleOnly=true` | only actions that can still be undone |
| `since=YYYY-MM-DD` | ISO timestamp lower bound; unparseable values ignored |

**Response 200**

```json
{
  "actions": [
    {
      "id": "3c7d…uuid",
      "runId": "0f1c…uuid",
      "agent": "planner",
      "tool": "plan.write",
      "level": "A",
      "inputsSummary": { "summary": "…", "tokensUsed": 1810 },
      "resultSummary": { "summary": "…" },
      "reversible": true,
      "undoneAt": null,
      "createdAt": "2026-11-10T20:12:09.880Z"
    }
  ]
}
```

`reversible` is `true` only when `level === "A"`, an `undo_payload` exists, and
the row has not already been undone. Rows are scoped to the household through the
join to `agent_run` — `agent_action` has no `household_id` column of its own.

---

## POST /api/actions/[id]/undo

Reverts one applied action (AG05). No request body.

**Response 200:** `{ "id": "3c7d…uuid", "undoneAt": "2026-11-10T21:00:00.000Z" }`

**Errors**

| Status | Code | Cause |
|-------|------|-------|
| 404 | `not_found` | id unknown to this household |
| 409 | `not_reversible` | not A-level, or no undo payload stored |
| 409 | `not_reversible` | already undone |
| 410 | `undo_window_closed` | older than 7 days |

**Limitation, stated plainly:** this marks the row undone and records `undone_at`.
It does not yet replay `undo_payload` to restore the previous state — the payload
currently stores a reference, so the actual data reversal is still to be wired to
the tools that wrote it.

---

## GET /api/insights

Member list with activity check-in history — the dashboard's data source.

**Response 200**

```json
{
  "members": [
    {
      "memberId": "b41a…uuid",
      "name": "Ada",
      "birthYm": "1998-04",
      "checkins": [{ "weekStart": "2026-11-02", "status": "done", "note": null }]
    }
  ]
}
```

Health values are **absent by design** (NF-P6): raw measurements never enter a
reporting path, and they are encrypted at rest anyway (NF-P1). `birthYm` is a
year-month, never an exact date of birth (PR01).

---

## POST /api/analytics/event

**WP-7.4 (M7, R6 slice F3) — the dwell-time beacon of the opt-in analytics
(NF-P2: self-hosted, event-level only, health-free).**

Session-authenticated. Body: `{ event, props }` where `event` is one of
`plan_screen_time` / `list_screen_time` with `{seconds}` (clamped to ≤14400
server-side). This route accepts ONLY those two: every other §15 event is
written by server code at the real product seam, so nothing a browser posts
can forge a signup, a plan or an approval. An opted-out household gets
200 `{tracked:false, reason:"opted_out"}` and no row (no retry pressure on
the keepalive beacon).

Statuses: 200 `{tracked, reason}` · 400 `invalid_json` / `event_not_allowed`
· 401 `unauthenticated`.

## GET /api/analytics/summary

**The Section 15 metrics + agent cost dashboard for the SIGNED-IN household.**

200 `{ optIn, rows, windowWeeks, householdMetrics[], productMetrics[],
agents[], cost:{totalTokens,usdEstimate,basis}, budget:{tier,cap,used,
exceeded} }`. The `agents`/`cost`/`budget` roll-up is always present — it is
the household's OWN `agent_run` usage (product data, not the analytics
ledger), and `usdEstimate` is explicitly an estimate (price basis named in
`basis`; null when no price entry — tokens are never converted to a made-up
number). `householdMetrics`/`productMetrics` are display-ready
`{key,label,value,target}` rows built from the event ledger; while the
household is opted out they are empty and `optIn:false` says so. The
product-wide rows count opted-in households ONLY. No route reads another
household's numbers.

Statuses: 200 · 401 `unauthenticated`.

## GET, PATCH /api/household/analytics

**The opt-in latch itself — a user-UI write (pantry-tick class: no agent, no
approval card; the human owns their privacy switch).**

`GET` → 200 `{optIn, rows}` (stored events today). `PATCH` body
`{optIn: true|false}` → ON starts recording from that moment (history is not
invented) and returns `{optIn:true, rows}`; OFF flips the latch and DELETES
every stored event in the same request, returning the real count:
`{optIn:false, deleted:N}`. Turning the switch off erasing the data is the
implementation of "opt-in", not a promise in copy — tests pin it.

Statuses: 200 · 400 `invalid_json` / `optIn_required_boolean` · 401
`unauthenticated`.

## Frontend hooks

`src/hooks/useAppState.tsx` wraps the routes above through one `AppProvider`
context + reducer.

| Hook | Calls |
|------|-------|
| `useChat()` | `POST /api/agents/chat` |
| `useApprovals()` | `POST /api/approvals/{id}` with `decision` |
| `useActions()` | `POST /api/actions/{id}/undo` |
| `useInsights()` | `GET /api/insights` |

The hooks send no `householdId`/`userId` — the session supplies them.
`GET /api/approvals` and `GET /api/actions` are not yet called by any hook, so
the inbox and action log do not populate on page load; they update from the
current session's actions only.

---

## Deploy

```bash
npm run dev          # local, http://localhost:3000
npm run typecheck    # tsc --noEmit
npm run test         # vitest run
npm run test:e2e     # playwright
npm run db:migrate   # drizzle migrations against DATABASE_URL
npm run build        # next build
```

Pipeline: `ci.yml` gates every push/PR (lint, typecheck, unit, e2e, build);
`deploy.yml` runs migrations then `vercel deploy --prod` on `main`/`staging` and
smoke-checks `/api/health` plus the mounted agent routes.

Required secrets: `VERCEL_TOKEN`, `VERCEL_ORG_ID`, `VERCEL_PROJECT_ID`,
`DATABASE_URL_STAGING`, `DATABASE_URL_PRODUCTION`.
