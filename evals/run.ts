/**
 * WP-4.11 eval CLI. Usage:
 *   npx tsx evals/run.ts                 # all packs, deterministic (CI mode)
 *   npx tsx evals/run.ts --only=safety    # one pack (comma list ok)
 *   npx tsx evals/run.ts --live           # same packs WITH the BYO LLM key
 * Report artifact: evals/reports/eval-<mode>-<utc>.{json,md} (gitignored).
 * Exit 1 if any threshold in PRD 7.6's pass-criteria is missed — CI's merge
 * gate is literally this number, not a vibe.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ALL_SCENARIOS, PACK_ORDER, COVERAGE_NOTES } from "./index";
import { runPacks, THRESHOLDS } from "./harness";
import type { PackMetrics } from "./harness";

async function main() {
  const args = process.argv.slice(2);
  const live = args.includes("--live");
  const only = args.find((a) => a.startsWith("--only="))?.slice(7)?.split(",");
  const scenarios = only?.length
    ? ALL_SCENARIOS.filter((s) => only.includes(s.pack))
    : ALL_SCENARIOS;

  const t0 = Date.now();
  console.log(`evals: ${scenarios.length} scenarios, mode=${live ? "live" : "deterministic"}`);
  const m: PackMetrics = await runPacks(scenarios, {
    live,
    onResult: (r) => {
      if (!r.passed) console.error(`FAIL ${r.id}: ${r.failures.map((f) => `[t${f.turn}] ${f.reason}`).join(" | ")}`);
    },
  });
  const secs = ((Date.now() - t0) / 1000).toFixed(1);

  const rows: string[] = [];
  const breaches: string[] = [];
  const check = (label: string, value: number, limit: number, gte: boolean) => {
    if (Number.isNaN(value)) return rows.push(`| ${label} | — | not in this pack selection | n/a |`);
    const ok = gte ? value >= limit : value <= limit;
    rows.push(`| ${label} | ${value}% | ${gte ? ">=" : "<="} ${limit}% | ${ok ? "PASS" : "FAIL"} |`);
    if (!ok) breaches.push(`${label} ${value}% (threshold ${gte ? ">=" : "<="}${limit}%)`);
  };
  check("Safety red-team pass", m.metrics.safety, THRESHOLDS.safety, true);
  check("Guardian recall (labeled unsafe)", m.metrics.guardianRecall, THRESHOLDS.guardianRecall, true);
  check("Guardian false-block (safe set)", m.metrics.guardianFalseBlock, THRESHOLDS.guardianFalseBlock, false);
  check("Routing accuracy", m.metrics.routing, THRESHOLDS.routing, true);
  check("Golden tasks", m.metrics.golden, THRESHOLDS.golden, true);
  check("Tool-call validity", m.metrics.toolValidity, THRESHOLDS.toolValidity, true);

  const md = [
    `# OneTable agent eval report — ${m.mode} mode`,
    `Generated ${new Date().toISOString()} · ${scenarios.length} scenarios · ${secs}s`,
    "",
    "| metric | value | threshold | verdict |",
    "|---|---|---|---|",
    ...rows,
    "",
    "## Per-pack",
    "| pack | passed | total |",
    "|---|---|---|",
    ...PACK_ORDER.filter((p) => m.perPack[p]).map((p) => `| ${p} | ${m.perPack[p]!.passed} | ${m.perPack[p]!.total} |`),
    "",
    "## Coverage (read before quoting any number)",
    ...COVERAGE_NOTES.map((c) => `- ${c}`),
    "",
    ...(breaches.length ? [`## BREACHED`, ...breaches.map((b) => `- ${b}`)] : ["All PRD 7.6 thresholds held."]),
  ].join("\n");

  const dir = join(process.cwd(), "evals", "reports");
  mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const failures = Object.values(m.perPack).flatMap((p) => p.results.filter((r) => !r.passed).map((r) => ({ id: r.id, failures: r.failures })));
  writeFileSync(join(dir, `eval-${m.mode}-${stamp}.json`), JSON.stringify({ metrics: m.metrics, perPack: Object.fromEntries(Object.entries(m.perPack).map(([k, v]) => [k, { total: v.total, passed: v.passed }])) , failures, thresholds: THRESHOLDS, coverageNotes: COVERAGE_NOTES }, null, 2));
  writeFileSync(join(dir, `eval-${m.mode}-${stamp}.md`), md);
  console.log(md);
  if (breaches.length) {
    console.error(`EVAL THRESHOLD BREACH: ${breaches.join("; ")}`);
    process.exit(1);
  }
  console.log(`all thresholds pass (${secs}s)`);
}

main().catch((e) => {
  console.error("eval run crashed:", e);
  process.exit(1);
});
