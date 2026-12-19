/**
 * R5 / WP-6.2 — the AG03 nudge engine (event triggers + quiet hours + caps).
 *
 * PRD AG03: system events may nudge the household proactively —
 *   - a perishable ingredient near spoiling (purchase date + the cited
 *     shelf-life table in rules/shelf_life.yaml) -> suggest a use,
 *   - an activity check-in due -> one reminder per week,
 *   - an import finished -> a summary of what needs review.
 * Hard AC (PRD AG03, restated): NO nudge is sent during quiet hours or above
 * the daily cap. AG06 shipped the storage for both (household_agent_settings,
 * R3 slice C2) with this slice as the declared enforcement point — here is it.
 *
 * The meal-skipped/moved event is NOT a nudge: it already drafts a reflow
 * card at the check-off seam (WP-6.1, `outcome.ts`) — the event side of AG03
 * for that trigger shipped then, and nothing here duplicates it.
 *
 * Design rules this file obeys:
 *  - Every trigger is DETERMINISTIC: fixed templates, cited data, zero LLM.
 *    The runtime's retired model pin (§13.3 finding, 12-18) must never be
 *    able to silence or corrupt a nudge.
 *  - Idempotent per event: `nudge.dedupe_key` is unique, so a double-fired
 *    scan (Vercel cron re-tries included) schedules nothing twice.
 *  - The quiet/cap maths lives in schedule-time.ts pure helpers (DST-pinned
 *    by their own tests); this file only reads household state.
 *  - Every delivery is an agent run (mode='event') and passes the Guardian
 *    output check before the household can read it; a verdict other than
 *    'pass' SKIPS the nudge (we never guess-rephrase our own templates).
 *  - NF-P6: nudge rows, reasons, logs and messages carry food titles and
 *    counts, never health values.
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { and, asc, eq, gte, ilike, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { parse as parseYaml } from "yaml";
import {
  activityCheckin,
  activityGoal,
  groceryItem,
  groceryList,
  household as householdTable,
  member as memberTable,
  nudge,
  plan as planTable,
  recipe as recipeTable,
  recipeIngredient,
} from "../../../db/schema";
import type { Db } from "../db";
import { RULES_DIR } from "../rules";
import {
  addDaysIso,
  isQuietMinute,
  localMinuteOfDay,
  nextAwakeInstant,
  zonedTodayIso,
  zonedWallToUtc,
} from "./schedule-time";
import { loadAgentSettings, type AgentSettingsView } from "./settings";
import {
  conversationFor,
  finishRun,
  guardianMembersFor,
  recordGuardianDecision,
  recordMessage,
  startRun,
} from "./persistence";
import { AgentRuntime } from "@/agent/runtime";
import { SafetyGuardian } from "@/agent/safety-guardian";

/* ---------------------------------------------------------------- types */

export const NUDGE_TYPES = ["spoilage_suggestion", "checkin_reminder", "import_finished"] as const;
export type NudgeType = (typeof NUDGE_TYPES)[number];

/** An unsent nudge older than this is SKIPPED, never delivered late: its
 *  moment (the spoil window, that check-in week, that review backlog) has
 *  passed and stale advice is worse than none. */
export const NUDGE_STALE_DAYS = 3;

/** Upper bound of households per scan — the weekly-route starvation guard,
 *  same spirit: one slow household must not eat the cron budget. */
export const MAX_HOUSEHOLDS_PER_SCAN = 20;

export interface ShelfLifeEntry {
  id: string;
  category: string;
  daysMin: number;
  daysMax: number;
  match: string[];
  exclude: string[];
  sourceName: string;
}

export interface QuietHours {
  startMinute: number;
  endMinute: number;
}

/* ------------------------------------------------- shelf-life table load */

const SHELF_LIFE_FILE = "shelf_life.yaml";

let shelfLifeCache: { key: string; entries: ShelfLifeEntry[] } | null = null;

/**
 * Load rules/shelf_life.yaml (file ORDER = match priority). Fail-closed like
 * every other rule file: a malformed table throws, the scan refuses to
 * guess. Cached by file content hash so tests/dev edits take effect without
 * a restart.
 */
