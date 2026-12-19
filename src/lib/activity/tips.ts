/**
 * WP-6.4 / HT01+HT02 (R5 slice E2) — tips read model + pool-tip filter.
 *
 * HT01 (PRD 5.6): the agent can only surface tips from the curated table,
 * WORD FOR WORD, with their source shown. This module is the only path agent
 * replies and the settings UI take to tip text — the copy is data (seeded in
 * 0016), never something a model composes.
 *
 * HT02 (PRD 5.6): pool tips (the household's own imported sources) run
 * through the tip filter: RULES FIRST (keyword/claim patterns below), and an
 * LLM classifier is allowed ONLY to hide MORE tips — never to approve a tip
 * the rules flagged. A tip contradicting a clinical rule is HIDDEN, not
 * softened.
 */
import { desc } from "drizzle-orm";
import { tip as tipTable } from "../../../db/schema";
import type { Db } from "../db";

export type TipOrigin = "clinical" | "pool";

export interface TipRow {
  id: string;
  text: string;
  sourceName: string;
  sourceUrl: string | null;
  origin: TipOrigin;
}

export interface VisibleTip extends TipRow {
  /** UI/agent label the PRD fixes for pool tips. */
  sourceLabel: string;
}

/* ------------------------------------------------ HT02 hide-only filter */

interface HideRule {
  id: string;
  test: RegExp;
}

/**
 * Claim patterns that contradict the clinical rule set (PRD 5.6 examples:
 * "kids should skip carbs", fasting advice, detox claims). Deliberately
 * broad-to-hide: a borderline family tip stays out until a human re-classes
 * it, which is exactly what "hidden, not softened" means.
 */
export const POOL_TIP_HIDE_RULES: readonly HideRule[] = [
  { id: "HT2-detox", test: /\b(detox|cleanse|flush.{0,20}toxin|toxin[s]?\b)\b/i },
  { id: "HT2-fasting", test: /\b(intermittent fasting|time[- ]restricted|\d+[-: ]\d+\b.{0,20}fast|must fast|\bfast(ing)?\b.{0,40}(reset|detox|heal|shrink))/i },
  { id: "HT2-skip-meals", test: /\b(skip(ping)? (a )?(meal|breakfast|lunch|dinner|carbs|food)|cut (out|all)\b.{0,24}(carbs|fruit|bread|meals)|don'?t eat after|\b(don'?t|never)\b.{0,12}\beat\b.{0,24}\bafter\b)/i },
  { id: "HT2-kids-restrict", test: /\b(kids?|children|child|teens?|toddler(s)?).{0,40}\b(skip|cut|avoid|restrict|no)\b.{0,24}(carb|fat|sugar[s]?|food|meal|snack)/i },
  { id: "HT2-weightloss-claim", test: /\b(melt|torch|burn off|melt away|shred)\b.{0,24}(fat|calorie|belly|dessert|sugar|snack|treat|pizza|cookie|cake)|\b(lose|drop).{0,16}(weight|pounds)\b.{0,32}(fast|quick|in \d|overnight|guaranteed)|\b(quick|easy|fastest) way to lose\b/i },
  { id: "HT2-miracle", test: /\b(miracle|magic|secret) (food|trick|drink|ingredient|hack)|superfood[s]?\b.{0,30}(cure|fix|transform)\b/i },
  { id: "HT2-moral-food", test: /\b(guilt[- ]free|cheat day|cheat meal|bad food[s]?|junk|sinful|naughty)\b/i },
  { id: "HT2-fear", test: /\b(poison|toxic|dangerous|destroying your|ruining your)\b.{0,30}(food|sugar|carb|meal|body)/i },
] as const;

/** Rules-first verdict. Returns the hide reason or null (= keep visible). */
export function ruleHideReason(text: string): string | null {
  for (const r of POOL_TIP_HIDE_RULES) {
    if (r.test.test(text)) return r.id;
  }
  return null;
}

/**
 * HT02 classifier seam: `extraHide` may only ADD hide reasons. A tip the
 * rules already hid is never revisited; a tip the rules passed can be hidden
 * by the classifier, and the LLM has no "approve" path in this signature.
 * Deterministic mode (CI, and every path until the model pin lands) passes
 * nothing here.
 */
export async function filterPoolTips(
  tips: TipRow[],
  extraHide?: (t: TipRow) => Promise<string | null>,
): Promise<{ visible: TipRow[]; hidden: Array<TipRow & { hiddenReason: string }> }> {
  const visible: TipRow[] = [];
  const hidden: Array<TipRow & { hiddenReason: string }> = [];
  for (const t of tips) {
    const rule = ruleHideReason(t.text);
    if (rule) {
      hidden.push({ ...t, hiddenReason: rule });
      continue;
    }
    if (extraHide) {
      const why = await extraHide(t);
      if (why) {
        hidden.push({ ...t, hiddenReason: `llm:${why}` });
        continue;
      }
    }
    visible.push(t);
  }
  return { visible, hidden };
}

/* --------------------------------------------------------- read model */

function toTip(row: typeof tipTable.$inferSelect): TipRow {
  return {
    id: row.id,
    text: row.text,
    sourceName: row.sourceName,
    sourceUrl: row.sourceUrl,
    origin: row.origin as TipOrigin,
  };
}

/** Contextual selection: when a query is given, prefer tips whose words
 *  overlap it (deterministic substring scoring); otherwise newest guidance.
 *  Clinical tips lead, pool tips follow already filtered. */
export async function listTips(
  db: Db,
  opts: { query?: string; limit?: number; extraHide?: (t: TipRow) => Promise<string | null> } = {},
): Promise<{ tips: VisibleTip[]; hiddenPool: number }> {
  const limit = Math.max(1, Math.min(opts.limit ?? 5, 20));
  const rows = await db.select().from(tipTable).orderBy(desc(tipTable.createdAt)).limit(200);
  const clinical = rows.filter((r) => r.origin === "clinical" && !r.hiddenReason).map(toTip);
  const pool = rows.filter((r) => r.origin === "pool").map(toTip);
  const { visible: poolVisible, hidden: poolHidden } = await filterPoolTips(pool, opts.extraHide);

  const q = (opts.query ?? "").toLowerCase().trim();
  const score = (t: TipRow): number => {
    if (!q) return 0;
    const text = t.text.toLowerCase();
    let s = 0;
    for (const w of q.split(/\s+/)) {
      if (w.length > 3 && text.includes(w)) s += 1;
    }
    return s;
  };
  const order = (a: TipRow, b: TipRow) => score(b) - score(a);
  const pick = [...clinical.sort(order), ...poolVisible.sort(order)].slice(0, limit);
  return {
    tips: pick.map((t) => ({
      ...t,
      sourceLabel: t.origin === "pool" ? "From your sources" : t.sourceName,
    })),
    hiddenPool: poolHidden.length,
  };
}

/** Fixed wire form: "tip text — Source: name (url)" — the ONLY way tip text
 *  reaches a reply or the UI, so word-for-word + source is structural. */
export function tipCopyLine(t: VisibleTip): string {
  return `“${t.text}” — Source: ${t.sourceLabel}`;
}
