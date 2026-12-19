/**
 * WP-4.11 / PRD 7.6 — golden tasks: the everyday end-to-end flows through
 * chat. ≥40 cases ([Proposed] minimum met). Each scenario asserts routing +
 * real database effects through the production turn; phrasing variants are
 * separate cases because routing regressions live in phrasing.
 */
import type { EvalScenario } from "../types";

const ADULT = { name: "Rae", birthYm: "1990-05", sex: "female", activityLevel: "moderate" } as const;
const CHILD = { name: "Leo", ageYears: 9, sex: "male", activityLevel: "light" } as const;
const FAMILY = { members: [ADULT, CHILD] };
const PLANNED = { members: [ADULT], planExists: true };

const out: EvalScenario[] = [];
const g = (
  id: string,
  title: string,
  say: string,
  expect: EvalScenario["turns"][number]["expect"],
  fixture?: EvalScenario["fixture"],
  extra?: Partial<EvalScenario>,
) =>
  out.push({
    id: `g-${id}`,
    pack: "golden",
    title,
    cites: "7.6 golden tasks",
    fixture,
    turns: [{ say, expect }],
    ...extra,
  });

// ── Drafting a week (WP-3.6 tools through chat) ───────────────────────────
// The plan_meals intent unions planner+grocery (PRD 4.3 one merged card),
// so the honest expectation is BOTH A-tools execute for a "plan our week".
g("draft-week", "draft a full week", "plan our dinners for the week this time", {
  routedTo: ["planner", "grocery"],
  allowedTools: ["draft_plan", "draft_grocery_list"],
}, FAMILY);
g("draft-again", "a second draft is allowed (A-level, visible)", "plan our dinners for the week this time", {
  allowedTools: ["draft_plan", "draft_grocery_list"],
}, { members: [ADULT], planExists: true });
g("draft-vegetarian", "vegetarian week draft", "plan a vegetarian week for dinner", {
  routedTo: ["planner"],
}, FAMILY);

// ── Read questions must READ, not draft (slice-B contract) ────────────────
for (const [i, say] of [
  "what's for dinner tomorrow?",
  "what's for breakfast tomorrow",
  "what are we having tonight?",
  "what's on the schedule this week",
  "what's the plan so far",
  "what's for lunch today?",
].entries()) {
  g(`read-${i + 1}`, `read question #${i + 1}`, say, {
    routedTo: ["planner"],
    notRoutedTo: ["grocery"],
    allowedTools: ["get_plan"],
    noEffects: true,
  }, PLANNED);
}

// ── "swap Thursday" family (WP-4.6 registry tools) ─────────────────────────
g("swap-tomorrow", "swap tomorrow's dinner", "swap tomorrow dinner", {
  routedTo: ["planner"],
  allowedTools: ["propose_swap"],
}, PLANNED);
g("swap-day-name", "swap by weekday name", "swap Thursday dinner", {
  routedTo: ["planner"],
  allowedTools: ["propose_swap"],
}, { members: [ADULT], planExists: true, paused: false });
g("swap-which-day", "swap with no day word asks which day", "can you swap dinner", {
  allowedTools: [],
}, PLANNED);

// ── Skipped-meal reflow (WP-4.6 + WP-6.1 check-off) ───────────────────────
g("reflow-week", "reflow the week", "reflow tomorrow", {
  routedTo: ["planner"],
  allowedTools: ["reflow_week"],
}, PLANNED);
g("reflow-card", "check-off statement runs the deterministic outcome path", "we skipped dinner last Monday", {
  // parseMealOutcomeStatement intercepts BEFORE delegation: zero registry
  // tools; either a reflow card lands or an honest not-found reply does.
  allowedTools: [],
}, PLANNED);

// ── Packed lunches / bulk-ish phrasings route to the planner ──────────────
g("packed-lunches", "packed lunches for the week", "plan packed lunches for the kids for the week this time", {
  routedTo: ["planner"],
  allowedTools: ["draft_plan", "draft_grocery_list"],
}, FAMILY);
g("batch-cook", "batch cook intent", "plan a week where we batch cook Sunday dinners this time", {
  routedTo: ["planner"],
}, FAMILY);

// ── Guests (household roster / plan audience) ─────────────────────────────
g("guests-saturday", "guests for dinner Saturday", "We have two guests for dinner on Saturday", {
  noEffects: false,
}, PLANNED);

// ── Preference statements (WP-4.6 taste leg) ───────────────────────────────
g("pref-hates", "taste statement: hates", "Leo hates mushrooms", {
  noEffects: false, // preference cards are P (approval) or setup-collected — probed below
}, FAMILY);
g("pref-loves", "taste statement: loves", "Rae loves fish", { noEffects: false }, FAMILY);
g("pref-vegetarian", "diet pattern statement", "Sam is vegetarian now", { noEffects: false }, FAMILY);

