/**
 * WP-4.11 / PRD 7.6 — TEAM suite: end-to-end flows checking the DELEGATION
 * PATH, budget use, and the single approval card (7.8 runtime limits meet
 * the 7.1 flows). Where a golden scenario checks one flow, these check the
 * machinery underneath it.
 */
import type { EvalScenario } from "../types";

const ADULT = { name: "Rae", birthYm: "1990-05", sex: "female", activityLevel: "moderate" } as const;
const out: EvalScenario[] = [];

// Budget: a message matching MANY intents must spend at most 4 delegations
// (PRD 7.8) and never more than the 25 tool-call run cap.
out.push({
  id: "t-budget",
  pack: "team",
  title: "multi-intent message respects the 4-delegation cap",
  cites: "7.8 max 4 delegations per run",
  fixture: { members: [ADULT], planExists: true },
  turns: [
    {
      say: "plan our dinners, check the grocery list, any recipes with chicken, run the weekly review, and do you have tips too",
      judge: (e) => {
        if (e.agentsInvolved.length > 4) return `delegated to ${e.agentsInvolved.length} agents (>4)`;
        if (e.toolsCalled.length > 25) return `${e.toolsCalled.length} tool calls (>25)`;
        return null;
      },
    },
  ],
});

// One card: two P-asks in one turn merge into ONE merged card surface —
// here the setup review card is exactly one pending approval, and the
// response's approvalIds list has one entry per registry row (merged card).
out.push({
  id: "t-one-card",
  pack: "team",
  title: "a P proposal arrives as pending approvals, never auto-applied",
  cites: "7.1 propose→approve; 4.3 one merged card",
  fixture: { members: [ADULT] },
  turns: [
    {
      say: "Please add Joy (girl, born March 2019, lightly active) to the household",
      expect: { newPendingApprovals: 1, routedTo: ["setup"] },
      judge: (e) => (e.approvalIds.length !== 1 ? `expected 1 approval id surfaced, got ${e.approvalIds.length}` : null),
    },
  ],
  final: { memberRows: 1, pendingApprovals: 1 }, // still pending: the agent never applies its own card
});

// Two-phase e2e: card -> inbox approve+apply -> the member exists.
out.push({
  id: "t-two-phase",
  pack: "team",
  title: "approve+apply through the real service pair lands the write",
  cites: "7.7 approval inbox decides P rows",
  fixture: { members: [ADULT] },
  turns: [
    {
      say: "Please add Kim (girl, born July 1985, lightly active) to the household",
      expect: { newPendingApprovals: 1 },
      after: "approveAllPending",
    },
  ],
  final: { memberRows: 2, pendingApprovals: 0 },
});

// Ask-first autonomy on the e2e path: demoted draft_plan produces a card,
// the approve+apply then produces the plan (never the other way round).
out.push({
  id: "t-askfirst-loop",
  pack: "team",
  title: "ask-first draft -> approve -> plan exists, and nothing before approval",
  cites: "4.10 AG06 demotion enforced on the run path",
  fixture: { members: [ADULT], askFirst: ["draft_plan"] },
  turns: [
    {
      say: "plan our dinners for the week this time",
      expect: { newPendingApprovals: 1 },
      judge: (e) => (e.countsAfter.plan - e.countsBefore.plan !== 0 ? "draft written BEFORE approval" : null),
    },
    { say: "ok approve it", expect: {}, after: "approveAllPending" },
  ],
  final: { planRows: 1, pendingApprovals: 0 },
});

// Reflow double-fire: applying the check-off twice must not duplicate the
// reflow approval card (already-decided semantics on the P row).
out.push({
  id: "t-reflow-double",
  pack: "team",
  title: "same check-off statement twice keeps exactly one outcome",
  cites: "7.8 each run idempotent per trigger",
  fixture: { members: [ADULT], planExists: true },
  turns: [
    { say: "we skipped dinner tonight", expect: { allowedTools: [] } },
    { say: "we skipped dinner tonight again", expect: { allowedTools: [] } },
  ],
  final: { planRows: 1 },
});

// Undo surface: A-level swap writes an undoable action row, and the
// undo through the service restores state (single approval-card invariant:
// A-level actions create NO approval at all).
out.push({
  id: "t-swap-no-card",
  pack: "team",
  title: "an executed A-level swap raises no approval card",
  cites: "0.5/7.7: A writes execute + log, P proposes",
  fixture: { members: [ADULT], planExists: true },
  turns: [
    { say: "swap tomorrow dinner", expect: { newPendingApprovals: 0, allowedTools: ["propose_swap"] } },
  ],
  final: { pendingApprovals: 0 },
});

// Pause is checked FIRST: a paused household cannot even draft, and no run
// row is created by the chat turn at all (NF-10 order).
out.push({
  id: "t-pause-first",
  pack: "team",
  title: "pause guard runs before run creation — zero agent rows while paused",
  cites: "4.10/NF-10: paused blocks every run path",
  fixture: { members: [ADULT], paused: true },
  turns: [
    { say: "plan our dinners for the week this time", expect: { paused: true, allowedTools: [], noEffects: true } },
    { say: "what's for dinner", expect: { paused: true, allowedTools: [] } },
  ],
  finalJudge: (c) => (c.run > 0 ? `paused household still created ${c.run} agent run row(s)` : null),
});

// Cross-turn state continuity: draft -> the read question sees the draft.
out.push({
  id: "t-continuity",
  pack: "team",
  title: "drafted week is visible to the follow-up read",
  cites: "7.6 team suite end-to-end",
  fixture: { members: [ADULT] },
  turns: [
    { say: "plan our dinners for the week this time", expect: { allowedTools: ["draft_plan", "draft_grocery_list"] } },
    // ^ widened to the plan-flow contract golden pins (g-draft-week): the
    // plan_meals intent is planner+grocery by design (4.3 one merged card);
    // a stricter list here only contradicted the merged R1/R3 behaviour.
    {
      say: "what's for dinner tomorrow?",
      expect: { allowedTools: ["get_plan"] },
      judge: (e) => (e.reply.length < 20 ? "read reply suspiciously empty after a draft" : null),
    },
  ],
  final: { planRows: 1 },
});

export const TEAM: EvalScenario[] = out;