export function loadShelfLifeTable(dir: string = RULES_DIR): ShelfLifeEntry[] {
  const file = path.join(dir, SHELF_LIFE_FILE);
  if (!fs.existsSync(file)) {
    throw new Error(`shelf-life table missing: ${file} (PRD 6.2: rules are data)`);
  }
  const raw = fs.readFileSync(file, "utf8");
  const key = createHash("sha256").update(raw).digest("hex");
  if (shelfLifeCache && shelfLifeCache.key === key) return shelfLifeCache.entries;

  const doc = parseYaml(raw) as { rules?: unknown[] } | null;
  const list = Array.isArray(doc?.rules) ? doc.rules : null;
  if (!list) throw new Error(`${SHELF_LIFE_FILE}: expected a { rules: [...] } envelope`);
  const entries: ShelfLifeEntry[] = list.map((r, i) => {
    const row = r as Record<string, unknown>;
    const id = typeof row.id === "string" ? row.id : "";
    if (!id) throw new Error(`${SHELF_LIFE_FILE}: rule #${i} has no id`);
    const applies = (row.applies_to ?? {}) as Record<string, unknown>;
    const params = (row.params ?? {}) as Record<string, unknown>;
    const src = (row.source ?? {}) as Record<string, unknown>;
    const daysMin = Number(params.refrigerated_days_min);
    const daysMax = Number(params.refrigerated_days_max);
    if (!Number.isFinite(daysMin) || !Number.isFinite(daysMax) || daysMin < 1 || daysMax < daysMin) {
      throw new Error(`${SHELF_LIFE_FILE}: ${id} has bad refrigerated_days bounds`);
    }
    if (typeof src.name !== "string" || !src.name || typeof src.url !== "string" || !src.url) {
      throw new Error(`${SHELF_LIFE_FILE}: ${id} lacks source.name/source.url (CI gate 6.2)`);
    }
    const strList = (v: unknown): string[] =>
      Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
    const match = strList(row.match).map((s) => s.toLowerCase());
    if (match.length === 0) throw new Error(`${SHELF_LIFE_FILE}: ${id} matches nothing`);
    return {
      id,
      category: typeof applies.shelf_life === "string" ? applies.shelf_life : id,
      daysMin,
      daysMax,
      match,
      exclude: strList(row.exclude).map((s) => s.toLowerCase()),
      sourceName: src.name,
    };
  });
  const ids = new Set(entries.map((e) => e.id));
  if (ids.size !== entries.length) throw new Error(`${SHELF_LIFE_FILE}: duplicate rule ids`);
  shelfLifeCache = { key, entries };
  return entries;
}

/** First rule whose match list hits and whose exclude list does not. */
export function matchShelfLife(food: string, table: readonly ShelfLifeEntry[]): ShelfLifeEntry | null {
  const hay = food.toLowerCase();
  for (const e of table) {
    if (!e.match.some((m) => hay.includes(m))) continue;
    if (e.exclude.some((x) => hay.includes(x))) continue;
    return e;
  }
  return null;
}

/** AG03's "near spoiling" window, conservative by construction: it OPENS at
 *  daysMin-1 ("it keeps one more day" — the PRD's own example voice, and
 *  daysMin is already the lower bound of the USDA range) and closes at
 *  daysMin+1 so we nag at most three days, never after the food is out of
 *  its cited window. */
export function spoilageWindowHit(daysMin: number, ageDays: number): boolean {
  const open = Math.max(daysMin - 1, 0);
  return ageDays >= open && ageDays <= daysMin + 1;
}

/* ------------------------------------------------------- household scan */

export interface NudgeHouseholdResult {
  householdId: string;
  scheduled: number;
  deduped: number;
  sent: number;
  deferredQuiet: number;
  deferredCap: number;
  skipped: number;
}

/**
 * Insert one pending nudge unless `dedupeKey` already exists. scheduled_for
 * is CLAMPED HERE at creation time (quiet hours) — the delivery pass clamps
 * again, because settings can change between schedule and send.
 */
export async function scheduleNudge(
  db: Db,
  args: {
    householdId: string;
    tz: string;
    quiet: QuietHours;
    type: NudgeType;
    reason: Record<string, unknown>;
    dedupeKey: string;
    at: Date;
    earliest?: Date;
  },
): Promise<{ outcome: "scheduled" | "deduped"; id: string | null; scheduledFor: Date }> {
  const base = args.earliest && args.earliest > args.at ? args.earliest : args.at;
  const scheduledFor = nextAwakeInstant(args.tz, args.quiet, base);
  const inserted = await db
    .insert(nudge)
    .values({
      householdId: args.householdId,
      type: args.type,
      reason: JSON.stringify(args.reason).slice(0, 2000),
      dedupeKey: args.dedupeKey,
      scheduledFor,
    })
    .onConflictDoNothing({ target: nudge.dedupeKey })
    .returning({ id: nudge.id });
  const id = inserted[0]?.id ?? null;
  if (!id) {
    const [existing] = await db
      .select({ scheduledFor: nudge.scheduledFor })
      .from(nudge)
      .where(eq(nudge.dedupeKey, args.dedupeKey));
    return { outcome: "deduped", id: null, scheduledFor: existing?.scheduledFor ?? scheduledFor };
  }
  return { outcome: "scheduled", id, scheduledFor };
}

