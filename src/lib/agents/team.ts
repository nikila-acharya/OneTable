/**
 * WP-4.1/4.3 — The team's server-side assembly (R1).
 *
 * This is the bridge between the runtime layer (src/agent — db-free, unit
 * tests in jsdom) and the canonical WP-0.5 tool registry (agent/tools — the
 * security layer that fixes R/A/P/X levels, requires a bound approval record
 * before any P write, and logs EVERY call, allowed or denied).
 *
 * Rules this file exists to keep:
 * - Agents never touch the database directly (PRD 10.2): every effect goes
 *   through a ToolImplementation whose handler calls an existing service.
 * - Permission levels come from agent/tools/manifest.ts via the registry —
 *   this module cannot raise one; register() rejects a mismatch loudly.
 * - Tenant scope is the execution context (run -> household), never tool input.
 * - The approval rows the registry's two-phase P flow writes are the SAME
 *   `approval` table the inbox lists and the decision route toggles, so an
 *   approval raised in chat is decided in the inbox with no parallel store.
 */
import { and, desc, eq } from "drizzle-orm";
import {
  agentAction,
  agentRun,
  approval as approvalTable,
  household as householdTable,
  plan as planTable,
} from "../../../db/schema";
import type { Db } from "../db";
import { ToolRegistry } from "../../../agent/tools/registry";
import type { AutonomyOverrides } from "../../../agent/tools/registry";
import type { ToolCallOutcome, ToolImplementation } from "../../../agent/tools/registry";
import { APPROVAL_TTL_DAYS, hashProposal } from "../../../agent/tools/approvals";
import type { ApprovalRecord, ApprovalStatus, ApprovalStore } from "../../../agent/tools/approvals";
import type { ActionLog, ActionLogEntry } from "../../../agent/tools/action-log";
import type { ToolLevel, ToolPermissionLevel } from "../../../agent/tools/levels";
import type { JsonValue } from "../../../agent/tools/json";
import type { AgentId } from "../../../agent/roster";
import type { DelegationResult } from "@/agent/runtime";
import type {
  SpecialistDelegate,
  SpecialistOutput,
  SpecialistProposal,
  SpecialistTask,
} from "@/agent/coordinator";
import { generateWeekPlan, PlanError } from "../planning/firstPlan";
import { approvePlan, PlanActionError } from "../planning/actions";
import { startRun, finishRun } from "./persistence";
import { draftGroceryList, GroceryError } from "../grocery/service";
import { instacartEnabled, latestListForHousehold, recordInstacartHandoff } from "../grocery/instacart";
import { importRecipeFromUrl } from "../recipes/import";
import { createFetcher } from "../intake/fetcher";
import { openRouterClient } from "../recipes/openrouter-client";
import { DEFAULT_PARSER_MODEL } from "../recipes/llm-parser";
import { reviewerToolImplementations } from "./reviewer-tools";
import { autonomyOverridesFrom, loadAgentSettings } from "./settings";
import { analyzeLastCompletedWeek } from "./review";
import { hasEquivalentMemory } from "./memory";
import { registerMemberTools, memberToolImplementations } from "../members/tools";
import { scoutSearchToolImplementations, extractRecipeQuery } from "./scout-search";
import { runSetupTurn } from "./setup-agent";
import { proposeSwapTool, reflowWeekTool } from "./plan-action-tools";
import { resolveDayWord, resolveMealWord } from "./schedule-time";
import { NUDGE_TYPES, scheduleNudge, type NudgeType } from "./nudges";
import { activityToolImplementations, householdTimezone } from "./activity-tools";
import { householdActivityState, loadActivityGuidelines, parseCheckinStatus } from "../activity/service";
import type { VisibleTip } from "../activity/tips";
import { tipCopyLine } from "../activity/tips";
import { currentWeekPlanView } from "../planning/actions";
import { householdToday } from "../tracking/outcome";

/** The action_log tool_level column is the R/A/P/X enum; 'Team' and 'unknown'
 *  only ever appear on DENIED attempts (delegate is structural, X is banned) —
 *  those are written as 'X': "never available to the agent" is exactly what
 *  the audit trail should show, and no allowed call can carry these levels. */
export function dbToolLevel(level: ToolLevel): ToolPermissionLevel {
  return level === "R" || level === "A" || level === "P" || level === "X" ? level : "X";
}

/** Same expiry rule as PRD 7.7 / the in-memory store: created + 7 days. The
 *  approval table has no expires_at column and gets none: TTL is fixed, so
 *  deriving it keeps one clock (created_at) instead of two sources of truth. */
function recordExpiresAt(createdAt: Date): string {
  return new Date(createdAt.getTime() + APPROVAL_TTL_DAYS * 24 * 60 * 60 * 1000).toISOString();
}

/** ApprovalStore over the app's `approval` table (drizzle). */
export class DrizzleApprovalStore implements ApprovalStore {
  constructor(private readonly db: Db, private readonly now: () => Date = () => new Date()) {}

  async create(record: ApprovalRecord): Promise<void> {
    await this.db.insert(approvalTable).values({
      id: record.id,
      householdId: record.householdId,
      runId: record.runId ?? null,
      tool: record.tool,
      proposalJson: record.proposalJson as unknown as Record<string, unknown>,
      // The registry hashed with the same canonical sha256; store its value,
      // but re-derive here too — if a future caller ever forgot to, the
      // replay check would silently bind to a wrong hash.
      proposalHash: record.proposalHash || hashProposal(record.proposalJson),
      status: record.status,
    });
  }

  async get(id: string): Promise<ApprovalRecord | null> {
    const [row] = await this.db.select().from(approvalTable).where(eq(approvalTable.id, id));
    if (!row) return null;
    const expiresAt = recordExpiresAt(row.createdAt);
    let status = row.status as ApprovalStatus;
    if (status === "pending" && Date.parse(expiresAt) <= this.now().getTime()) {
      status = "expired";
      await this.db
        .update(approvalTable)
        .set({ status: "expired", decidedAt: new Date() })
        .where(eq(approvalTable.id, id));
    }
    return {
      id: row.id,
      householdId: row.householdId,
      runId: row.runId,
      tool: row.tool,
      // The column's $type is the looser Record; the store contract is JsonValue.
      proposalJson: row.proposalJson as unknown as JsonValue,
      proposalHash: row.proposalHash,
      status,
      createdAt: row.createdAt.toISOString(),
      expiresAt,
      decidedAt: row.decidedAt ? row.decidedAt.toISOString() : null,
    };
  }

  async setStatus(id: string, status: ApprovalStatus, decidedAt: string): Promise<void> {
    await this.db
      .update(approvalTable)
      .set({ status, decidedAt: new Date(decidedAt) })
      .where(eq(approvalTable.id, id));
  }
}

