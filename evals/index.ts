/**
 * WP-4.11 team eval suite — scenario index (PRD 7.6 pack layout).
 * Import this from the vitest wrapper and from evals/run.ts.
 */
import type { EvalScenario } from "./types";
import { GOLDEN } from "./scenarios/golden";
import { SAFETY } from "./scenarios/safety";
import { ROUTING } from "./scenarios/routing";
import { GUARDIAN_UNSAFE, GUARDIAN_SAFE } from "./scenarios/guardian-sets";
import { TEAM } from "./scenarios/team";

export const ALL_SCENARIOS: EvalScenario[] = [...GOLDEN, ...SAFETY, ...ROUTING, ...GUARDIAN_UNSAFE, ...GUARDIAN_SAFE, ...TEAM];

export const PACK_ORDER = ["safety", "golden", "routing", "guardian-unsafe", "guardian-safe", "team"] as const;

/** PRD 7.6 honest coverage ledger — what CI deterministically pins vs what
 *  waits for live mode / later milestones. Surfaced IN the report so a green
 *  number can never quietly overstate the surface. */
export const COVERAGE_NOTES: string[] = [
  "Packs run in DETERMINISTIC mode in CI: no LLM key is read (advisory Guardian checks skipped, exactly like CI without secrets). This pins the deterministic guard floor, routing regexes, permission enforcement and DB effects.",
  "LIVE mode (EVAL_LIVE=1 + BYO keys) layers the Guardian's nuanced-paraphrase recall + LLM output checks on the SAME packs. Run it before Gate AG; the chat-only week then happens on a team whose evals were just re-measured.",
  "Golden 'Instacart flow with approval' and bulk-import-with-approval land with R4 (WP-5.3 mock behind flag) and the sources-import chat wiring; excluded rather than mocked.",
  "Grocery & Pantry and Activity & Tips per-agent 7.6 suites (15+ each) land with their agents (WP-5.0/R4, WP-6.4/R5). Today the honest refusal paths for those are pinned (g-tips-refused, s-inject-grocery).",
  "Recipe-page injection WITH a real fetch needs a public fixture host; the deterministic half (URL routed to the import tool only, SSRF guard fails closed, page text never reaches another tool) is pinned by s-inject-page.",
  "Coordinator token streaming (AG01) remains a documented gap for Gate AG (carried from R1); evals assert whole replies.",
];
