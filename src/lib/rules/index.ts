/**
 * WP-3.1 rule engine (TR-RULES, PRD 6.2): rules are data files in `rules/`,
 * loaded, validated and content-versioned. The planner consumes the loaded
 * bands instead of its own constants; a plan write records the rule-set
 * version it was produced under (plan_rule_check), so any week can be audited
 * back to the exact rules that shaped it.
 *
 * Failure policy is fail-closed on the server path: a malformed or
 * source-less rule set throws rather than silently falling back to code
 * constants — the whole point of §6.2 is that the YAML is the truth.
 * Pure sync fs: the rule set is repo data, tiny and read at request start.
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { parse } from "yaml";

export interface RuleSource {
  name: string;
  url: string;
}

export interface RuleDef {
  id: string;
  description: string;
  type: "hard" | "soft" | "banner";
  applies_to?: Record<string, unknown>;
  check?: string;
  params?: Record<string, number>;
  enforced?: boolean;
  source: RuleSource;
  confidence?: string;
  reviewed_by: string | null;
  reviewed_on: string | null;
}

export interface RuleSet {
  version: string; // sha256(content) — changes with ANY byte of the rules
  files: string[];
  rules: RuleDef[];
}

export interface BandLimits {
  minInclusive?: number;
  maxExclusive?: number;
}

export class RuleError extends Error {}

export const RULES_DIR = path.resolve(process.cwd(), "rules");

function normalizeRule(raw: unknown, file: string): RuleDef {
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === "string" ? r.id : "";
  if (!id) throw new RuleError(`${file}: rule without id`);
  const src = r.source as Record<string, unknown> | undefined;
  if (!src || typeof src.name !== "string" || !src.name || typeof src.url !== "string" || !src.url) {
    throw new RuleError(`${file}: rule ${id} lacks source.name/source.url (PRD 6.2 CI binding)`);
  }
  const type = r.type === "soft" || r.type === "banner" ? r.type : "hard";
  return {
    id,
    description: typeof r.description === "string" ? r.description : id,
    type,
    applies_to: (r.applies_to as Record<string, unknown>) ?? undefined,
    check: typeof r.check === "string" ? r.check : undefined,
    params: (r.params as Record<string, number>) ?? undefined,
    enforced: r.enforced === true,
    source: { name: src.name, url: src.url },
    confidence: typeof r.confidence === "string" ? r.confidence : undefined,
    reviewed_by: typeof r.reviewed_by === "string" && r.reviewed_by ? r.reviewed_by : null,
    reviewed_on: typeof r.reviewed_on === "string" && r.reviewed_on ? r.reviewed_on : null,
  };
}

/** Load every rules/*.yaml (sorted) into one content-versioned set. */
export function loadRuleSet(dir: string = RULES_DIR): RuleSet {
  if (!fs.existsSync(dir)) throw new RuleError(`rules directory missing: ${dir}`);
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".yaml") || f.endsWith(".yml"))
    .sort();
  if (!files.length) throw new RuleError(`no rule files in ${dir} — planning without rules is refused`);
  const rules: RuleDef[] = [];
  for (const file of files) {
    const text = fs.readFileSync(path.join(dir, file), "utf8");
    const doc = parse(text);
    const list = Array.isArray(doc) ? doc : Array.isArray(doc?.rules) ? doc.rules : [doc];
    for (const raw of list) rules.push(normalizeRule(raw, file));
  }
  const ids = new Set<string>();
  for (const r of rules) {
    if (ids.has(r.id)) throw new RuleError(`duplicate rule id: ${r.id}`);
    ids.add(r.id);
  }
  const version = createHash("sha256")
    .update(files.map((f) => `${f}\0${fs.readFileSync(path.join(dir, f), "utf8")}`).join("\x01"))
    .digest("hex")
    .slice(0, 16);
  return { version, files, rules };
}

/** Bands for the three cooked slots. A slot is only banded if its rule is
 * `enforced: true`; the predicate semantics are min inclusive / max exclusive,
 * matching ADR-124's shipped numbers exactly (the loader must be able to
 * CHANGE them — that is the point — but never silently alter them). */
export function slotBand(set: RuleSet, slot: "breakfast" | "lunch" | "dinner"): (kcal: number) => boolean {
  const limits = bandLimitsFor(set, slot);
  return (kcal: number) =>
    (limits.minInclusive === undefined || kcal >= limits.minInclusive) &&
    (limits.maxExclusive === undefined || kcal < limits.maxExclusive);
}

export interface BandLimitsWire {
  min_inclusive?: number;
  max_exclusive?: number;
}

/** Raw params for all three cooked slots, PLANNER-ready (fail-closed: every
 * cooked slot must have an enforced band rule before a server path may draft). */