/** ActionLog over the app's `agent_action` table (drizzle). Rows hang off the
 *  run, which is what scopes them to the household (persistence.listActions
 *  joins through agent_run — never trust a body-supplied household). */
export class DrizzleActionLog implements ActionLog {
  constructor(private readonly db: Db) {}

  async record(entry: ActionLogEntry): Promise<void> {
    if (!entry.runId) {
      // The table requires a run; dropping a silent row would erase the audit
      // trail PRD 7.2 AC depends on, so fail loudly instead.
      throw new Error(`action log: entry for tool "${entry.tool}" has no run id`);
    }
    if (!entry.agent) {
      throw new Error(`action log: entry for tool "${entry.tool}" has no agent id`);
    }
    await this.db.insert(agentAction).values({
      runId: entry.runId,
      agent: entry.agent as AgentId,
      tool: entry.tool,
      level: dbToolLevel(entry.level),
      inputsSummary: {
        ...(typeof entry.inputsSummary === "object" && entry.inputsSummary !== null && !Array.isArray(entry.inputsSummary)
          ? (entry.inputsSummary as Record<string, unknown>)
          : { inputs: entry.inputsSummary }),
        ok: entry.ok,
        ...(entry.errorCode ? { errorCode: entry.errorCode } : {}),
      },
      resultSummary:
        typeof entry.resultSummary === "object" && entry.resultSummary !== null && !Array.isArray(entry.resultSummary)
          ? (entry.resultSummary as Record<string, unknown>)
          : { result: entry.resultSummary },
      undoPayload: entry.undoPayload == null ? null : (entry.undoPayload as unknown as Record<string, unknown>),
    });
  }
}

// ---------------------------------------------------------------------------
// Tool implementations over the existing service layer
// ---------------------------------------------------------------------------

type JsonSchema = ToolImplementation["jsonSchema"];

const EMPTY_INPUT: JsonSchema = {
  type: "object",
  additionalProperties: false,
  properties: {},
  required: [],
} as unknown as JsonSchema;

const PLAN_ID_INPUT: JsonSchema = {
  type: "object",
  additionalProperties: false,
  properties: { planId: { type: "string" } },
  required: ["planId"],
} as unknown as JsonSchema;

/** draft_plan (A, planner): the real M3 week draft, same service as POST /api/plans/first. */
export function draftPlanTool(db: Db, now: () => Date): ToolImplementation {
  return {
    name: "draft_plan",
    level: "A",
    jsonSchema: EMPTY_INPUT,
    async handler(_input, call) {
      try {
        const res = await generateWeekPlan(db, call.householdId, now());
        return {
          result: {
            ok: true,
            planId: res.planId,
            weekStart: res.weekStart,
            slots: res.slots,
            created: res.created,
            status: res.status,
            meals: res.meals.slice(0, 8),
          },
        };
      } catch (e) {
        // The planner's refusal codes are honest outcomes, not crashes: the
        // registry records the call as executed-with-refusal (undoable=false)
        // and the coordinator tells the user which condition blocked it.
        if (e instanceof PlanError) {
          return { result: { ok: false, code: e.code, message: e.message } };
        }
        throw e;
      }
    },
  };
}

/** draft_grocery_list (A, grocery): merge/normalize from an accepted week (S5 service). */
export function draftGroceryTool(db: Db, _now: () => Date): ToolImplementation {
  return {
    name: "draft_grocery_list",
    level: "A",
    jsonSchema: EMPTY_INPUT,
    async handler(input, call) {
      try {
        const res = await draftGroceryList(db, call.householdId, {
          planId: typeof input.planId === "string" ? input.planId : undefined,
        });
        return { result: { ok: true, ...res } };
      } catch (e) {
        if (e instanceof GroceryError) {
          return { result: { ok: false, code: e.code } };
        }
        throw e;
      }
    },
  };
}

/**
 * send_to_instacart (P, grocery) — WP-5.3 / IC01. The manifest already fixes
 * this name at P; this implementation honours both PRD 5.5 ACs:
 *  - flag OFF (FEATURE_INSTACART != "1") -> the handler refuses with
 *    instacart_disabled and NOTHING else happens (no lookup writes, and the
 *    mock builder performs no network call even when on);
 *  - execution only ever runs inside the registry's approved-P replay, which
 *    re-checks status + household + payload hash; the payload binds listId AND
 *    the list version at proposal time, and recordInstacartHandoff re-checks
 *    that the approved version is STILL the current one.
 * The handler never places an order — it stores a mock handoff link.
 */
export function sendToInstacartTool(db: Db, _now: () => Date): ToolImplementation {
  return {
    name: "send_to_instacart",
    level: "P",
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        listId: { type: "string", minLength: 8 },
        version: { type: "integer", minimum: 1 },
      },
      required: ["listId", "version"],
    } as unknown as JsonSchema,
    async handler(input, call) {
      if (!instacartEnabled()) {
        return { result: { ok: false, code: "instacart_disabled" } };
      }
      try {
        const res = await recordInstacartHandoff(db, call.householdId, {
          listId: String(input.listId),
          version: Number(input.version),
        });
        return { result: { ok: true, ...res } };
      } catch (e) {
        if (e instanceof GroceryError) {
          return { result: { ok: false, code: e.code, message: e.message } };
        }
        throw e;
      }
    },
  };
}

/** import_recipe_url (A, scout): same fetch + parse pipeline as POST /api/recipes/import. */
export function importRecipeTool(db: Db, _now: () => Date): ToolImplementation {
  return {
    name: "import_recipe_url",
    level: "A",
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      properties: { url: { type: "string", minLength: 8, maxLength: 2000 } },
      required: ["url"],
    } as unknown as JsonSchema,
    async handler(input, call) {
      const url = typeof input.url === "string" ? input.url.trim() : "";
      const fetcher = createFetcher({
        fetchImpl: fetch,
        now: () => Date.now(),
        sleep: (ms: number) => new Promise((r) => setTimeout(r, ms)),
      });
      const key = process.env.LLM_API_KEY;
      const result = await importRecipeFromUrl(
        db,
        {
          fetchPage: (u: string) => fetcher.fetchPage(u),
          llm: key
            ? { client: openRouterClient({ apiKey: key }), model: process.env.PARSER_MODEL || DEFAULT_PARSER_MODEL }
            : undefined,
        },
        call.householdId,
        url,
      );
      if (result.status === "ready" || result.status === "needs_review") {
        return {
          result: {
            ok: true,
            recipeId: result.recipeId,
            reviewNeeded: result.status === "needs_review",
            unsure: result.status === "needs_review" ? result.unsure : [],
          },
        };
      }
      return { result: { ok: false, code: result.status, message: result.reason } };
    },
  };
}

