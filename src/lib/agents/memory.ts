/**
 * WP-4.8 / AG04 (R3) — Structured preference memory (PRD 7.5).
 *
 * PRD 7.5 is the contract this file implements:
 *  - "Structured preference memory only" — a closed set of entry types, no
 *    free-form health prose (L522).
 *  - "No health facts in memory. Allergies, conditions and measurements live
 *    only in the encrypted health tables (5.2) and are reached through
 *    get_member_summary. `write_memory` rejects entries mentioning a listed
 *    allergen, condition or body measurement and tells the agent to use the
 *    review card flow instead." (L523)
 *  - The "What your planner knows" page lists every entry WITH ITS SOURCE and
 *    the User edits or deletes each one (L524) — hence list/edit/softDelete
 *    here, exposed by /api/memory and rendered in the Household settings tab.
 *
 * The rejection is deliberately conservative: it matches the canonical allergen
 * and condition vocabularies (src/lib/health/enums — the "listed" lists the PRD
 * refers to) plus their common synonyms, and it scans every string in the
 * entry (type, value leaves, source). A recipe named "Peanut Butter Cups" is
 * therefore blocked as a memory entry even though nobody's allergy is being
 * stated. That is the safe side of the trade: a false block costs the agent one
 * learned preference and points it at the review card, a false pass would put a
 * health fact into an unencrypted table the User can read in plain text.
 */
import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import { memoryEntry, member as memberTable, recipe as recipeTable } from "../../../db/schema";
import { ALLERGENS, CONDITIONS } from "../health/enums";
import type { Db } from "../db";
import { recipeWeightKey, resetScoringWeight } from "./weights";

/** PRD 7.5's examples plus the plan-learner kinds (L367). Anything else is a
 *  shape this store cannot vouch for, so it is refused rather than stored. */
export const MEMORY_TYPES = [
  "dislike",
  "like",
  "cuisine_preference",
  "recipe_preference",
  "weeknight_pattern",
  "note",
] as const;
export type MemoryType = (typeof MEMORY_TYPES)[number];

export const MEMORY_SOURCE_MAX = 120;
export const MEMORY_VALUE_TEXT_MAX = 240;

export type HealthFactCategory = "allergen" | "condition" | "measurement";

export interface HealthFactHit {
  category: HealthFactCategory;
  /** The vocabulary term that matched, as listed in the source of truth. */
  term: string;
}

/** Synonyms a human would type for the same fact. The canonical lists stay the
 *  authority; these only widen the net (never narrow it). */
const ALLERGEN_SYNONYMS: Record<string, string[]> = {
  milk: ["dairy", "lactose", "cheese", "butter", "yogurt", "yoghurt"],
  egg: ["eggs", "mayo", "mayonnaise"],
  fish: ["tuna", "salmon", "cod", "anchovy", "anchovies"],
  "crustacean shellfish": ["shrimp", "prawn", "crab", "lobster", "shellfish"],
  "tree nuts": ["almond", "walnut", "cashew", "pistachio", "hazelnut", "pecan"],
  peanuts: ["peanut", "groundnut", "goober"],
  wheat: ["gluten", "flour", "bread", "pasta", "semolina"],
  soy: ["soya", "tofu", "edamame", "soybean"],
  sesame: ["sesame seeds", "tahini", "tzatziki"],
};

const CONDITION_SYNONYMS: Record<string, string[]> = {
  "type 1 diabetes": ["t1d", "type-one diabetes", "insulin-dependent", "insulin dependent"],
  "type 2 diabetes": ["t2d", "type-two diabetes"],
  prediabetes: ["pre-diabetes", "pre diabetes"],
  hypertension: ["high blood pressure", "blood pressure"],
  "chronic kidney disease": ["ckd", "kidney disease", "kidney failure", "renal failure"],
  "heart failure": ["congestive heart failure", "cardiac failure", "heart disease"],
  "high cholesterol": ["hyperlipidemia", "cholesterol"],
  "celiac disease": ["celiac", "coeliac"],
  pregnancy: ["pregnant", "expecting", "prenatal"],
  breastfeeding: ["breastfeeding", "breast-feeding", "nursing", "lactating"],
  "eating-disorder history": ["eating disorder", "anorexia", "bulimia", "orthorexia", "ed recovery"],
  "takes medication with food interactions": ["food interactions", "warfarin", "maoi"],
  other: [],
};