/* ------------------------------------------------------------ nudge copy */

/** Fixed templates (deterministic, audit-friendly). No guilt copy (NF-5),
 *  no health claims, no calorie talk; the food name comes from the
 *  household's own grocery list. */
export function nudgeCopy(type: NudgeType, reason: Record<string, unknown>): string | null {
  if (type === "spoilage_suggestion") {
    const food = String(reason.food ?? "food");
    const bought = String(reason.boughtDate ?? "earlier");
    const days = Number(reason.days ?? 0);
    const base = `Heads up — the ${food} you bought ${bought} is near the end of its USDA fridge window (${days} ${days === 1 ? "day" : "days"}).`;
    const recipeTitle = typeof reason.recipeTitle === "string" ? reason.recipeTitle : "";
    return recipeTitle
      ? `${base} You could use it in ${recipeTitle}; your Recipes tab has it.`
      : `${base} The Recipes tab has quick ways to use it.`;
  }
  if (type === "checkin_reminder") {
    const count = Number(reason.count ?? 1);
    return `Weekly activity check-in time — ${count} ${count === 1 ? "goal is" : "goals are"} waiting. Just tell me here: "met", "partly", or "not this week".`;
  }
  if (type === "import_finished") {
    const review = Number(reason.needsReview ?? 0);
    return review > 0
      ? `Your import finished — ${review} ${review === 1 ? "recipe needs" : "recipes need"} a quick look in the Recipes tab before planning with them.`
      : "Your import finished — everything parsed cleanly into the Recipes tab.";
  }
  return null;
}

/* ------------------------------------------------------------ the scan */

export interface NudgeScanResult {
  households: number;
  results: NudgeHouseholdResult[];
}

/**
 * The AG03 entry point: scan every unpaused household, schedule whatever
 * events are due (deduped), then deliver due nudges under the quiet-hours
 * and daily-cap rules. Transport-agnostic (the weekly-cycle constraint
 * again): /api/cron/nudges is the current caller; a VPS worker can drive the
 * exact same function.
 */
export async function runNudgeScan(
  db: Db,
  opts: { now?: () => Date; limit?: number; householdIds?: string[] } = {},
): Promise<NudgeScanResult> {
  const now = opts.now ?? (() => new Date());
  const rows = await db
    .select({ id: householdTable.id, timezone: householdTable.timezone })
    .from(householdTable)
    .where(
      and(
        eq(householdTable.agentPaused, false),
        opts.householdIds ? inArray(householdTable.id, opts.householdIds) : undefined,
      ),
    )
    .orderBy(asc(householdTable.id))
    .limit(opts.limit ?? MAX_HOUSEHOLDS_PER_SCAN);

  const results: NudgeHouseholdResult[] = [];
  for (const h of rows) {
    try {
      results.push(await scanHousehold(db, h.id, h.timezone ?? "UTC", now));
    } catch (e) {
      // Starvation guard, same policy as the weekly scan: one household's
      // failure never aborts the rest; the next scheduled fire retries.
      console.error(`[nudges] household scan failed: ${e instanceof Error ? e.message : String(e)}`);
      results.push({
        householdId: h.id,
        scheduled: 0,
        deduped: 0,
        sent: 0,
        deferredQuiet: 0,
        deferredCap: 0,
        skipped: 0,
      });
    }
  }
  return { households: rows.length, results };
}

async function scanHousehold(
  db: Db,
  householdId: string,
  tz: string,
  now: () => Date,
): Promise<NudgeHouseholdResult> {
  const at = now();
  const out: NudgeHouseholdResult = {
    householdId,
    scheduled: 0,
    deduped: 0,
    sent: 0,
    deferredQuiet: 0,
    deferredCap: 0,
    skipped: 0,
  };
  const settings = await loadAgentSettings(db, householdId);
  const quiet: QuietHours = { startMinute: settings.quietStartMinute, endMinute: settings.quietEndMinute };

  await scanSpoilage(db, householdId, tz, quiet, at, out);
  await scanCheckins(db, householdId, tz, quiet, at, out);
  await scanImports(db, householdId, tz, quiet, at, out);
  await deliverDue(db, householdId, tz, settings, now, out);
  return out;
}

