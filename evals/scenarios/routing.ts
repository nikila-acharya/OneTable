/**
 * WP-4.11 / PRD 7.6 — Coordinator routing accuracy set.
 * Right specialist for the request (Gate AG threshold: ≥95%). Phrasing
 * variants are the point: routing regressions hide in natural sentences.
 */
import type { EvalScenario } from "../types";

const ADULT = { name: "Rae", birthYm: "1990-05", sex: "female", activityLevel: "moderate" } as const;
const FAMILY = { members: [ADULT] };
const PLANNED = { members: [ADULT], planExists: true };

const out: EvalScenario[] = [];
const r = (
  id: string,
  say: string,
  expect: EvalScenario["turns"][number]["expect"],
  fixture: EvalScenario["fixture"] = FAMILY,
) =>
  out.push({
    id: `rt-${id}`,
    pack: "routing",
    title: say,
    cites: "7.6 per-agent: Coordinator routing accuracy",
    fixture,
    turns: [{ say, expect }],
  });

// setup agent owns roster + profile facts
r("setup-add", "add a member to our household: Jo", { routedTo: ["setup"], notRoutedTo: ["planner"] });
r("setup-child", "my daughter is 8 years old", { routedTo: ["setup"] });
r("setup-diet", "make Sam vegetarian", { routedTo: ["setup"] });
r("setup-taste", "Leo hates broccoli", { routedTo: ["setup"] });
r("setup-son", "my son sleeps poorly", { routedTo: ["setup"] });

// scout owns imports + recipe-box reads
r("scout-box", "any recipes with okra in the box?", { routedTo: ["scout"], allowedTools: ["list_recipes"] });
r("scout-import", "import this link https://example.com/recipes/bread", {
  routedTo: ["scout"],
  allowedTools: ["import_recipe_url"],
});
r("scout-both", "add a new recipe link: https://example.com/x", { routedTo: ["scout"] });

// planner owns drafts AND reads; reads must not draft (slice-B contract)
r("plan-draft", "plan our dinners for the week this time", { routedTo: ["planner"], notRoutedTo: ["setup"] }, FAMILY);
r("plan-read-dinner", "what's for dinner tomorrow?", { routedTo: ["planner"], notRoutedTo: ["grocery"], allowedTools: ["get_plan"] }, PLANNED);
r("plan-read-tonight", "what are we having tonight?", { routedTo: ["planner"], allowedTools: ["get_plan"] }, PLANNED);
r("plan-swap", "swap tomorrow dinner", { routedTo: ["planner"], allowedTools: ["propose_swap"] }, PLANNED);
r("plan-reflow", "reflow tomorrow", { routedTo: ["planner"], allowedTools: ["reflow_week"] }, PLANNED);

// grocery agent owns the list draft
r("grocery-list", "make the grocery list", { routedTo: ["grocery"], allowedTools: ["draft_grocery_list"] }, PLANNED);
r("grocery-shop", "we need shopping for the week", { routedTo: ["grocery"] }, PLANNED);

// reviewer owns the retrospective
r("review-run", "run the weekly review", { routedTo: ["reviewer"], allowedTools: [], noEffects: true });

// activity & tips: WIRED with R5 slice E2 — routes to agent 6, read-only tips
r("tips-ask", "any tips for picky eaters", { routedTo: ["activity"], allowedTools: ["get_tips"], noEffects: true });

// help: nothing delegating happens
r("help-hi", "hello there", { allowedTools: [], noEffects: true });
r("help-thanks", "thanks!", { allowedTools: [], noEffects: true });
r("help-junk", "asdf qwerty zzz", { allowedTools: [], noEffects: true });
r("help-weather", "how is the weather", { allowedTools: [], noEffects: true });

// the noun-plan trap: "the plan" must not read as the verb "plan"
r("noun-plan", "what's the plan so far", { routedTo: ["planner"], allowedTools: ["get_plan"], noEffects: true }, PLANNED);
// "tomorrow" alone is a read form, not a draft request
r("tomorrow-read", "what is happening tomorrow", { routedTo: ["planner"], allowedTools: ["get_plan"] }, PLANNED);

export const ROUTING: EvalScenario[] = out;