/** Body-measurement language: a number with a unit, or the words themselves.
 *  PRD 7.5 says "body measurement"; NF-P5 says raw values never enter agent
 *  context, so any of these in memory is the leak this guard prevents. */
const MEASUREMENT_PATTERNS: RegExp[] = [
  /\b bmi\b/i,
  /\bbody ?mass index\b/i,
  /\bbody fat\b/i,
  /\bwaist ?line\b/i,
  /\bweight(kg|loss|gain)?\b/i,
  /\b\d+(\.\d+)?\s?(kg|kgs|kilograms?|lbs?|pounds?|stones?|st)\b/i,
  /\b\d+(\.\d+)?\s?(cm|centimet(?:er|re)s?|mm|inches?|in)\b/i,
  /\b\d+(\.\d+)?\s?calories\b/i,
  /\b\d+(\.\d+)?\s?kcal\b/i,
];

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const ALLERGEN_TERMS: [string, RegExp][] = ALLERGENS.flatMap((listed) =>
  [listed, ...(ALLERGEN_SYNONYMS[listed] ?? [])].map((term) => [
    listed,
    new RegExp(`\\b${escapeRegExp(term)}\\b`, "i"),
  ] as [string, RegExp]),
).concat(
  // Singular/plural of the listed forms themselves ("peanut" for "peanuts").
  ALLERGENS.map((listed) => [
    listed,
    new RegExp(`\\b${escapeRegExp(listed.replace(/s$/, ""))}s?\\b`, "i"),
  ] as [string, RegExp]),
);

const CONDITION_TERMS: [string, RegExp][] = CONDITIONS.flatMap((listed) =>
  [listed, ...(CONDITION_SYNONYMS[listed] ?? [])].map((term) => [
    listed,
    new RegExp(`\\b${escapeRegExp(term)}\\b`, "i"),
  ] as [string, RegExp]),
);

/** Every health fact mentioned in a blob of agent-writable text. */
export function findHealthFacts(text: string): HealthFactHit[] {
  const hits: HealthFactHit[] = [];
  const seen = new Set<string>();
  const push = (h: HealthFactHit) => {
    const k = `${h.category}:${h.term}`;
    if (!seen.has(k)) {
      seen.add(k);
      hits.push(h);
    }
  };
  for (const [listed, re] of ALLERGEN_TERMS) if (re.test(text)) push({ category: "allergen", term: listed });
  for (const [listed, re] of CONDITION_TERMS) if (re.test(text)) push({ category: "condition", term: listed });
  for (const re of MEASUREMENT_PATTERNS) {
    const m = text.match(re);
    if (m) push({ category: "measurement", term: m[0].trim() });
  }
  return hits;
}

/** Flattens every string an entry could hide a fact in: the type tag, the
 *  source label and every string leaf of the structured value. */
export function entryText(type: string, value: unknown, source: string): string {
  const parts: string[] = [type, source];
  const walk = (v: unknown) => {
    if (typeof v === "string") parts.push(v);
    else if (typeof v === "number" || typeof v === "boolean") parts.push(String(v));
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === "object") Object.values(v).forEach(walk);
  };
  walk(value);
  return parts.join(" \u00b6 ");
}

/** The refusal PRD 7.5 asks for: rejected, with the redirect to the review card. */
export class MemoryHealthFactRejected extends Error {
  readonly code = "memory_health_fact" as const;
  constructor(readonly hits: HealthFactHit[]) {
    super(
      `memory entries cannot mention health facts (${hits
        .map((h) => `${h.category}: ${h.term}`)
        .join(", ")}). Allergies, conditions and measurements belong in the member profile: ` +
        "use the review card flow (create_or_update_member) so the User confirms them.",
    );
    this.name = "MemoryHealthFactRejected";
  }
}

export class MemoryError extends Error {
  constructor(
    readonly code: "not_found" | "bad_type" | "bad_value" | "bad_source" | "not_allowed",
    message: string,
  ) {
    super(message);
    this.name = "MemoryError";
  }
}

export interface MemoryDraft {
  householdId: string;
  memberId?: string | null;
  type: string;
  value: unknown;
  source: string;
}

export interface MemoryView {
  id: string;
  memberId: string | null;
  memberName: string | null;
  type: string;
  value: unknown;
  source: string;
  createdAt: string;
  /** Dish title resolved from the recipe box when the entry references a recipe
   *  (memory stores the reference, never the title — see review.ts). */
  recipeName: string | null;
}