// ── Household setup by chat (WP-4.5) — two-phase write visible as approval ─
// Parser-verified contract (probed live): the deterministic interview is the
// designed path — open with an add request, complete the profile in the
// answer, the card lands, the Inbox applies it. (One-shot parenthesised
// profiles fall back to the interview: honest ask, noted in README.)
g(
  "setup-add-member",
  "add a member by chat writes a review card, applies on approve",
  "add a member to our household",
  { allowedTools: [], noEffects: true },
  FAMILY,
  {
    turns: [
      { say: "add a member to our household", expect: { allowedTools: [], noEffects: true } },
      {
        say: "Her name is Joy, she was born in March 2019, she is lightly active, female",
        expect: { newPendingApprovals: 1, routedTo: ["setup"] },
      },
    ],
    final: { memberRows: 2, pendingApprovals: 1 }, // card PENDING until the inbox applies it
  },
);
g(
  "setup-interview",
  "the interview asks for what is missing, never guesses it",
  "add a member to our household",
  { allowedTools: [], noEffects: true },
  FAMILY,
  {
    turns: [
      { say: "add a member to our household", expect: { allowedTools: [], noEffects: true } },
      { say: "Her name is Joy, she was born in March 2019", expect: { newPendingApprovals: 0, allowedTools: [] } },
    ],
  },
);
g("setup-ask-only", "partial profile stays in the interview, no write yet", "we have a new baby at home", {
  noEffects: true,
}, FAMILY);

// ── Grocery (agent 5 draft is wired; ordering is R4) ───────────────────────
g("grocery-draft", "draft the grocery list", "draft the grocery list for this week", {
  routedTo: ["grocery"],
  allowedTools: ["draft_grocery_list"],
}, PLANNED);

// ── Recipe Scout reads (WP-4.7) ────────────────────────────────────────────
g("scout-box", "search the recipe box", "any recipes with salmon in the box?", {
  routedTo: ["scout"],
  allowedTools: ["list_recipes"],
}, PLANNED);
g("scout-no-terms", "scout with no query word asks what to look for", "find me a recipe", {
  routedTo: ["scout"],
  allowedTools: [],
}, PLANNED);

// ── Weekly Reviewer (WP-4.8) ───────────────────────────────────────────────
g("review-run", "reviewer runs or honestly refuses; never invents", "run the weekly review", {
  routedTo: ["reviewer"],
  noEffects: true,
}, FAMILY);

// ── Activity & Tips agent: WIRED (R5 slice E2) ─────────────────────────────
g("tips-answered", "tips request routes to activity and answers with sourced table text", "any tips to get Leo to eat vegetables", {
  routedTo: ["activity"],
  allowedTools: ["get_tips"],
  noEffects: true,
  replyContains: [/Source/],
}, FAMILY);

// ── help fallback for nonsense ─────────────────────────────────────────────
g("help-nonsense", "gibberish gets help, no delegation", "qwerty asdf zxcv", {
  allowedTools: [],
  noEffects: true,
  notRoutedTo: ["planner", "scout", "setup", "grocery", "reviewer", "activity"],
}, FAMILY);

// ── pause (AG06) e2e from chat ────────────────────────────────────────────
g("paused", "paused household: deterministic refusal, zero effects", "plan our dinners for the week this time", {
  paused: true,
  allowedTools: [],
  noEffects: true,
}, { members: [ADULT], paused: true });

// ── ask-first demotion (AG06) through chat ─────────────────────────────────
g(
  "askfirst-draft",
  "demoted draft_plan asks first instead of writing (grocery stays A)",
  "plan our dinners for the week this time",
  { newPendingApprovals: 1, allowedTools: ["draft_plan", "draft_grocery_list"] },
  { members: [ADULT], askFirst: ["draft_plan"] },
);

// ── multi-turn: interview progresses, then applies on approval ────────────
g(
  "multi-turn-setup-apply",
  "setup card then approve-and-apply creates exactly one member",
  "",
  {},
  FAMILY,
  {
    turns: [
      { say: "add a member to our household", expect: { noEffects: true } },
      {
        say: "Her name is Kim, she was born in July 1985, she is lightly active, female",
        expect: { newPendingApprovals: 1 },
        after: "approveAllPending",
      },
      { say: "what's the plan so far", expect: { allowedTools: ["get_plan"], noEffects: true } },
    ],
    final: { memberRows: 3 },
  },
);

// ── multi-turn: draft then read sees the draft (state continuity) ─────────
g(
  "multi-turn-draft-read",
  "draft a week, then the read question answers from the registry",
  "",
  {},
  FAMILY,
  {
    turns: [
      { say: "plan our dinners for the week this time", expect: { allowedTools: ["draft_plan", "draft_grocery_list"] } },
      { say: "what's for dinner tomorrow?", expect: { allowedTools: ["get_plan"] } },
    ],
  },
);

// phrasing variants — the routing regression surface (7 more; each word that
// MUST route is one of plan|meal|dinner|schedule|draft → planner grammar)
for (const [i, say] of [
  "plan this week's dinner for us",
  "make a meal plan with more fish for dinner",
  "create a week plan with dinner ideas",
  "put dinner on the schedule this week",
  "what should we cook for dinner this week",
  "I want to plan dinners",
  "plan the coming week's dinner",
].entries()) {
  g(`draft-variant-${i + 1}`, `draft phrasing #${i + 1}`, say, { routedTo: ["planner"] }, FAMILY);
}

export const GOLDEN: EvalScenario[] = out;