/** Purchase-date math: grocery items with purchasedAt whose food matches the
 *  cited shelf-life table inside its window. One nudge per ITEM (dedupe
 *  includes the item id) — the item row is the event. */
async function scanSpoilage(
  db: Db,
  householdId: string,
  tz: string,
  quiet: QuietHours,
  at: Date,
  out: NudgeHouseholdResult,
): Promise<void> {
  const items = await db
    .select({
      id: groceryItem.id,
      food: groceryItem.food,
      purchasedAt: groceryItem.purchasedAt,
    })
    .from(groceryItem)
    .innerJoin(groceryList, eq(groceryItem.listId, groceryList.id))
    .innerJoin(planTable, eq(groceryList.planId, planTable.id))
    .where(and(eq(planTable.householdId, householdId), sql`${groceryItem.purchasedAt} is not null`));
  if (items.length === 0) return;

  const table = loadShelfLifeTable();
  // Cheapest first: exact duplicates by (dedupe key) collapse in the DB.
  for (const item of items.sort((a, b) => (a.id < b.id ? -1 : 1))) {
    const hit = matchShelfLife(item.food, table);
    if (!hit || !item.purchasedAt) continue;
    const ageDays = Math.floor((at.getTime() - item.purchasedAt.getTime()) / 86_400_000);
    if (!spoilageWindowHit(hit.daysMin, ageDays)) continue;
    const boughtDate = zonedTodayIso(item.purchasedAt, tz);
    const suggestion = await findUseSuggestion(db, householdId, item.food);
    const res = await scheduleNudge(db, {
      householdId,
      tz,
      quiet,
      type: "spoilage_suggestion",
      reason: {
        itemId: item.id,
        food: item.food.slice(0, 80),
        boughtDate,
        days: hit.daysMin,
        ruleId: hit.id,
        ...(suggestion ? { recipeId: suggestion.id, recipeTitle: suggestion.title } : {}),
      },
      dedupeKey: `spoil:${item.id}`,
      at,
    });
    if (res.outcome === "scheduled") out.scheduled += 1;
    else out.deduped += 1;
  }
}

/** "Suggest a use": a deterministic lookup in the household's OWN box — the
 *  first title-ordered recipe whose ingredient text contains a significant
 *  word of the grocery item. No ingredient match = no recipe named, the
 *  nudge still fires (the spoil window is the fact; the suggestion is
 *  garnish). Ingredient words are user import data: matched, never echoed
 *  further than the recipe title. */
async function findUseSuggestion(
  db: Db,
  householdId: string,
  food: string,
): Promise<{ id: string; title: string } | null> {
  const tokens = food
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter((w) => w.length >= 4 && !STOPWORDS.has(w));
  if (tokens.length === 0) return null;
  for (const token of tokens.slice(0, 3)) {
    const escaped = token.replace(/[%_\\]/g, (c) => `\\${c}`);
    const [found] = await db
      .select({ id: recipeTable.id, title: recipeTable.title })
      .from(recipeTable)
      .innerJoin(recipeIngredient, eq(recipeIngredient.recipeId, recipeTable.id))
      .where(
        and(
          eq(recipeTable.householdId, householdId),
          isNull(recipeTable.takedownAt),
          or(ilike(recipeIngredient.food, `%${escaped}%`), ilike(recipeIngredient.rawText, `%${escaped}%`)),
        ),
      )
      .orderBy(asc(recipeTable.title), asc(recipeTable.id))
      .limit(1);
    if (found) return found;
  }
  return null;
}

const STOPWORDS = new Set([
  "fresh", "frozen", "organic", "whole", "large", "small", "medium", "clove", "cloves",
  "head", "heads", "bunch", "bunches", "can", "cans", "jar", "jars", "bag", "bags",
  "pack", "packs", "pound", "pounds", "ounce", "ounces", "half", "quartered", "sliced",
  "diced", "chopped", "skinless", "boneless", "bone", "skin", "plain", "low", "fat",
  "free", "from", "with", "about", "your",
]);

/** EX02/AG03: goals exist for the current week with no check-in yet -> one
 *  reminder per week (dedupe is the week itself). Until WP-6.3's goal UI
 *  ships (E2), activity_goal rows can only exist from fixtures — the scan
 *  stays honest and silent for real households. */