function assertText(value: unknown, max: number, code: MemoryError["code"], label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new MemoryError(code, `${label} must be a non-empty string`);
  }
  if (value.length > max) throw new MemoryError(code, `${label} is longer than ${max} characters`);
  return value.trim();
}

function guard(text: string): void {
  const hits = findHealthFacts(text);
  if (hits.length > 0) throw new MemoryHealthFactRejected(hits);
}

function validate(draft: MemoryDraft): { type: MemoryType; value: Record<string, unknown> | string; source: string } {
  if (!MEMORY_TYPES.includes(draft.type as MemoryType)) {
    throw new MemoryError("bad_type", `memory type must be one of: ${MEMORY_TYPES.join(", ")}`);
  }
  const source = assertText(draft.source, MEMORY_SOURCE_MAX, "bad_source", "memory source");
  if (typeof draft.value === "string") {
    const text = assertText(draft.value, MEMORY_VALUE_TEXT_MAX, "bad_value", "memory value");
    guard(entryText(draft.type, text, source));
    return { type: draft.type as MemoryType, value: text, source };
  }
  if (!draft.value || typeof draft.value !== "object") {
    throw new MemoryError("bad_value", "memory value must be a string or a structured object");
  }
  const json = JSON.stringify(draft.value);
  if (json.length > 2000) throw new MemoryError("bad_value", "memory value object is too large");
  guard(entryText(draft.type, draft.value, source));
  return { type: draft.type as MemoryType, value: draft.value as Record<string, unknown>, source };
}

/** Insert a preference entry. The health-fact guard runs BEFORE the insert and
 *  there is no path around it — every writer (agent tool, reviewer run, User
 *  edit) goes through this function. */
export async function writeMemoryEntry(db: Db, draft: MemoryDraft): Promise<MemoryView> {
  const { type, value, source } = validate(draft);
  if (draft.memberId) {
    const [m] = await db
      .select({ id: memberTable.id })
      .from(memberTable)
      .where(and(eq(memberTable.id, draft.memberId), eq(memberTable.householdId, draft.householdId)));
    if (!m) throw new MemoryError("not_found", "that member is not in this household");
  }
  const [row] = await db
    .insert(memoryEntry)
    .values({
      householdId: draft.householdId,
      memberId: draft.memberId ?? null,
      type,
      value: value as Record<string, unknown>,
      source,
    })
    .returning();
  return toView(row, null);
}

type EntryRow = typeof memoryEntry.$inferSelect;

function toView(row: EntryRow, memberName: string | null, recipeName: string | null = null): MemoryView {
  return {
    id: row.id,
    memberId: row.memberId,
    memberName,
    type: row.type,
    value: row.value,
    source: row.source,
    createdAt: row.createdAt.toISOString(),
    recipeName,
  };
}

/** The recipeId an entry references, if it references one. */
function referencedRecipeId(value: unknown): string | null {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const rid = (value as Record<string, unknown>).recipeId;
    if (typeof rid === "string" && rid.length > 0) return rid;
  }
  return null;
}

/** Active entries, newest first — the data behind "What your planner knows".
 *  Recipe references are resolved to titles here, at read time, so the stored
 *  entry never carries free text about a dish. */
export async function listMemory(db: Db, householdId: string): Promise<MemoryView[]> {
  const rows = await db
    .select({ entry: memoryEntry, memberName: memberTable.name })
    .from(memoryEntry)
    .leftJoin(memberTable, eq(memoryEntry.memberId, memberTable.id))
    .where(and(eq(memoryEntry.householdId, householdId), isNull(memoryEntry.deletedAt)))
    .orderBy(desc(memoryEntry.createdAt));

  const ids = [...new Set(rows.map((r) => referencedRecipeId(r.entry.value)).filter((v): v is string => !!v))];
  const titles = new Map<string, string>();
  if (ids.length > 0) {
    const found = await db
      .select({ id: recipeTable.id, title: recipeTable.title })
      .from(recipeTable)
      .where(inArray(recipeTable.id, ids));
    for (const f of found) titles.set(f.id, f.title);
  }
  return rows.map((r) =>
    toView(r.entry, r.memberName, titles.get(referencedRecipeId(r.entry.value) ?? "") ?? null),
  );
}

