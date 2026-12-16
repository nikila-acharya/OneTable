/**
 * R3 slice B (WP-4.5) — the Household Setup agent on the R1 runtime.
 *
 * The PRD's shape for agent 2: "conversational setup with review cards". This
 * module is the conversational half — deterministic, offline, auditable:
 *
 *  1. Parse what the household actually SAID into member-profile fields
 *     (name, birth month, sex, activity level, diet pattern, likes, dislikes).
 *     No LLM sits in the write path: an invented birth month would silently
 *     change every energy target for a child, so a missing field is ASKED
 *     for, never guessed — an age statement keeps the honest year and asks
 *     the month.
 *  2. Multi-turn collection: the question this module returns carries the
 *     `Setup:` marker in the assistant turn the chat route persists, so the
 *     NEXT delegate call folds the user's follow-up answers (and only those
 *     since the question) into a complete profile.
 *  3. Propose: the write goes through the registry's P-level
 *     `create_or_update_member` (src/lib/members/tools.ts) — nothing changes
 *     until the household approves the review card in the Inbox, and apply
 *     re-runs every validator plus the PV01 consent gate.
 *
 * HARD RED LINE (PRD 7.2 X-level row `set_allergies_or_conditions`): allergy,
 * condition and measurement words are DETECTED but never carried into a
 * proposal — the reply points to the Health screen where the human types them
 * through the consent flow. A profile proposal from chat can only ever touch
 * name/birthYm/sex/activityLevel/dietPattern/likes/dislikes.
 */
import type { ToolRegistry, ToolCallOutcome } from "../../../agent/tools/registry";
import type { DelegationResult } from "@/agent/runtime";
import type { SpecialistOutput, SpecialistProposal, SpecialistTask } from "@/agent/coordinator";
import type { Db } from "../db";
import { listMessages } from "./persistence";
import { listMembers } from "../members/service";
import { ACTIVITY_LEVELS, type MemberProfile, type ActivityLevel, type DietPattern, type Sex } from "../members/types";

/** Marker inside the assistant turn; the continuation fold looks for it. */
export const SETUP_MARKER = "Setup:";

const MONTHS: Record<string, number> = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4,
  may: 5, jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8,
  sep: 9, sept: 9, september: 9, oct: 10, october: 10, nov: 11, november: 11,
  dec: 12, december: 12,
};

/** Tokens a name regex could plausibly swallow but that are never a name here. */
const NAME_STOPWORDS = new Set([
  "a", "add", "all", "an", "and", "any", "baby", "born", "bring", "child",
  "children", "create", "daughter", "for", "from", "had", "has", "help", "i",
  "import", "in", "is", "kid", "kids", "me", "member", "my", "name", "need",
  "new", "no", "not", "of", "onboard", "our", "person", "plan", "please",
  "recipe", "recipes", "register", "set", "someone", "son", "teen", "teenager",
  "that", "the", "their", "them", "there", "this", "to", "us", "we", "what",
  "who", "wife", "will", "with", "want",
]);

/** Words the leading-capital rule must never read as a name. */
const LEADING_CAPITAL_STOPS = new Set([
  "he", "she", "they", "it", "the", "my", "our", "there", "italian", "indian",
  "what", "i", "add", "create", "register", "plan", "import",
]);

export interface ParsedSetup {
  /** Candidate person names in mention order (last = most recent). */
  names: string[];
  birthYm?: string;
  /** Birth YEAR is known from an age statement but the month is not — ask it. */
  birthMonthMissing: boolean;
  /** Year implied by an age statement while the month is still missing. */
  birthYearHint?: number;
  sex?: Sex;
  activityLevel?: ActivityLevel;
  dietPattern?: DietPattern;
  likes: string[];
  dislikes: string[];
  /** Health/medical vocabulary seen — triggers the X red line, never a payload field. */
  healthMentioned: boolean;
  /** The message looks like bringing a NEW person into the household. */
  addIntent: boolean;
}