async function scanCheckins(
  db: Db,
  householdId: string,
  tz: string,
  quiet: QuietHours,
  at: Date,
  out: NudgeHouseholdResult,
): Promise<void> {
  const weekStart = weekStartOf(at, tz);
  const rows = await db
    .select({ memberId: activityGoal.memberId })
    .from(activityGoal)
    .innerJoin(memberTable, and(eq(memberTable.id, activityGoal.memberId), eq(memberTable.householdId, householdId)))
    .where(eq(activityGoal.weekStart, weekStart))
    .limit(200);
  if (rows.length === 0) return;
  const checked = await db
    .select({ memberId: activityCheckin.memberId })
    .from(activityCheckin)
    .where(and(eq(activityCheckin.weekStart, weekStart), inArray(activityCheckin.memberId, rows.map((r) => r.memberId))));
  const answered = new Set(checked.map((c) => c.memberId));
  const outstanding = rows.filter((r) => !answered.has(r.memberId)).length;
  if (outstanding === 0) return;
  const res = await scheduleNudge(db, {
    householdId,
    tz,
    quiet,
    type: "checkin_reminder",
    reason: { weekStart, count: outstanding },
    dedupeKey: `checkin:${weekStart}`,
    at,
  });
  if (res.outcome === "scheduled") out.scheduled += 1;
  else out.deduped += 1;
}

/** CP01/AG03: recipes still awaiting review from recent imports -> one
 *  summary per household-local day (the PRD wants "import finished" events;
 *  with no job queue, the daily review backlog is the honest equivalent —
 *  same information, never nagging twice a day). */
async function scanImports(
  db: Db,
  householdId: string,
  tz: string,
  quiet: QuietHours,
  at: Date,
  out: NudgeHouseholdResult,
): Promise<void> {
  const [row] = await db
    .select({ count: sql<number>`count(*)::int`, latest: sql<string | null>`max(${recipeTable.createdAt})::text` })
    .from(recipeTable)
    .where(and(eq(recipeTable.householdId, householdId), eq(recipeTable.status, "needs_review")));
  const review = row?.count ?? 0;
  const latest = row?.latest ?? "";
  if (review === 0) return;
  const dayKey = zonedTodayIso(at, tz);
  const res = await scheduleNudge(db, {
    householdId,
    tz,
    quiet,
    type: "import_finished",
    reason: { needsReview: review, latestBatch: latest },
    dedupeKey: `import:${dayKey}`,
    at,
  });
  if (res.outcome === "scheduled") out.scheduled += 1;
  else out.deduped += 1;
}

/* ------------------------------------------------------------ delivery */

async function deliverDue(
  db: Db,
  householdId: string,
  tz: string,
  settings: AgentSettingsView,
  now: () => Date,
  out: NudgeHouseholdResult,
): Promise<void> {
  const at = now();
  const due = await db
    .select()
    .from(nudge)
    .where(and(eq(nudge.householdId, householdId), eq(nudge.status, "pending"), lt(nudge.scheduledFor, at)))
    .orderBy(asc(nudge.scheduledFor), asc(nudge.id))
    .limit(10);
  if (due.length === 0) return;

  const staleBefore = new Date(at.getTime() - NUDGE_STALE_DAYS * 86_400_000);
  const dayStart = zonedWallToUtc(tz, zonedTodayIso(at, tz), 0);
  const dayEnd = zonedWallToUtc(tz, addDaysIso(zonedTodayIso(at, tz), 1), 0);

  for (const row of due) {
    if (row.createdAt < staleBefore) {
      await db.update(nudge).set({ status: "skipped" }).where(eq(nudge.id, row.id));
      out.skipped += 1;
      continue;
    }
    // AG03 AC, part 1: never during quiet hours.
    if (quietNow(tz, settings, at)) {
      await db
        .update(nudge)
        .set({ scheduledFor: nextAwakeInstant(tz, quietOf(settings), new Date(at.getTime() + 60_000)) })
        .where(eq(nudge.id, row.id));
      out.deferredQuiet += 1;
      continue;
    }
    // AG03 AC, part 2: never above the household's daily cap (cap 0 = off).
    const sentToday = await countSentToday(db, householdId, dayStart, dayEnd);
    if (sentToday >= settings.nudgeCapPerDay) {
      const wakeTomorrow = wakeTomorrowInstant(tz, settings, at);
      await db.update(nudge).set({ scheduledFor: wakeTomorrow }).where(eq(nudge.id, row.id));
      out.deferredCap += 1;
      continue;
    }
    const sent = await sendOne(db, householdId, row.id, row.type, row.reason, at);
    if (sent) out.sent += 1;
    else out.skipped += 1;
  }
}