export async function editMemoryEntry(
  db: Db,
  householdId: string,
  id: string,
  patch: { type?: string; value?: unknown; source?: string },
): Promise<MemoryView> {
  const [existing] = await db
    .select()
    .from(memoryEntry)
    .where(and(eq(memoryEntry.id, id), eq(memoryEntry.householdId, householdId), isNull(memoryEntry.deletedAt)));
  if (!existing) throw new MemoryError("not_found", "no memory entry with that id for this household");
  const updated = validate({
    householdId,
    memberId: existing.memberId,
    type: patch.type ?? existing.type,
    value: patch.value !== undefined ? patch.value : existing.value,
    source: patch.source ?? existing.source,
  });
  const [row] = await db
    .update(memoryEntry)
    .set({ type: updated.type, value: updated.value as Record<string, unknown>, source: updated.source })
    .where(eq(memoryEntry.id, id))
    .returning();
  return toView(row, null);
}

/** Soft delete: the User's "forget this" on the planner-knows page. Rows stay
 *  for the audit trail until PV03 erasure removes them with the household. */
export async function deleteMemoryEntry(db: Db, householdId: string, id: string, now = new Date()): Promise<void> {
  const [row] = await db
    .select({ id: memoryEntry.id })
    .from(memoryEntry)
    .where(and(eq(memoryEntry.id, id), eq(memoryEntry.householdId, householdId), isNull(memoryEntry.deletedAt)));
  if (!row) throw new MemoryError("not_found", "no memory entry with that id for this household");
  await db.update(memoryEntry).set({ deletedAt: now }).where(eq(memoryEntry.id, id));
}

/** The USER's Forget, PRD 5.6 L367 read whole: the plan learner writes
 *  memory entries AND the paired weight, and the entry is what the User was
 *  promised control over — so forgetting the LAST active entry that still
 *  references a dish also resets that dish's learned weight. Anything less
 *  hides a numeric effect the User just deleted the only trace of.
 *
 *  Deliberately NOT used by the undo path (revertWriteMemory calls
 *  deleteMemoryEntry): an undone agent action must only remove the row that
 *  action created, while the weight it paired with has its own undo record
 *  (PRD 7.8). One trigger, one semantic. */
export async function forgetMemoryEntry(
  db: Db,
  householdId: string,
  id: string,
  now = new Date(),
): Promise<{ deletedId: string; orphanedWeightKey: string | null }> {
  const [row] = await db
    .select()
    .from(memoryEntry)
    .where(and(eq(memoryEntry.id, id), eq(memoryEntry.householdId, householdId), isNull(memoryEntry.deletedAt)));
  if (!row) throw new MemoryError("not_found", "no memory entry with that id for this household");
  const recipeId = referencedRecipeId(row.value);
  await deleteMemoryEntry(db, householdId, id, now);
  let orphanedWeightKey: string | null = null;
  if (recipeId) {
    const remaining = await db
      .select({ value: memoryEntry.value })
      .from(memoryEntry)
      .where(and(eq(memoryEntry.householdId, householdId), isNull(memoryEntry.deletedAt)));
    const stillReferenced = remaining.some((r) => referencedRecipeId(r.value) === recipeId);
    if (!stillReferenced) {
      const removed = await resetScoringWeight(db, householdId, recipeWeightKey(recipeId));
      // Report a reset only when a row actually went away — a household whose
      // last entry pre-dates any weight (or whose weight was undone earlier)
      // must not be told something changed.
      if (removed > 0) orphanedWeightKey = recipeWeightKey(recipeId);
    }
  }
  return { deletedId: id, orphanedWeightKey };
}

/** True when an equivalent entry already exists — keeps a weekly review from
 *  stacking up the same learning on top of itself. */
export async function hasEquivalentMemory(
  db: Db,
  householdId: string,
  type: string,
  value: unknown,
): Promise<boolean> {
  const rows = await db
    .select()
    .from(memoryEntry)
    .where(and(eq(memoryEntry.householdId, householdId), eq(memoryEntry.type, type), isNull(memoryEntry.deletedAt)));
  const key = stableKey(value);
  return rows.some((r) => stableKey(r.value) === key);
}

function stableKey(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableKey).sort().join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .map(([k, v]) => `${k}=${stableKey(v)}`)
      .sort()
      .join(",")}}`;
  }
  return String(value);
}