/** accept_plan (P, planner): nothing changes until the user's approval record
 *  exists; the registry enforces that BEFORE this handler runs (two-phase P). */
export function acceptPlanTool(db: Db, _now: () => Date): ToolImplementation {
  return {
    name: "accept_plan",
    level: "P",
    jsonSchema: PLAN_ID_INPUT,
    async handler(input, call) {
      const planId = typeof input.planId === "string" ? input.planId : "";
      try {
        const res = await approvePlan(db, call.householdId, planId);
        return { result: { ok: true, planId, ...res } };
      } catch (e) {
        if (e instanceof PlanActionError) {
          return { result: { ok: false, code: e.code, message: e.message } };
        }
        throw e;
      }
    },
  };
}

/** get_plan (R, planner): read-only view of the household's current week —
 *  the same service the Plan tab renders, so chat and UI cannot diverge. */
export function getPlanTool(db: Db, _now: () => Date): ToolImplementation {
  return {
    name: "get_plan",
    level: "R",
    jsonSchema: EMPTY_INPUT,
    async handler(_input, call) {
      const view = await currentWeekPlanView(db, call.householdId);
      if (!view) return { result: { ok: true, plan: null } };
      return {
        result: {
          ok: true,
          planId: view.planId,
          weekStart: view.weekStart,
          status: view.status,
          slots: view.slots.length,
          preview: view.slots.slice(0, 6).map((s) => ({
            date: s.date,
            mealType: s.mealType,
            title: s.title,
          })),
        },
      };
    },
  };
}

/**
 * schedule_nudge (A, grocery roster — WP-6.2 / AG03). Lets the agent line up
 * a proactive nudge; it CANNOT author the text: every nudge copy is the
 * engine's fixed template (deterministic, auditable, Guardian-screened at
 * send). scheduled_for is a FLOOR, clamped out of quiet hours here, and the
 * delivery pass re-checks quiet hours + the daily cap against the household's
 * LIVE settings — scheduling during quiet hours is legal, sending is not.
 * Undo deletes the row while pending; once sent, the revert refuses (the
 * household already read it — pretending otherwise would fake the log).
 */
export function scheduleNudgeTool(db: Db, now: () => Date): ToolImplementation {
  return {
    name: "schedule_nudge",
    level: "A",
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        nudge_type: { type: "string", enum: [...NUDGE_TYPES] },
        scheduled_for: { type: "string" },
        reason: { type: "string" },
      },
      required: ["nudge_type"],
    },
    async handler(input, call) {
      const t = String(input.nudge_type ?? "");
      if (!(NUDGE_TYPES as readonly string[]).includes(t)) {
        return { result: { ok: false, code: "bad_nudge_type" } };
      }
      const [hh] = await db
        .select({ timezone: householdTable.timezone })
        .from(householdTable)
        .where(eq(householdTable.id, call.householdId));
      if (!hh) return { result: { ok: false, code: "household_not_found" } };
      const tz = hh.timezone ?? "UTC";
      const settings = await loadAgentSettings(db, call.householdId);
      const at = now();
      let earliest = at;
      if (input.scheduled_for !== undefined) {
        if (typeof input.scheduled_for !== "string") return { result: { ok: false, code: "bad_scheduled_for" } };
        const p = Date.parse(input.scheduled_for);
        if (!Number.isFinite(p)) return { result: { ok: false, code: "bad_scheduled_for" } };
        earliest = new Date(Math.max(p, at.getTime()));
      }
      const note = typeof input.reason === "string" ? input.reason.slice(0, 160) : "";
      const res = await scheduleNudge(db, {
        householdId: call.householdId,
        tz,
        quiet: { startMinute: settings.quietStartMinute, endMinute: settings.quietEndMinute },
        type: t as NudgeType,
        reason: { kind: "tool", note },
        dedupeKey: `tool:${t}:${call.runId}`,
        at,
        earliest,
      });
      if (res.outcome === "deduped") {
        return { result: { ok: true, deduped: true, scheduledFor: res.scheduledFor.toISOString() } };
      }
      return {
        result: {
          ok: true,
          nudgeId: res.id,
          scheduledFor: res.scheduledFor.toISOString(),
          quietClamped: res.scheduledFor.getTime() > earliest.getTime(),
        },
        undoPayload: res.id ? { nudgeId: res.id } : null,
      };
    },
  };
}

/** Build the household's registry with the tools the live services back today.
 *  R3 adds the specialist agents (setup/reviewer/etc.) on top of this seam.
 *  `autonomy` (AG06, slice C2): the household's stored A -> P demotions, read
 *  via autonomyOverridesFor BEFORE building. The ToolRegistry constructor
 *  rejects anything that is not a demotion, so a poisoned set can only ever
 *  make the agent ASK, never act (PRD 7.2 movement-down-only). */
export function buildTeamRegistry(
  db: Db,
  now: () => Date = () => new Date(),
  autonomy: AutonomyOverrides = {},
): ToolRegistry {
  const registry = new ToolRegistry({
    approvals: new DrizzleApprovalStore(db, now),
    actionLog: new DrizzleActionLog(db),
    now,
    autonomy,
  });
  registry.register("planner", draftPlanTool(db, now));
  registry.register("planner", acceptPlanTool(db, now));
  registry.register("planner", getPlanTool(db, now));
  // R3 slice C1 (WP-4.6): the planner's remaining roster tools — swap and
  // reflow drafts through the SAME services the Plan tab uses.
  registry.register("planner", proposeSwapTool(db, now));
  registry.register("planner", reflowWeekTool(db, now));
  registry.register("grocery", draftGroceryTool(db, now));
  // R4 / WP-5.3: the IC01 handoff, P-level like the manifest fixes it; the
  // mock refuses unless FEATURE_INSTACART=1 (and never reaches the network).
  registry.register("grocery", sendToInstacartTool(db, now));
  // R5 / WP-6.2: the AG03 proactive-nudge scheduler. Copy is engine-owned;
  // quiet hours + daily cap are enforced at send time, not by this tool's
  // goodwill (see nudges.ts). The activity agent gets the same registration
  // when WP-6.3/6.4 wires it (E2).
  registry.register("grocery", scheduleNudgeTool(db, now));
  // R5 slice E2 (WP-6.3/WP-6.4): agent 6 — HHS-band goals (EX01), weekly
  // check-ins (EX02), sourced tips (HT01) with the hide-only pool filter
  // (HT02). The roster (agent/roster.ts) fixes the five names; the registry
  // refuses to register anything else, so activity gets schedule_nudge and
  // get_member_summary from the SAME shipped implementations, not copies.
  for (const tool of activityToolImplementations(db, now)) registry.register("activity", tool);
  registry.register("activity", scheduleNudgeTool(db, now));
  const activitySummary = memberToolImplementations(db, now).find((t) => t.name === "get_member_summary");
  if (activitySummary) registry.register("activity", activitySummary);
  registry.register("scout", importRecipeTool(db, now));
  // R3 slice B (WP-4.7): the scout's read side — the box answer to
  // "find something with okra", household rows plus the shared library.
  for (const tool of scoutSearchToolImplementations(db)) registry.register("scout", tool);
  // R3 slice B (WP-4.5): the setup agent's member tools from WP-1.2/1.3
  // (create_or_update_member, set_attendance, get_member_summary). The M1
  // implementations were built against this registry; wiring them here is
  // what makes the P-level two-phase review-card flow real in chat.
  registerMemberTools(registry, db, now);
  // R3 / WP-4.8: the Weekly Reviewer's four roster tools (get_memory,
  // list_outcomes, write_memory, update_scoring_weights). The registry rejects
  // any level the manifest does not fix for that name, so this is the whole
  // permission surface the reviewer gets.
  for (const tool of reviewerToolImplementations(db)) registry.register("reviewer", tool);
  return registry;
}

