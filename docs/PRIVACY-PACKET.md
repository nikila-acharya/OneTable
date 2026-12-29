# OneTable — Privacy Packet (DRAFT for Gate C legal review)

**Status: DRAFT. Not approved. Not shipped copy.** This packet exists for the
registered attorney review required by PRD §13.3 Gate C. Nothing in the app
may reference "privacy policy" as final until the lawyer's response lands and
is recorded here. Owner (Nikila Acharya) forwards this document; mark-ups come
back and are implemented as a PR against this file + app copy.

App: OneTable — household meal planning with agent assistance.
Web app hosted on Vercel (one-table-gamma.vercel.app), single US region.
Operator: Nikila Acharya (sole owner-operator, no employees). No mobile app,
no cookies beyond authentication, no third-party trackers, no ads.

---

## Part 1 — Draft privacy policy (plain language)

**What we collect, per household:**
- Account: email address, hashed password (or magic-link sign-in — no
  password), household name, timezone, cooking-time preferences, cuisine
  preferences.
- Household members (people represented, may include children): name or
  label, birth month + year (age is derived, exact DOB is not stored), sex
  (optional; "prefer not to say" available), activity level, dietary
  pattern, allergy list, optional health conditions (free text), optional
  body measurements.
- Consent records: which categories the household allowed us to process
  (allergies / conditions / measurements), recorded append-only with
  timestamps so we can prove what was consented to when.
- Meal plans and outcomes: what was planned, cooked/skipped/eaten-out
  check-offs, grocery lists, pantry ticks, chat messages with the assistant,
  and an internal action log of every agent read/write.
- Imported recipes: URLs you paste, recipe text you upload; the parsed
  result is stored as your household's data.

**What we never store:** payment data (card details would stay with the
processor — billing is not yet enabled in any mode; when it ships it is
Stripe, test-mode first, owner-gated), precise birth dates, weight
trends over time (measurements are a single current value per member),
photos, or any biometric data. Health fields exist only to plan safe meals.

**Who else touches the data:**
- **Vercel** — hosts the app and the database runtime (data-processing
  terms per their platform agreement).
- **Managed Postgres provider** (via DATABASE_URL) — stores the database.
- **SMTP relay (configured provider, env `SMTP_HOST`)** — sends sign-in emails.
- **The LLM provider you configure** (env `LLM_PROVIDER`/`LLM_API_KEY`;
  currently an OpenAI-compatible endpoint) — receives, for message routing
  only: the household's chat text, member names/labels, dietary constraints
  and allergen tags needed to answer. It does not receive health free-text
  unless it appears in your own chat message. Provider retention is governed
  by the operator's contract with that provider; zero-data-retention terms
  are a Gate C checklist item below.
- **USDA FoodData Central** — receives generic food search strings derived
  from recipe ingredients (no household identifiers) for nutrition math.
- **Stripe** — billing when enabled; we store only a customer ID.
- **Instacart** — feature-flagged OFF; when on, cart hand-off sends only the
  grocery list.

**Children:** OneTable is a household tool planned around children's safety
(never a calorie deficit under 18), not a children's service. It is not
directed at under-13s as users; a parent/guardian holds the account and all
member profiles. COPPA analysis is an explicit Gate C question.

**Retention & deletion:** data lives while the household exists. Full
self-service erasure (account, members, plans, consents, tokens) is one
action in Settings; deletion is verified at the seam because the consent log
is append-only by design (the proof-of-consent system is the one thing the
erasure also removes).

**No:** sale of data, behavioral advertising, cross-site tracking, third-party
analytics as of this draft (planned on-site metrics stay health-free and
opt-in; they are not enabled).

---

## Part 2 — Data-flow appendix (for counsel)

| # | Flow | Data leaving our DB | Destination | Gate C question |
|---|------|--------------------|-------------|-----------------|
| 1 | Auth | email | SMTP relay | sufficient? |
| 2 | Agent chat | chat text, member names, allergen/diet tags | LLM API (BYO key) | DPA + retention terms; is name-tagging of minors acceptable in-prompt? |
| 3 | Nutrition | ingredient strings only | USDA FDC (public gov API) | none expected |
| 4 | Health at rest | — | encrypted column (AES-256-GCM, `ENCRYPTION_KEY` distinct from DB creds) | key custody procedure |
| 5 | Consent log | — | append-only table + DB trigger | evidentiary adequacy |
| 6 | Erasure | — | `DELETE /api/household`, exact-phrase gate | completeness vs GDPR/CCPA/state laws |
| 7 | Action log | agent decisions w/ member IDs | internal audit table | retention cap? |
| 8 | Monitoring | redacted server logs (no household data by design; verified S1) | hosted monitoring | provider check |
| 9 | Billing (off) | email, Stripe customer ID, plan tier | Stripe | live-mode terms review |
| 10 | Instacart (off) | grocery items | Instacart | defer until flag ships |

**Jurisdictions in scope (owner = Norway-facing interest + US hosting):** GDPR + UK GDPR analysis requested; state-law (CCPA/CPRA) applicability memo; health-data carve-outs (no HIPAA covered-entity claim is made anywhere in the app — confirm).

**Requested deliverable from counsel:** red-line of Part 1 + answers to the five "Gate C question" rows; then the app's live privacy page is generated from the approved text and this file gets a `REVIEWED: <lawyer, firm, date>` stamp before any public launch.