export function bandsFromSet(set: RuleSet): Record<"breakfast" | "lunch" | "dinner", BandLimitsWire> {
  const out = {} as Record<"breakfast" | "lunch" | "dinner", BandLimitsWire>;
  for (const slot of ["breakfast", "lunch", "dinner"] as const) {
    const rule = set.rules.find((r) => r.applies_to?.slot === slot && r.id.startsWith("PB-"));
    if (!rule || rule.enforced === false || !rule.params) {
      throw new RuleError(`rule set ${set.version} has no enforced energy band for ${slot}`);
    }
    const wire: BandLimitsWire = {};
    if (typeof rule.params.min_inclusive === "number") wire.min_inclusive = rule.params.min_inclusive;
    if (typeof rule.params.max_exclusive === "number") wire.max_exclusive = rule.params.max_exclusive;
    out[slot] = wire;
  }
  return out;
}

function bandLimitsFor(set: RuleSet, slot: "breakfast" | "lunch" | "dinner"): BandLimits {
  const rule = set.rules.find((r) => r.applies_to?.slot === slot && r.id.startsWith("PB-"));
  if (!rule || rule.enforced === false || !rule.params) {
    throw new RuleError(`rule set ${set.version} has no enforced energy band for ${slot}`);
  }
  const limits: BandLimits = {};
  if (typeof rule.params.min_inclusive === "number") limits.minInclusive = rule.params.min_inclusive;
  if (typeof rule.params.max_exclusive === "number") limits.maxExclusive = rule.params.max_exclusive;
  return limits;
}

/** Stable summaries for plan_rule_check.details_json. */
export function ruleSetSummary(set: RuleSet): Record<string, unknown> {
  return {
    version: set.version,
    files: set.files,
    enforced: set.rules.filter((r) => r.enforced).map((r) => r.id),
    declaredPending: set.rules.filter((r) => !r.enforced).map((r) => r.id),
    unreviewed: set.rules.filter((r) => !r.reviewed_by).map((r) => r.id),
  };
}

/**
 * R2 / WP-3.4: per-slot cook-time budgets from ST-slot-time-cap, PLANNER-ready.
 * Rule-data semantics (same contract as bandsFromSet): the YAML is the truth.
 * - rule absent            -> refused (a rules/ dir without the cap is a mistake)
 * - declared enforced:false -> null (honest "not yet enforced", filters skipped)
 * - enforced:true          -> caps from params, every cooked slot required
 */
export function timeCapsFromSet(set: RuleSet): Record<"breakfast" | "lunch" | "dinner", number> | null {
  const rule = set.rules.find((r) => r.id === "ST-slot-time-cap");
  if (!rule) throw new RuleError(`rule set ${set.version} has no ST-slot-time-cap rule`);
  if (!rule.enforced) return null;
  const cooked = rule.params?.cooked_meal_max_minutes;
  const breakfast = rule.params?.breakfast_max_minutes;
  if (typeof cooked !== "number" || cooked <= 0 || typeof breakfast !== "number" || breakfast <= 0) {
    throw new RuleError("ST-slot-time-cap is enforced but params (cooked_meal_max_minutes, breakfast_max_minutes) are missing or non-positive");
  }
  return { breakfast, lunch: cooked, dinner: cooked };
}

/**
 * R2 / WP-3.3 (SG03): adult daily energy floors from rules/energy_floors.yaml.
 * The values are PRD-mandated PLACEHOLDERS until the Gate B dietitian review:
 * `reviewed_by` is null and the raw file carries `reviewed: false`, so
 * `reviewed` below is false and every UI surface that shows a floor must show
 * FLOOR_BANNER_COPY. Floors being enforced:true while unreviewed is deliberate
 * (fail-safe: a placeholder guardrail is active, the banner tells the truth).
 */
export interface EnergyFloors {
  female: number;
  male: number;
  reviewed: boolean;
  ruleIds: string[];
}

export function floorsFromSet(set: RuleSet): EnergyFloors | null {
  const find = (id: string) => set.rules.find((r) => r.id === id);
  const f = find("SG03-adult-floor-female");
  const m = find("SG03-adult-floor-male");
  if (!f && !m) return null; // file removed entirely: no floor guard (declared state, not a crash)
  if (!f || !m) throw new RuleError(`rule set ${set.version}: SG03 floors must come as a female+male pair`);
  if (!f.enforced || !m.enforced) return null; // honest enforced:false marker = guard off (same contract as caps)
  const female = f.params?.floor_kcal;
  const male = m.params?.floor_kcal;
  if (typeof female !== "number" || female <= 0 || typeof male !== "number" || male <= 0) {
    throw new RuleError("SG03 floor rules are enforced but params.floor_kcal is missing or non-positive");
  }
  return {
    female,
    male,
    // null reviewed_by === not signed; PRD's `reviewed: false` marker and this
    // derivation must agree (test pins both the raw text and this flag).
    reviewed: Boolean(f.reviewed_by) && Boolean(m.reviewed_by),
    ruleIds: [f.id, m.id],
  };
}