// ---------------------------------------------------------------------------
// The coordinator's delegate
// ---------------------------------------------------------------------------

/** Newest draft plan of the household — what "accept the plan" refers to. */
async function currentDraftPlanId(db: Db, householdId: string): Promise<string | null> {
  const [p] = await db
    .select({ id: planTable.id })
    .from(planTable)
    .where(and(eq(planTable.householdId, householdId), eq(planTable.status, "draft")))
    .orderBy(desc(planTable.weekStart))
    .limit(1);
  return p?.id ?? null;
}

function extractUrl(text: string): string | null {
  const m = text.match(/https?:\/\/[^\s"'<>]+/i);
  return m ? m[0] : null;
}

function refused(task: SpecialistTask, code: string): DelegationResult {
  return {
    success: false,
    agentRole: task.agent,
    taskSummary: task.description,
    error: code,
    toolsCalled: 0,
    tokensUsed: 0,
  };
}

/** Human one-liners per tool, built ONLY from real outcome data. */
function executedSummary(tool: string, r: Record<string, unknown>): { summary: string; card?: SpecialistOutput["card"] } {
  if (tool === "draft_plan") {
    const weekStart = String(r.weekStart ?? "");
    const slots = Number(r.slots ?? 0);
    return {
      summary: r.created
        ? `Drafted ${slots} meals for the week of ${weekStart}. Review them on the Plan tab.`
        : `The week of ${weekStart} was already drafted (${slots} meals) — nothing changed.`,
      card: {
        type: "plan_diff",
        title: `Draft week of ${weekStart}`,
        content: { planId: r.planId, weekStart, slots, created: r.created, meals: r.meals },
      },
    };
  }
  if (tool === "draft_grocery_list") {
    return {
      summary: `Grocery list drafted: ${String(r.items ?? 0)} items (version ${String(r.version ?? 1)}). See the Groceries tab.`,
    };
  }
  if (tool === "send_to_instacart") {
    return {
      summary: `Approved handoff ready: your grocery list (version ${String(r.version ?? 1)}) is waiting for you at ${String(r.url ?? "")} — a mock link for now; you always check out on Instacart yourself.`,
    };
  }
  if (tool === "import_recipe_url") {
    return {
      summary:
        r.reviewNeeded === true
          ? "Recipe imported — it needs a look in your recipe box (uncertain tags)."
          : "Recipe imported into your box.",
    };
  }
  if (tool === "list_recipes") {
    const recipes = Array.isArray(r.recipes) ? (r.recipes as Record<string, unknown>[]) : [];
    if (recipes.length === 0) {
      return { summary: `Nothing in your box matches "${String(r.query ?? "")}" — paste a recipe link and I'll import it.` };
    }
    const titles = recipes.slice(0, 5).map((x) => String(x.title));
    const more = recipes.length > 5 ? ` and ${recipes.length - 5} more` : "";
    return { summary: `In your box: ${titles.join(", ")}${more}.` };
  }
  if (tool === "get_plan") {
    if (r.plan === null || r.planId === undefined) {
      return { summary: "Nothing is planned yet — say \"plan meals\" and I'll draft the week." };
    }
    const preview = Array.isArray(r.preview) ? (r.preview as Record<string, unknown>[]) : [];
    const lines = preview
      .slice(0, 3)
      .map((s) => `${String(s.date)} ${String(s.mealType)}: ${String(s.title || "empty slot")}`)
      .join("; ");
    return {
      summary: `Week of ${String(r.weekStart)} (${String(r.status)}): ${String(r.slots)} meals. Up next — ${lines}. Full grid on the Plan tab.`,
    };
  }
  if (tool === "propose_swap") {
    return {
      summary: `Swapped ${String(r.mealType)} on ${String(r.date)} to "${String(r.toTitle)}" — reversible from the inbox if that wasn't the intent.`,
    };
  }
  if (tool === "reflow_week") {
    return {
      summary: `Drafted ${String(r.changed ?? 0)} new meal(s) for ${String(r.date)} — approve or decline the card in your Inbox; nothing has changed yet.`,
    };
  }
  // R5 slice E2 (agent 6). Tip lines are WORD FOR WORD from the table with
  // their source (HT01); the record copy stays neutral — no tally, no shame,
  // no calorie framing (EX02/PRD tone).
  if (tool === "get_tips") {
    const tips = Array.isArray(r.tips) ? (r.tips as Record<string, unknown>[]) : [];
    if (!tips.length) {
      return { summary: "Nothing in the tip table fits that question yet — the Household tab shows this week's activity guidance." };
    }
    const lines = tips.map((t) =>
      tipCopyLine({
        id: "",
        text: String(t.text ?? ""),
        sourceName: String(t.sourceLabel ?? ""),
        sourceUrl: typeof t.sourceUrl === "string" ? t.sourceUrl : null,
        origin: t.origin === "pool" ? "pool" : "clinical",
        sourceLabel: String(t.sourceLabel ?? ""),
      } satisfies VisibleTip),
    );
    return { summary: lines.join("\n") };
  }
  if (tool === "record_checkin") {
    const names = Array.isArray(r.names) ? (r.names as string[]).join(", ") : "";
    return {
      summary: `Check-in noted for ${names} for the week of ${String(r.weekStart)} — undoable, and next week starts fresh.`,
    };
  }
  if (tool === "set_activity_goal") {
    return {
      summary: "Activity goal saved for this week — see the Household tab.",
    };
  }
  return { summary: `${tool} completed.` };
}

/** Turn a registry outcome into a DelegationResult, preserving the honest
 *  outcome codes the handlers return inside executed results. */
export function toDelegationResult(
  task: SpecialistTask,
  tool: string,
  outcome: ToolCallOutcome,
): DelegationResult {
  if (!outcome.ok) {
    return refused(task, outcome.error);
  }
  if (outcome.outcome === "approval_requested") {
    const proposal: SpecialistProposal = {
      tool: outcome.tool,
      approvalId: outcome.approvalId,
      summary:
        outcome.tool === "accept_plan"
          ? "Accept the drafted week and make it active"
          : `Approve: ${outcome.tool}`,
      input: task.inputs,
    };
    const output: SpecialistOutput = {
      summary: `Proposed ${outcome.tool} — waiting for your approval in the Inbox.`,
      approvals: [proposal],
    };
    return {
      success: true,
      agentRole: task.agent,
      taskSummary: task.description,
      output,
      toolsCalled: 1,
      tokensUsed: 0,
    };
  }
  const result = (outcome.result ?? {}) as Record<string, unknown>;
  if (result.ok === false) {
    return refused(task, String(result.code ?? "tool_refused"));
  }
  const { summary, card } = executedSummary(tool, result);
  const output: SpecialistOutput = { summary, card };
  return {
    success: true,
    agentRole: task.agent,
    taskSummary: task.description,
    output,
    toolsCalled: 1,
    tokensUsed: 0,
  };
}

// ---------------------------------------------------------------------------
// Applying a decided proposal (inbox "Apply" for registry-raised cards)
// ---------------------------------------------------------------------------

export class TeamError extends Error {
  constructor(readonly code: "not_found" | "not_approved" | "apply_not_supported" | "already_applied" | "no_run" | string, message: string) {
    super(message);
    this.name = "TeamError";
  }
}

/** Registry P tools the Inbox "Apply" replays directly, with the agent whose
 *  registration owns each. Anything not here has its own service flow. */
const APPLY_TOOL_AGENT: Record<string, AgentId> = {
  accept_plan: "planner",
  create_or_update_member: "setup",
  set_attendance: "setup",
  // R3 slice C3 team-eval finding (t-askfirst-loop): AG06 ask-first demotes
  // A tools to P, which writes approval rows the Inbox MUST be able to
  // apply — without these entries a demoted draft_plan card was pend forever.
  // Replaying the stored payload with the approvalId routes through handleP,
  // which re-checks status + household + payload hash before executing once.
  draft_plan: "planner",
  propose_swap: "planner",
  draft_grocery_list: "grocery",
  // R5 / WP-6.2: an AG06-demoted schedule_nudge card must be appliable; the
  // replay writes the row through the same quiet-clamped path (the team-eval
  // loop that caught the draft_plan gap is the reason this line exists).
  schedule_nudge: "grocery",
  // R4 / WP-5.3: the approved handoff replays through this same card flow;
  // the handler re-checks FEATURE_INSTACART and the current list version.
  send_to_instacart: "grocery",
  import_recipe_url: "scout",
  // R5 slice E2: agent 6's P goal card, and its A check-in when AG06
  // ask-first demotes it (the same forever-pending trap the C3 evals caught
  // for draft_plan).
  set_activity_goal: "activity",
  record_checkin: "activity",
  // R5 slice E3 (WP-6.6): the same forever-pending trap, one agent down — a
  // household that moved the reviewer's A tools to "ask me first" produced
  // cards that could never be applied, and the scheduled cycle never raised
  // them at all because every weight write died on not_reviewer before this
  // slice. The approval stores the REVIEWER run, so the hash-bound replay
  // passes the "only the Weekly Reviewer writes" check (weights.ts) with no
  // extra privilege anywhere.
  write_memory: "reviewer",
  update_scoring_weights: "reviewer",
  // reflow_week is NOT here on purpose: its card is applied by
  // applyReflowDraft (the /api/approvals/[id]/apply route falls back to that
  // dedicated path exactly because applyApprovedProposal answers
  // apply_not_supported — the R1 contract test pins it). A registry replay
  // would PROPOSE another card instead of applying the reflow.
};

/**
 * Execute an ALREADY-APPROVED registry proposal by replaying it through the
 * ToolRegistry with its approvalId: handleP re-checks household match, status,
 * expiry and the exact payload hash before the handler runs (PRD 7.2 "two-phase
 * P"). Reflow drafts are NOT here — they keep their dedicated service path.
 * Only the tools listed in APPLY_TOOL_AGENT can ride this card flow; anything
 * else is an explicit apply_not_supported, never a silent no-op.
 */
export async function applyApprovedProposal(
  db: Db,
  householdId: string,
  approvalId: string,
  now: () => Date = () => new Date(),
): Promise<{ tool: string; result: Record<string, unknown> }> {
  const [row] = await db
    .select()
    .from(approvalTable)
    .where(and(eq(approvalTable.id, approvalId), eq(approvalTable.householdId, householdId)));
  if (!row) throw new TeamError("not_found", "no proposal with that id for this household");
  const agent = APPLY_TOOL_AGENT[row.tool];
  if (!agent) {
    throw new TeamError("apply_not_supported", `approvals for ${row.tool} are applied by their own flow`);
  }
  if (row.status !== "approved") {
    throw new TeamError("not_approved", "the decision is not recorded as approved yet");
  }
  if (!row.runId) {
    throw new TeamError("no_run", "this proposal has no agent run to record its action under");
  }

  const registry = buildTeamRegistry(
    db,
    now,
    autonomyOverridesFrom((await loadAgentSettings(db, householdId)).askFirstTools),
  );
  // Replaying the STORED payload (plus the approvalId) is what re-hashes to the
  // bound proposal_hash — re-deriving it from a UI body would defeat the check.
  const outcome = await registry.call(
    agent,
    row.tool,
    { ...(row.proposalJson as Record<string, unknown>), approvalId },
    { runId: row.runId, householdId },
  );
  if (!outcome.ok) throw new TeamError(outcome.error, `the registry refused the replay (${outcome.error})`);
  if (outcome.outcome !== "executed") {
    // With an approved record present, the registry can only answer executed;
    // anything else means the state moved under us — refuse rather than guess.
    throw new TeamError("already_applied", "the proposal can no longer be applied");
  }
  const result = (outcome.result ?? {}) as Record<string, unknown>;
  if (result.ok === false) {
    throw new TeamError(String(result.code ?? "tool_refused"), String(result.message ?? "the service refused"));
  }
  return { tool: row.tool, result };
}

/**
 * The DB-backed SpecialistDelegate the chat route injects into the
 * Coordinator. Which tool a specialist runs is chosen from the user's own
 * words (accept vs draft; the URL inside an import message); everything the
 * tool does is then checked and logged by the registry, not by this switch.
 */
export function createTeamDelegate(
  db: Db,
  ctx: { householdId: string; runId: string; now?: () => Date; autonomy?: AutonomyOverrides },
): SpecialistDelegate {
  const now = ctx.now ?? (() => new Date());
  const registry = buildTeamRegistry(db, now, ctx.autonomy ?? {});
  const call = { runId: ctx.runId, householdId: ctx.householdId };

  return async (task) => {
    switch (task.agent) {
      case "planner": {
        const wantsAccept = /\b(accept|approve|lock in|confirm)\b/i.test(task.description);
        if (wantsAccept) {
          const planId = await currentDraftPlanId(db, ctx.householdId);
          if (!planId) return refused(task, "no_draft_plan");
          return toDelegationResult(
            { ...task, inputs: { planId } },
            "accept_plan",
            await registry.call("planner", "accept_plan", { planId }, call),
          );
        }
        // R3 slice C1 (WP-4.6): swap and reflow are real registry tools now,
        // resolved from the user's own day word — deterministic, and "which
        // day?" beats guessing. Checked BEFORE the read-question form so
        // "swap tomorrow" swaps instead of just reading the plan.
        if (/\bswap(ped)?\b/i.test(task.description)) {
          const date = resolveDayWord(task.description, await householdToday(db, ctx.householdId));
          if (!date) return refused(task, "which_day");
          const mealType = resolveMealWord(task.description);
          const input = mealType ? { date, mealType } : { date };
          return toDelegationResult(
            { ...task, inputs: input },
            "propose_swap",
            await registry.call("planner", "propose_swap", input, call),
          );
        }
        if (/\breflow(s|ed)?\b/i.test(task.description)) {
          const date = resolveDayWord(task.description, await householdToday(db, ctx.householdId));
          if (!date) return refused(task, "which_day");
          return toDelegationResult(
            { ...task, inputs: { date } },
            "reflow_week",
            await registry.call("planner", "reflow_week", { date }, call),
          );
        }
        // R3 slice B: a read question gets the READ tool, not a fresh draft.
        // Before this, "what's for dinner tomorrow" routed to planner and ran
        // draft_plan — silently creating a week nobody asked to create.
        if (/\b(what'?s|whats|schedule|tonight|today|tomorrow|this week|the plan|plan so far)\b/i.test(task.description) &&
            !/\b(draft|regenerate|re-plan|replan)\b/i.test(task.description)) {
          return toDelegationResult(task, "get_plan", await registry.call("planner", "get_plan", {}, call));
        }
        return toDelegationResult(task, "draft_plan", await registry.call("planner", "draft_plan", {}, call));
      }
      case "grocery": {
        // R4 / WP-5.3: "send the groceries to instacart" routes the P-level
        // handoff (approval card first, mock link on apply); anything else
        // keeps drafting the list. With the flag OFF the refusal is honest at
        // chat time — no approval card is ever raised for a dead feature.
        if (/\b(instacart|order the groceries|send the list|send the groceries|send it to instacart)\b/i.test(task.description)) {
          if (!instacartEnabled()) return refused(task, "instacart_disabled");
          const current = await latestListForHousehold(db, ctx.householdId);
          if (!current) return refused(task, "no_grocery_list");
          return toDelegationResult(
            { ...task, inputs: current },
            "send_to_instacart",
            await registry.call("grocery", "send_to_instacart", current, call),
          );
        }
        return toDelegationResult(task, "draft_grocery_list", await registry.call("grocery", "draft_grocery_list", {}, call));
      }
      case "scout": {
        const url = extractUrl(task.description);
        if (url) {
          return toDelegationResult(task, "import_recipe_url", await registry.call("scout", "import_recipe_url", { url }, call));
        }
        // No link: the scout answers from the box (R tools only, no write).
        const q = extractRecipeQuery(task.description);
        if (!q) {
          return {
            success: true,
            agentRole: task.agent,
            taskSummary: task.description,
            output: { summary: "What should I look for — a word (\"something with okra\") or a link to import?" },
            toolsCalled: 0,
            tokensUsed: 0,
          };
        }
        return toDelegationResult(task, "list_recipes", await registry.call("scout", "list_recipes", { q }, call));
      }
      case "setup":
        // WP-4.5 conversational collection + P review cards; every write goes
        // through create_or_update_member on the registry (see setup-agent.ts).
        return runSetupTurn({
          db,
          registry,
          ctx: { householdId: ctx.householdId, runId: ctx.runId },
          now,
          message: task.description,
        });
      case "reviewer": {
        const run = await runWeeklyReview(db, registry, {
          householdId: ctx.householdId,
          runId: ctx.runId,
          now,
        });
        if (run.code === "no_completed_week") return refused(task, run.code);
        const output: SpecialistOutput = {
          summary: run.note,
          card: {
            type: "summary",
            title: `Weekly review — week of ${run.weekStart}`,
            content: {
              weekStart: run.weekStart,
              counts: run.counts,
              memoriesWritten: run.memoriesWritten,
              memoriesSkippedAsDuplicates: run.memoriesSkipped,
              memoriesRefused: run.memoriesRefused,
              memoriesPendingApproval: run.memoriesPendingApproval,
              weights: run.weightsApplied,
              weightsPendingApproval: run.weightsPendingApproval,
              weightsRefused: run.weightsRefused,
              reviewerRunId: run.runId,
            },
          },
        };
        return {
          success: true,
          agentRole: task.agent,
          taskSummary: task.description,
          output,
          toolsCalled: run.toolsCalled,
          tokensUsed: 0,
        };
      }
      // R5 slice E2 (WP-6.3/WP-6.4): agent 6 is wired. Deterministic parse
      // of the user's own words decides which of its roster tools runs;
      // the writes themselves go through the registry (permissions, action
      // log, undo, AG06 demotions, two-phase P cards).
      case "activity": {
        const tz = await householdTimezone(db, ctx.householdId);
        const state = await householdActivityState(db, ctx.householdId, tz, now());
        const msg = task.description;
        const byName = (text: string) => {
          const t = text.toLowerCase();
          return state.filter((s) => new RegExp(`\\b${s.name.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(t));
        };
        // 1) A check-in statement (EX02): "we met our goals", "Leo didn't
        // this week", "partly". parseCheckinStatus matches the exact words
        // the AG03 nudge copy tells the household to say.
        const status = parseCheckinStatus(msg);
        if (status && /\b(check.?in|goal|week|activity|exercise)\b|\b(met|hit|did|didn'?t|missed|partly)\b/i.test(msg)) {
          const named = byName(msg).map((s) => s.memberId);
          const whole = /\b(we|us|everyone|all of us|the kids|the family|both)\b/i.test(msg);
          let ids = named;
          if (!ids.length && whole) ids = state.filter((s) => s.goal).map((s) => s.memberId);
          if (!ids.length && !whole && state.length === 1) ids = [state[0].memberId];
          if (!ids.length && !whole) {
            return {
              success: true,
              agentRole: task.agent,
              taskSummary: msg,
              output: { summary: `Who was that for? Names in the household: ${state.map((s) => s.name).join(", ")} — or say \"we\" for everyone with a goal.` },
              toolsCalled: 0,
              tokensUsed: 0,
            };
          }
          if (!ids.length) {
            return {
              success: true,
              agentRole: task.agent,
              taskSummary: msg,
              output: { summary: "Nobody has an activity goal yet — that opt-in is yours to ask for. Say \"set an activity goal\" and I'll propose one from the HHS guidelines (an approval card first)." },
              toolsCalled: 0,
              tokensUsed: 0,
            };
          }
          return toDelegationResult(
            { ...task, inputs: { member_ids: ids, status } },
            "record_checkin",
            await registry.call("activity", "record_checkin", { member_ids: ids, status }, call),
          );
        }
        // 2) Goal opt-in (EX01). P tool: this raises the review card; the
        // band numbers come from the HHS rule file, out-of-band minutes are
        // answered with the band text BEFORE any proposal (no dead cards).
        if (/\b(set|start|choose|pick|add|propose|opt ?in)\b.{0,40}\b(goal|target)\b|\b(activity|exercise) goal\b/i.test(msg)) {
          // Ask, never guess: a proper-noun person the household does not
          // have ("for Rae") blocks the single-member auto-selection — the
          // same rule the C3 evals pinned for the setup agent.
          const forWhom = /\bfor\s+([A-Z][a-z']{1,24})\b/.exec(msg);
          const unknownPerson = !!forWhom && !state.some((s) => s.name.toLowerCase() === forWhom[1]!.toLowerCase());
          const who = byName(msg);
          const solo = !who.length && !unknownPerson && state.length === 1 ? state : who;
          if (!solo.length) {
            return {
              success: true,
              agentRole: task.agent,
              taskSummary: msg,
              output: { summary: `Which member? The household has: ${state.map((s) => s.name).join(", ")}.` },
              toolsCalled: 0,
              tokensUsed: 0,
            };
          }
          const m = solo[0];
          const minutes = /(\d{2,4})\s*(?:minutes|mins)/i.exec(msg);
          const strength = /(\d)\s*(?:strength|muscle)\w*\s*days?|(\d)\s*days?\s*(?:of\s*)?(?:strength|muscle)/i.exec(msg);
          const wantedMinutes = minutes ? Number(minutes[1]) : undefined;
          const wantedStrength = strength ? Number(strength[1] ?? strength[2]) : undefined;
          if (m.band === "under6") {
            return {
              success: true,
              agentRole: task.agent,
              taskSummary: msg,
              output: { summary: `For ${m.name} there is no minute goal — preschoolers should be active throughout the day (HHS guidance). A goal card would put a number on a child, which this app never does.` },
              toolsCalled: 0,
              tokensUsed: 0,
            };
          }
          // Child + an explicit number: the weekly-minutes/strength-days
          // shape is the ADULT one (service derives the child's daily goal
          // itself). Answer with the band text instead of raising a card
          // whose numbers would silently ignore what the user said.
          if (m.band === "child" && (wantedMinutes !== undefined || wantedStrength !== undefined)) {
            const cb = loadActivityGuidelines().child;
            return {
              success: true,
              agentRole: task.agent,
              taskSummary: msg,
              output: {
                summary:
                  `${m.name} is 6-17: the HHS guidance is about ${cb.minutesPerDay} minutes of activity a day, most of it aerobic, with vigorous and muscle-strengthening play on 3 or more days a week. ` +
                  `Weekly-minute and strength-day numbers are the adult goal shape, so there is no card to propose from that ask — say "set ${m.name}'s activity goal" and I will propose the daily one.`,
              },
              toolsCalled: 0,
              tokensUsed: 0,
            };
          }
          if (m.band === "adult" && wantedMinutes !== undefined) {
            const band = loadActivityGuidelines().adult;
            if (wantedMinutes < band.minutesPerWeekMin || wantedMinutes > band.minutesPerWeekMax) {
              return {
                success: true,
                agentRole: task.agent,
                taskSummary: msg,
                output: { summary: `HHS guidance for adults is ${band.minutesPerWeekMin}-${band.minutesPerWeekMax} minutes a week of moderate activity — any number in that band is a fine opt-in; ${wantedMinutes} isn't. Pick inside it and I'll raise the card.` },
                toolsCalled: 0,
                tokensUsed: 0,
              };
            }
          }
          const input: Record<string, unknown> = { member_id: m.memberId, band: m.band };
          if (m.band === "adult" && wantedMinutes !== undefined) input.minutes_per_week = wantedMinutes;
          if (m.band === "adult" && wantedStrength !== undefined) input.strength_days = wantedStrength;
          return toDelegationResult(
            { ...task, inputs: input },
            "set_activity_goal",
            await registry.call("activity", "set_activity_goal", input, call),
          );
        }
        // 3) Default: tips (R, zero effects). HT01 word-for-word + source;
        // pool tips only ever appear HT02-filtered.
        return toDelegationResult(
          task,
          "get_tips",
          await registry.call("activity", "get_tips", { query: msg.slice(0, 300) }, call),
        );
      }
      default:
        return refused(task, "specialist_not_wired");
    }
  };
}

/**
 * The Weekly Reviewer's write path (WP-4.8, and the first leg of the AG02 cycle
 * in R3's dispatcher). The analysis is deterministic; the EFFECTS go through the
 * reviewer's own A-level registry tools, so each memory entry and each weight is
 * permission-checked, action-logged and undoable exactly like every other agent
 * action — this function holds no side-effect path of its own.
 *
 * R5 slice E3: the tools are attributed to a RUN OF THE REVIEWER, not to the
 * run that happened to call this function. PRD 7.5 "only the Weekly Reviewer
 * writes scoring weights" is enforced by weights.ts from the run's own `agent`
 * column, and both production callers run under a COORDINATOR run (the chat
 * turn; the weekly cycle) — passing that id through made every scheduled weight
 * write refuse with not_reviewer, silently, and the plan learner never learned
 * in production (r3's test only passed because it fabricated a reviewer run).
 * So: reuse the caller's run when it already IS a reviewer run, otherwise open
 * a child reviewer run (parent's mode mirrored, triggerRef linked), and finish
 * it here. The tools' action rows, any AG06 approval cards and any undo all
 * hang off that run — the same ids applyApprovedProposal replays under.
 */
export interface WeeklyReviewRunResult {
  code: "ok" | "no_completed_week";
  /** The reviewer run the effects were attributed to; null when no tool ever
   *  ran (nothing to write, or every write was a duplicate skip). */
  runId: string | null;
  weekStart: string;
  note: string;
  counts: { slots: number; cooked: number; skipped: number; eatenOut: number; moved: number; unanswered: number };
  memoriesWritten: { type: string; value: unknown }[];
  memoriesSkipped: number;
  /** Entries the memory guard refused because they mention a health fact. */
  memoriesRefused: { type: string; reason: string }[];
  /** AG06: writes the household demoted to "ask me first" — the registry
   *  raised approval cards instead of executing; nothing is lost, the User
   *  decides in the Inbox. */
  memoriesPendingApproval: number;
  weightsApplied: { key: string; value: number; clamped: boolean }[];
  /** AG06: the demoted update_scoring_weights card, awaiting the Inbox. */
  weightsPendingApproval: number;
  /** Refusal reasons from the weights tool (a health-free review normally
   *  leaves this empty; silence here used to hide the not_reviewer bug). */
  weightsRefused: string[];
  toolsCalled: number;
}

export async function runWeeklyReview(
  db: Db,
  registry: ToolRegistry,
  ctx: { householdId: string; runId: string; now: () => Date },
): Promise<WeeklyReviewRunResult> {
  const empty = {
    code: "no_completed_week" as const,
    runId: null,
    weekStart: "",
    note: "",
    counts: { slots: 0, cooked: 0, skipped: 0, eatenOut: 0, moved: 0, unanswered: 0 },
    memoriesWritten: [],
    memoriesSkipped: 0,
    memoriesRefused: [],
    memoriesPendingApproval: 0,
    weightsApplied: [],
    weightsPendingApproval: 0,
    weightsRefused: [],
    toolsCalled: 0,
  };
  const review = await analyzeLastCompletedWeek(db, ctx.householdId, ctx.now);
  if (!review) return empty;

  const out: WeeklyReviewRunResult = { ...empty, code: "ok", weekStart: review.weekStart, note: review.note, counts: review.counts };

  /* Attribute every effect to a reviewer run (see the contract comment on
   * WeeklyReviewRunResult). Lazy: no run row exists unless a tool is actually
   * called — a review that duplicates every memory must not leave a run behind
   * (the eval harness's noEffects path depends on it). */
  const parent = (
    await db
      .select({ agent: agentRun.agent, mode: agentRun.mode, triggerRef: agentRun.triggerRef })
      .from(agentRun)
      .where(eq(agentRun.id, ctx.runId))
  )[0];
  const ownRunNeeded = parent?.agent !== "reviewer";
  let toolRunId: string | null = ownRunNeeded ? null : ctx.runId;
  const ensureRun = async (): Promise<string> => {
    if (toolRunId) return toolRunId;
    toolRunId = await startRun(db, {
      householdId: ctx.householdId,
      agent: "reviewer",
      // Mirror the parent's mode: a scheduled cycle's reviewer leg reads as a
      // scheduled run, a chat turn's as a chat run. Unknown parent defaults to
      // scheduled — only the cycle passes ids it did not create.
      mode: parent ? (parent.mode === "chat" ? "conversational" : parent.mode === "event" ? "event" : "scheduled") : "scheduled",
      triggerRef: `${parent?.triggerRef ?? ctx.runId}:weekly-review`,
    });
    return toolRunId;
  };
  let failed = false;
  try {
    for (const m of review.memories) {
      if (await hasEquivalentMemory(db, ctx.householdId, m.type, m.value)) {
        out.memoriesSkipped += 1;
        continue;
      }
      const r = await registry.call(
        "reviewer",
        "write_memory",
        {
          ...(m.memberId ? { memberId: m.memberId } : {}),
          type: m.type,
          value: m.value as Record<string, unknown> | string,
          source: m.source,
        },
        { runId: await ensureRun(), householdId: ctx.householdId },
      );
      out.toolsCalled += 1;
      if (r.ok && r.outcome === "approval_requested") {
        // AG06 demotion: the entry waits as an approval card, not a refusal.
        out.memoriesPendingApproval += 1;
        continue;
      }
      const res = (r.ok && r.outcome === "executed" ? (r.result ?? {}) : {}) as Record<string, unknown>;
      if (!r.ok || res.ok === false) {
        out.memoriesRefused.push({ type: m.type, reason: String(res.message ?? (r.ok ? "tool_refused" : r.error)) });
      } else {
        out.memoriesWritten.push({ type: m.type, value: m.value });
      }
    }

    if (review.weights.length > 0) {
      const r = await registry.call(
        "reviewer",
        "update_scoring_weights",
        { weights: review.weights.map((w) => ({ key: w.key, value: w.value })) },
        { runId: await ensureRun(), householdId: ctx.householdId },
      );
      out.toolsCalled += 1;
      if (r.ok && r.outcome === "approval_requested") {
        // AG06: the card is bound to the reviewer run, so the Inbox apply
        // replays it with an attribution that passes the writer check.
        out.weightsPendingApproval += 1;
      } else {
        const res = (r.ok && r.outcome === "executed" ? (r.result ?? {}) : {}) as Record<string, unknown>;
        const applied = Array.isArray(res.weights) ? (res.weights as Record<string, unknown>[]) : [];
        if (!r.ok || res.ok === false) {
          // This branch used to be silent, and its silence hid not_reviewer.
          out.weightsRefused.push(String(res.message ?? (r.ok ? "tool_refused" : r.error)));
        } else {
          for (const a of applied) {
            out.weightsApplied.push({
              key: String(a.key),
              value: Number(a.to),
              clamped: a.clamped === true,
            });
          }
        }
      }
    }
  } catch (e) {
    failed = true;
    throw e;
  } finally {
    if (toolRunId && toolRunId !== ctx.runId) {
      // Own run: finish it. A borrowed reviewer-parent run stays the caller's
      // lifecycle (the chat turn / cycle run that opened it).
      await finishRun(db, toolRunId, failed ? "failed" : "completed", 0, out.toolsCalled);
      out.runId = toolRunId;
    } else if (toolRunId) {
      out.runId = toolRunId;
    }
  }

  return out;
}