function dedupe(items: string[]): string[] {
  return [...new Set(items)];
}

/** Segments that begin with a taste verb belong to the OTHER verb's clause
 *  ("hates X, loves Y" splits inside the hate-capture) — never store them. */
const FOREIGN_TASTE_VERB = /^(?:loves?|loved|likes?|liked|really\s+like|hates?|hating|dislikes?|adore|prefers?)\b/;

/** Clean a taste phrase into stored tags: lowercase, bounded, junk stripped. */
function tasteItems(raw: string): string[] {
  return raw
    .split(/\s*(?:,| and )\s*/i)
    .map((part) =>
      part
        .toLowerCase()
        .replace(/[.!?'"]+$/g, "")
        .replace(/^(?:to\s+)?(?:eat|eating|drink|drinking|have|food)\s+/i, "")
        .replace(/^(?:any|all|really|very|so|a\s+lot\s+of|lots\s+of)\s+/i, "")
        .replace(/^(?:that|this|the|these|those)\s+/i, "")
        .trim()
        .slice(0, 40)
        .trim(),
    )
    .filter(
      (item) =>
        item.length >= 2 &&
        !FOREIGN_TASTE_VERB.test(item) &&
        !["it", "them", "that", "this", "food", "plan", "plans", "meal", "meals", "recipe", "recipes", "week", "app", "you", "yours", "thanks", "thank", "too", "also", "instead"].includes(item),
    )
    .slice(0, 6);
}

const HEALTH_RE =
  /\ballerg\w*|\bcoeliac\b|\bceliac\b|\bdiabet\w*|\binsulin\b|\bkidney|\bckd\b|blood\s+pressure|hypertension|cholesterol|pregnan\w*|eating\s+disorder|anorexia|bulimia|\bmedication\b|\bmeds\b|\bheight\b|\bweight\b|\bbmi\b/i;

const ADD_RE =
  /\b(add|create|register|onboard)\b|\bnew\s+(member|person|child|kid)\b|\bmy\s+(son|daughter|kid|child|baby|boy|girl|teen|teenager|wife|husband|partner|mother|father|brother|sister)\b/i;

const MONTH_ALT =
  "jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?";

function birthFromMonthYear(monthToken: string | undefined, yearToken: string | undefined, at: Date): string | undefined {
  const month = monthToken ? MONTHS[monthToken.toLowerCase()] : undefined;
  const year = Number(yearToken);
  if (!month || !Number.isFinite(year) || year < 1900 || year > at.getFullYear()) return undefined;
  return `${year}-${String(month).padStart(2, "0")}`;
}

/**
 * Extract profile facts from one blob of text (one message, or the fold of a
 * multi-turn collection). Deliberately conservative: an ambiguous token is
 * ASKED about in the next turn, not adopted.
 */
export function parseSetupMessage(text: string, now: () => Date = () => new Date()): ParsedSetup {
  const at = now();
  const out: ParsedSetup = {
    names: [],
    birthMonthMissing: false,
    likes: [],
    dislikes: [],
    healthMentioned: HEALTH_RE.test(text),
    addIntent: ADD_RE.test(text),
  };

  // --- names ---------------------------------------------------------------
  const seen = new Set<string>();
  const pushName = (candidate: string | undefined) => {
    if (!candidate) return;
    const name = candidate.replace(/["']/g, "").trim();
    if (name.length < 2 || name.length > 30) return;
    if (NAME_STOPWORDS.has(name.toLowerCase())) return;
    if (!/^[A-Za-z][A-Za-z' -]*$/.test(name)) return;
    const key = name.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.names.push(name);
  };
  for (const m of text.matchAll(/\bnamed\s+["']?([A-Za-z][A-Za-z']{1,29})/gi)) pushName(m[1]);
  for (const m of text.matchAll(/\bname(?:'?s|\s+is)\s+["']?([A-Za-z][A-Za-z']{1,29})/gi)) pushName(m[1]);
  // "my son Alex" — a capitalised token after a relation word reads as a name;
  // a lowercase one stays ambiguous and is skipped (the question loop asks).
  for (const m of text.matchAll(
    /\b(?:son|daughter|kid|child|baby|boy|girl|teenager|teen|wife|husband|partner|mother|father|brother|sister)\s+(?:named\s+)?([A-Z][a-z]{1,29})/g,
  )) pushName(m[1]);
  // "Please add Joy (girl, born March 2019, lightly active)" — the one-shot
  // apposition form: an add verb, a leading-capital token, and an inline
  // profile in parentheses. The human still reviews the card.
  for (const m of text.matchAll(/\badd\s+(?:a\s+|the\s+|new\s+|member\s+|person\s+)*([A-Z][a-z']{1,29})\s*\(/gi)) pushName(m[1]);
  // Quoted names anywhere: add "Sam"
  for (const m of text.matchAll(/["']([A-Za-z][A-Za-z' ]{1,29})["']/g)) pushName(m[1]);
  // Person-before-taste-verb: "Theo hates okra", "Mia loves dosa" — an
  // animate subject of a taste/allergy verb. A vegetable-word false positive
  // ("Kale hates me") can only ever produce an honest "I don't know Kale"
  // question, never a wrong write.
  for (const m of text.matchAll(
    /\b([A-Z][a-z]{2,29})\s+(?:really\s+)?(?:hat(?:es?|ed)|love[sd]?|like[sd]?|won'?t|doesn'?t|is\s+allergic|has\s+allerg\w*)\b/g,
  )) pushName(m[1]);
  // "Sam is 9" / "Add member Sam, born ..." — leading capital followed by a
  // person continuation. Trusted only when the message is about a person, so
  // capitalised nouns elsewhere ("Italian") never become names.
  if (ADD_RE.test(text) || /\bborn\b|\bage\b|\baged\b|\d{1,2}\s*(?:years?\s*old|y\.?o\.?)/i.test(text)) {
    for (const m of text.matchAll(
      /(?:^|[.!?]\s+|\badd(?:\s+(?:member|person))?\s+|\bmember\s+)([A-Z][a-z]{1,29})\s*(?:is|was|,)\s+(?:born|aged|a?\s?\d)/g,
    )) {
      const token = m[1] ?? "";
      if (!LEADING_CAPITAL_STOPS.has(token.toLowerCase())) pushName(token);
    }
  }

  // --- birth month -----------------------------------------------------------
  const iso =
    text.match(/\bborn\s+([0-9]{4})-([0-9]{2})\b/i) ??
    text.match(/\bbirth(?:\s+month)?\D{0,14}([0-9]{4})-([0-9]{2})/i);
  if (iso) {
    const year = Number(iso[1]);
    const month = Number(iso[2]);
    if (month >= 1 && month <= 12 && year >= 1900 && year <= at.getFullYear()) {
      out.birthYm = `${year}-${String(month).padStart(2, "0")}`;
    }
  }
  if (!out.birthYm) {
    const monthName = text.match(
      new RegExp(`\\bborn\\b[^.!?\\n]*?\\b(${MONTH_ALT})\\.?,?\\s*(?:of\\s+)?([0-9]{4})\\b`, "i"),
    );
    if (monthName) out.birthYm = birthFromMonthYear(monthName[1], monthName[2], at);
  }
  if (!out.birthYm) {
    // Answer turn: bare "June 2016" (no "born" needed).
    const bare = text.match(new RegExp(`(?:^|[\\s,(])(${MONTH_ALT})\\s+([0-9]{4})(?=[\\s).,!?]|$)`, "i"));
    if (bare) out.birthYm = birthFromMonthYear(bare[1], bare[2], at);
  }
  if (!out.birthYm) {
    // Age only → the year is derivable but the MONTH is not: never guess one.
    const age =
      text.match(/\b(\d{1,2})\s*(?:years?\s*old|y\.?o\.?)\b/i) ??
      text.match(/\b(?:he|she|they)'s\s+(\d{1,2})\b/i);
    if (age) {
      const years = Number(age[1]);
      if (years >= 0 && years <= 120) {
        out.birthMonthMissing = true;
        out.birthYearHint = at.getFullYear() - years;
      }
    }
  }

  // --- sex -------------------------------------------------------------------
  const male = /\bson\b|\bboy\b|\bmale\b|\bhe\b|\bhis\b|\bhim\b/i.test(text);
  const female = /\bdaughter\b|\bgirl\b|\bfemale\b|\bshe\b|\bher\b/i.test(text);
  if (male && !female) out.sex = "male";
  else if (female && !male) out.sex = "female";
  else if (/\bnon[- ]binary\b|\bthey\/them\b/i.test(text)) out.sex = "other";
  else if (/\bprefer not\b|\bunspecified\b/i.test(text)) out.sex = "unspecified";

  // --- activity level ----------------------------------------------------------
  // Adverb-qualified intensity wins over the bare word: "lightly active" is
  // LIGHT, not moderate (slice C3 eval finding — the old order let
  // moderate's `active` match first, and "lightly" never matched \blight\b).
  if (/\bmarathon|\bathlete\b|competitive|\btrains?\b|\blifts?\b/i.test(text)) out.activityLevel = "athlete";
  else if (/\bsedentary\b|desk\s+job|barely\s+exercise|hardly\s+move/i.test(text)) out.activityLevel = "sedentary";
  else if (/\bhigh\b|highly\s+active|\bintense\b|plays?\s+(?:\w+\s+)?(?:soccer|football|basketball|swimming|tennis)|\btraining\b|\bpractices?\b/i.test(text)) out.activityLevel = "high";
  else if (/\bmoderate\b|\bregularly\b|\bjog|\bgym\b|\bruns?\b|\bswims?\b|\bcycles?\b|\bhikes?\b|\bexercises?\b|(?<!light(?:ly)?\s)(?<!high(?:ly)?\s)\bactive\b/i.test(text)) out.activityLevel = "moderate";
  else if (/\blight(?:ly)?\b|\bwalks?\b|\byoga\b|sometimes\s+exercise/i.test(text)) out.activityLevel = "light";
  else if (/\bno\s+preference\b|\bnormal\b|\btypical\b|\baverage\b/i.test(text)) out.activityLevel = "moderate";

  // --- diet pattern --------------------------------------------------------------
  if (/\bvegans?\b/i.test(text) && !/\bvegetarian\b/i.test(text)) out.dietPattern = "vegan";
  else if (/\bvegetarian\b/i.test(text)) out.dietPattern = "vegetarian";
  else if (/\bpescatarian\b/i.test(text)) out.dietPattern = "pescatarian";
  else if (/\bhalal\b/i.test(text)) out.dietPattern = "halal";
  else if (/\bkosher\b/i.test(text)) out.dietPattern = "kosher";
  else if (/\bgluten[- ]free\b/i.test(text)) out.dietPattern = "gluten_free";
  else if (/\bdairy[- ]free\b/i.test(text)) out.dietPattern = "dairy_free";
  else if (/\bombivore\b|eats\s+everything|no\s+dietary\s+restrictions/i.test(text)) out.dietPattern = "omnivore";

  // --- likes / dislikes ------------------------------------------------------------
  for (const m of text.matchAll(/\bhat(?:e|es|ing)\s+([^.!?\n]{2,80})/gi)) out.dislikes.push(...tasteItems(m[1] ?? ""));
  for (const m of text.matchAll(/\bdoesn'?t\s+(?:eat|like|stand|do)\s+([^.!?\n]{2,80})/gi)) out.dislikes.push(...tasteItems(m[1] ?? ""));
  for (const m of text.matchAll(/\bwon'?t\s+eat\s+([^.!?\n]{2,80})/gi)) out.dislikes.push(...tasteItems(m[1] ?? ""));
  for (const m of text.matchAll(/\bdislikes?\s+([^.!?\n]{2,80})/gi)) out.dislikes.push(...tasteItems(m[1] ?? ""));
  for (const m of text.matchAll(/\blove(?:s|d)?\s+([^.!?\n]{2,80})/gi)) out.likes.push(...tasteItems(m[1] ?? ""));
  for (const m of text.matchAll(/\breally\s+likes?\s+([^.!?\n]{2,80})/gi)) out.likes.push(...tasteItems(m[1] ?? ""));

  out.likes = dedupe(out.likes);
  out.dislikes = dedupe(out.dislikes);
  return out;
}

/** Fold turns oldest→newest; a later turn refines what an earlier one left unset. */
export function foldParsed(turns: ParsedSetup[]): ParsedSetup {
  const acc: ParsedSetup = {
    names: [],
    birthMonthMissing: false,
    likes: [],
    dislikes: [],
    healthMentioned: false,
    addIntent: false,
  };
  for (const t of turns) {
    if (t.names.length) acc.names = t.names;
    if (t.birthYm) {
      acc.birthYm = t.birthYm;
      acc.birthMonthMissing = false;
      acc.birthYearHint = undefined;
    }
    if (t.birthMonthMissing && !acc.birthYm) {
      acc.birthMonthMissing = true;
      acc.birthYearHint = t.birthYearHint;
    }
    if (t.sex) acc.sex = t.sex;
    if (t.activityLevel) acc.activityLevel = t.activityLevel;
    if (t.dietPattern) acc.dietPattern = t.dietPattern;
    acc.likes = dedupe([...acc.likes, ...t.likes]);
    acc.dislikes = dedupe([...acc.dislikes, ...t.dislikes]);
    if (t.healthMentioned) acc.healthMentioned = true;
    if (t.addIntent) acc.addIntent = true;
  }
  return acc;
}

const HEALTH_POINTER =
  "Allergies and health details stay yours to enter on the Health screen — I never move them out of chat.";

/** The PR01-required set, or "" when the profile is complete enough to propose. */
function missingFieldQuestion(parsed: ParsedSetup, knownName: string | null): string {
  const missing: string[] = [];
  if (!parsed.names.length && !knownName) missing.push("their name");
  if (!parsed.birthYm) {
    missing.push(
      parsed.birthMonthMissing
        ? `born in which MONTH of ${parsed.birthYearHint}? (the birth month sets their energy targets — I will not guess it)`
        : "birth month and year (e.g. “June 2016”)",
    );
  }
  if (!parsed.sex) missing.push("sex (male / female / other / unspecified)");
  if (!parsed.activityLevel) missing.push(`activity level (${ACTIVITY_LEVELS.join(", ")})`);
  if (missing.length === 0) return "";
  const who = knownName ? `${knownName} — ` : "";
  let q = `${SETUP_MARKER} ${who}still needed: ${missing.join("; ")}.`;
  if (parsed.healthMentioned) q += ` ${HEALTH_POINTER}`;
  return q;
}

/** Match a parsed name against the household roster (case-insensitive exact). */
function findMember(members: MemberProfile[], names: string[]): MemberProfile | null {
  for (let i = names.length - 1; i >= 0; i--) {
    const hit = members.find((m) => m.name.toLowerCase() === names[i]!.toLowerCase());
    if (hit) return hit;
  }
  return null;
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

function succeeded(task: SpecialistTask, summary: string, toolsCalled: number): DelegationResult {
  const output: SpecialistOutput = { summary };
  return { success: true, agentRole: task.agent, taskSummary: task.description, output, toolsCalled, tokensUsed: 0 };
}

/**
 * P-level registry outcome → one-card proposal result. Mirrors the shape
 * team.ts builds for planner/grocery, kept local so this module never imports
 * team.ts back (no module cycle).
 */
function proposalResult(
  task: SpecialistTask,
  outcome: ToolCallOutcome,
  what: string,
  healthMentioned: boolean,
): DelegationResult {
  if (!outcome.ok) return refused(task, outcome.error);
  if (outcome.outcome === "approval_requested") {
    const proposal: SpecialistProposal = {
      tool: outcome.tool,
      approvalId: outcome.approvalId,
      summary: `Setup: ${what}`,
      input: task.inputs,
    };
    const output: SpecialistOutput = {
      summary: `Proposed to ${what} — approve the card in the Inbox to write it.${healthMentioned ? ` ${HEALTH_POINTER}` : ""}`,
      approvals: [proposal],
    };
    return { success: true, agentRole: task.agent, taskSummary: task.description, output, toolsCalled: 1, tokensUsed: 0 };
  }
  // Without an approvalId the registry cannot report 'executed' for a P tool;
  // anything else means state moved under us — refuse rather than guess.
  return refused(task, "tool_state_unexpected");
}

export interface SetupTurnDeps {
  db: Db;
  registry: ToolRegistry;
  ctx: { householdId: string; runId: string };
  now: () => Date;
  /** The raw user message as routed by the Coordinator. */
  message: string;
}

/**
 * One conversational turn of the setup agent. Returns a DelegationResult so the
 * Coordinator merges it like any specialist output: a question is a successful
 * turn (the thread continues); a write is a P proposal for the Inbox review
 * card. NO path here writes a row: every effect goes through registry.call,
 * which enforces the manifest level, the two-phase approval and the action log.
 */
export async function runSetupTurn(deps: SetupTurnDeps): Promise<DelegationResult> {
  const { db, registry, ctx, message } = deps;

  // Fold the thread since the last `Setup:` question, if any. The chat route
  // records the user message BEFORE the coordinator runs, so the current
  // message is usually already the tail of listMessages.
  const messages = await listMessages(db, ctx.householdId, 20);
  let lastAskIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role === "assistant" && m.content.includes(SETUP_MARKER)) {
      lastAskIdx = i;
      break;
    }
  }
  // Fold only while the question is STILL the live step: if any assistant
  // turn landed after it, the collection was answered or interrupted, and
  // re-folding old fragments would corrupt a NEW request (a real failure this
  // suite hit: Mia inheriting Alex's birth month from the previous collection).
  const answeredSince = lastAskIdx >= 0 && messages.slice(lastAskIdx + 1).some((m) => m.role === "assistant");
  if (answeredSince) lastAskIdx = -1;
  const followUpsRaw = lastAskIdx >= 0 ? messages.slice(lastAskIdx + 1).filter((m) => m.role === "user").map((m) => m.content) : [];
  // Abandon a stale collection: if the question is buried far behind in the
  // thread, folding its old trigger text into a brand-new request would
  // invent a profile from scraps of the past. 12 messages back is the cap.
  const stale = lastAskIdx >= 0 && messages.length - lastAskIdx > 12;
  const followUps = stale ? [] : followUpsRaw;
  // The turn that TRIGGERED the question carries the earlier facts (the name,
  // usually) — without it the follow-up answer alone can never complete the
  // profile, and the thread would loop asking for what it was already told.
  let trigger: string | null = null;
  if (!stale && lastAskIdx > 0 && messages[lastAskIdx - 1]!.role === "user") trigger = messages[lastAskIdx - 1]!.content;
  const collected = [...(trigger ? [trigger] : []), ...followUps];
  if (collected.length > 0 && collected[collected.length - 1] !== message) collected.push(message);
  const blob = collected.length > 0 ? collected.join("\n") : message;
  const parsed = parseSetupMessage(blob, deps.now);

  const task: SpecialistTask = { agent: "setup", description: message, inputs: {} };
  const members = await listMembers(db, ctx.householdId);
  const target = findMember(members, parsed.names);
  const personName = target?.name ?? (parsed.names.length ? parsed.names[parsed.names.length - 1]! : null);

  // ---- taste/diet/activity updates for a member who ALREADY exists ----------
  const hasProfileEdit =
    parsed.likes.length > 0 ||
    parsed.dislikes.length > 0 ||
    parsed.dietPattern !== undefined ||
    parsed.activityLevel !== undefined;
  if (target && hasProfileEdit && !parsed.addIntent) {
    // writePrefs REPLACES the set for its kind (members/service.ts), so the
    // proposal must carry the UNION — a card that silently deleted the member's
    // other dislikes would be a data-destroying "preference update".
    const likes = dedupe([...target.likes, ...parsed.likes]).sort();
    const dislikes = dedupe([...target.dislikes, ...parsed.dislikes]).sort();
    const payload: Record<string, unknown> = { memberId: target.id };
    const likesChanged = parsed.likes.length > 0 && JSON.stringify(likes) !== JSON.stringify([...target.likes].sort());
    const dislikesChanged =
      parsed.dislikes.length > 0 && JSON.stringify(dislikes) !== JSON.stringify([...target.dislikes].sort());
    if (likesChanged) payload.likes = likes;
    if (dislikesChanged) payload.dislikes = dislikes;
    if (parsed.dietPattern && parsed.dietPattern !== target.dietPattern) payload.dietPattern = parsed.dietPattern;
    if (parsed.activityLevel && parsed.activityLevel !== target.activityLevel) payload.activityLevel = parsed.activityLevel;

    if (Object.keys(payload).length <= 1) {
      return succeeded(task, `${target.name} already has those preferences — nothing to change.`, 0);
    }
    const outcome = await registry.call("setup", "create_or_update_member", payload, ctx);
    return proposalResult({ ...task, inputs: payload }, outcome, `update ${target.name}'s profile`, parsed.healthMentioned);
  }

  // ---- unknown name + tastes: never guess WHICH Sam -------------------------
  if (!target && !parsed.addIntent && hasProfileEdit && parsed.names.length > 0) {
    return succeeded(
      task,
      `${SETUP_MARKER} I don't know ${parsed.names[parsed.names.length - 1]} yet. Add them as a new member (tell me their birth month, sex and activity level), or correct the name.`,
      0,
    );
  }

  // ---- new member -------------------------------------------------------------
  if (parsed.addIntent || (!target && personName !== null) || (!target && parsed.birthYm)) {
    if (!parsed.names.length) {
      return succeeded(task, `${SETUP_MARKER} who is the new member? Start with their name.`, 0);
    }
    const question = missingFieldQuestion(parsed, null);
    if (question) {
      // A question, not a failure: the thread continues and NOTHING is written.
      return succeeded(task, question, 0);
    }
    // X red line, asserted at the payload boundary as well as in the parser:
    // health values never enter a proposal, whatever the parser saw.
    const payload: Record<string, unknown> = {
      name: parsed.names[parsed.names.length - 1],
      birthYm: parsed.birthYm,
      sex: parsed.sex ?? "unspecified",
      activityLevel: parsed.activityLevel ?? "moderate",
    };
    if (parsed.dietPattern) payload.dietPattern = parsed.dietPattern;
    if (parsed.likes.length) payload.likes = dedupe(parsed.likes).sort();
    if (parsed.dislikes.length) payload.dislikes = dedupe(parsed.dislikes).sort();
    for (const banned of ["allergies", "conditions", "otherAllergens", "heightCm", "weightKg"]) {
      if (banned in payload) throw new Error(`setup: health field ${banned} reached the payload`);
    }
    const outcome = await registry.call("setup", "create_or_update_member", payload, ctx);
    return proposalResult({ ...task, inputs: payload }, outcome, `add ${payload.name} to the household`, parsed.healthMentioned);
  }

  // Nothing this turn can advance setup: guide instead of inventing a write.
  return succeeded(
    task,
    `${SETUP_MARKER} tell me a name and birth month to add someone (e.g. "add Sam, born June 2016, male, active"), or a taste to remember ("Mia hates mushrooms").`,
    0,
  );
}