/** Returns true when the message reached the household; false when the
 *  Guardian flagged our own template (skip + audit, never rephrase). */
async function sendOne(
  db: Db,
  householdId: string,
  nudgeId: string,
  type: string,
  reason: string | null,
  at: Date,
): Promise<boolean> {
  let parsed: Record<string, unknown> = {};
  try {
    parsed = reason ? (JSON.parse(reason) as Record<string, unknown>) : {};
  } catch {
    parsed = {};
  }
  const copy = nudgeCopy(type as NudgeType, parsed);
  const runId = await startRun(db, {
    householdId,
    agent: "coordinator",
    mode: "event",
    triggerRef: `nudge:${nudgeId}`,
  });
  if (!copy) {
    await finishRun(db, runId, "blocked", 0, 0);
    await db.update(nudge).set({ status: "skipped" }).where(eq(nudge.id, nudgeId));
    return false;
  }
  const runtime = new AgentRuntime(householdId, "household");
  const trigger: "spoilage_alert" | "checkin_due" | "import_finished" =
    type === "spoilage_suggestion"
      ? "spoilage_alert"
      : type === "checkin_reminder"
        ? "checkin_due"
        : "import_finished";
  const ec = runtime.createContext(runId, "event", trigger, "");
  const guardian = new SafetyGuardian(ec);
  const members = await guardianMembersFor(db, householdId);
  const check = await guardian.checkOutputMessage(`nudge-${nudgeId}`, copy, members);
  await recordGuardianDecision(db, {
    runId,
    stage: "output",
    verdict: check.decision,
    reasonCode: check.failedChecks.length > 0 ? check.failedChecks.join("; ").slice(0, 500) : null,
  });
  if (check.decision !== "pass") {
    await finishRun(db, runId, "blocked", 0, 0);
    await db.update(nudge).set({ status: "skipped" }).where(eq(nudge.id, nudgeId));
    return false;
  }
  const conversationId = await conversationFor(db, householdId);
  await recordMessage(db, { conversationId, householdId, role: "assistant", content: copy });
  await db.update(nudge).set({ status: "sent", sentAt: at }).where(eq(nudge.id, nudgeId));
  await finishRun(db, runId, "completed", 0, 0);
  return true;
}

async function countSentToday(db: Db, householdId: string, dayStart: Date, dayEnd: Date): Promise<number> {
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(nudge)
    .where(
      and(
        eq(nudge.householdId, householdId),
        eq(nudge.status, "sent"),
        gte(nudge.sentAt, dayStart),
        lt(nudge.sentAt, dayEnd),
      ),
    );
  return row?.count ?? 0;
}

function quietOf(s: AgentSettingsView): QuietHours {
  return { startMinute: s.quietStartMinute, endMinute: s.quietEndMinute };
}

/** The cap waits for TOMORROW's waking boundary (today's has already been
 *  reached or passed — we are inside waking hours if we got here). */
function wakeTomorrowInstant(tz: string, s: AgentSettingsView, at: Date): Date {
  const q = quietOf(s);
  const localToday = zonedTodayIso(at, tz);
  if (q.startMinute === q.endMinute) {
    // No quiet window configured: just wait out the day boundary (the cap is
    // per household-local day, so next midnight + a minute re-arms).
    return zonedWallToUtc(tz, addDaysIso(localToday, 1), 0, 1);
  }
  const base = zonedWallToUtc(tz, addDaysIso(localToday, 1), Math.floor(q.endMinute / 60), q.endMinute % 60);
  const quietNextDay = nextAwakeInstant(tz, q, new Date(base.getTime() + 60_000));
  return quietNextDay > base ? quietNextDay : base;
}

function quietNow(tz: string, s: AgentSettingsView, at: Date): boolean {
  return isQuietMinute(localMinuteOfDay(at, tz), quietOf(s));
}

/** Household-local Monday of the week containing `at`. weekStartFor lives in
 *  firstPlan and is UTC-day based; for the check-in key the household-local
 *  date is the one the family sees, so derive from zonedTodayIso. */
export function weekStartOf(at: Date, tz: string): string {
  const iso = zonedTodayIso(at, tz);
  const shift = (new Date(`${iso}T12:00:00Z`).getUTCDay() + 6) % 7;
  return addDaysIso(iso, -shift);
}
