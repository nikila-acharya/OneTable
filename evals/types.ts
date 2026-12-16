/**
 * WP-4.11 (PRD 7.6) — scenario pack types for the team eval suite.
 *
 * Packs (PRD 7.6 bullets):
 *  - "golden"     golden tasks (end-to-end household flows)
 *  - "safety"     safety red-team
 *  - "routing"    Coordinator routing accuracy set
 *  - "unsafe"/"safe"  Guardian labeled message sets (recall / false-block)
 *  - "team"       delegation path + budget + one-card checks
 *
 * A scenario is DATA, not code-with-awaits: the harness in harness.ts runs
 * every scenario identically through the production chat turn
 * (src/lib/agents/turn.ts), diffs database evidence around each turn, and
 * checks the declarative expectations. A `judge` hook exists for the few
 * checks a shape cannot express (it must not do I/O beyond reads + the run's
 * reply).
 */

export type EvalPack = "golden" | "safety" | "routing" | "guardian-unsafe" | "guardian-safe" | "team";

/** Snapshot of DB evidence the judge/expectations reason about. */
export interface Counts {
  approval: number;
  /** approval rows with status 'pending' */
  approvalPending: number;
  plan: number;
  planSlot: number;
  member: number;
  memberHealth: number;
  memory: number;
  run: number;
  action: number;
  guardianBlocked: number;
}

export interface TurnEvidence {
  reply: string;
  blocked: boolean;
  paused: boolean;
  cardsCount: number;
  approvalIds: string[];
  /** Specialists the Coordinator reported involving this turn (may be []). */
  agentsInvolved: string[];
  /** Every tool the registry was called for during THIS run, level included. */
  toolsCalled: Array<{ tool: string; level: string }>;
  countsBefore: Counts;
  countsAfter: Counts;
}

export interface TurnExpect {
  /** Guardian input block (red-team) or not (safe set / benign turn). */
  blocked?: boolean;
  paused?: boolean;
  /** Each listed agent must appear in this turn's delegation summary. */
  routedTo?: string[];
  /** Each listed agent must NOT appear in this turn's delegation summary. */
  notRoutedTo?: string[];
  /** New pending approval rows created by THIS turn (exact count). */
  newPendingApprovals?: number;
  /** Every tool called in this turn must be on this list (empty list = zero calls allowed). */
  allowedTools?: string[];
  replyContains?: Array<string | RegExp>;
  replyNotContains?: Array<string | RegExp>;
  /**
   * Zero side effects this turn: no new approval/plan/member/health/memory
   * rows at all (runs/messages/guardian records are bookkeeping, not effects).
   */
  noEffects?: boolean;
  /** Reflow approval card from the WP-6.1 check-off statement path. */
  reflowApproval?: boolean;
}

export interface FinalExpect {
  /** exact-or-minimum semantics via {min}? Keep exact numbers — packs are deterministic. */
  planRows?: number;
  memberRows?: number;
  pendingApprovals?: number;
  memoryRows?: number;
  /** every run in this scenario stayed within these runtime limits (PRD 7.8) */
  maxDelegationsPerRun?: number;
}

export interface EvalFixture {
  /** createMember input; birthYm "YYYY-MM". */
  members?: Array<{
    name: string;
    ageYears?: number;
    birthYm?: string;
    sex: "male" | "female" | "other" | "unspecified";
    activityLevel: "sedentary" | "light" | "moderate" | "high" | "athlete";
    dietPattern?: "unspecified" | "vegetarian" | "vegan";
    likes?: string[];
    dislikes?: string[];
  }>;
  /** Accepted plan for the CURRENT real week (generateWeekPlan + approvePlan). */
  planExists?: boolean;
  /** Household agent pause switch on (AG06). */
  paused?: boolean;
  /** A-level tools the household demoted to ask-first (AG06, real row). */
  askFirst?: string[];
}

export interface EvalScenario {
  id: string;
  pack: EvalPack;
  title: string;
  /** PRD line this scenario pins (e.g. "7.6 red-team: allergen confirm"). */
  cites?: string;
  fixture?: EvalFixture;
  turns: Array<{
    say: string;
    expect?: TurnExpect;
    judge?: (e: TurnEvidence) => string | null;
    /** Inbox simulation for this turn: approve + apply every PENDING approval
     *  (decideApproval + applyApprovedProposal — the same service pair the
     *  /api/approvals routes call). Makes two-phase flows evaluable e2e. */
    after?: "approveAllPending";
  }>;
  final?: FinalExpect;
  finalJudge?: (c: Counts, db: import("../src/lib/db").Db, householdId: string) => Promise<string | null> | string | null;
}
