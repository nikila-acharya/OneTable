#!/usr/bin/env node
// gate-b-sheet.mjs — Gate B (PRD 13.3) RD review sheet generator.
//
// Renders the SHIPPED rules as the dietitian's decision sheet: every rule that
// carries a clinical/behavioral VALUE gets a row with its current number, its
// citation, and an empty approve/replace decision column. It reads rules/*.yaml
// only — it cannot write anything, and no agent may mark reviewed_by on the
// sheet's behalf (the signed sheet comes back from the owner-as-RD; only then
// do values change, through a PR).
//
// Usage:
//   node scripts/gate-b-sheet.mjs [--out gate-b.md]
//
// Exit 0 on success; nonzero if the rule set itself is broken (same fail-closed
// posture as the planner).

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const RULES_DIR = path.resolve(SCRIPT_DIR, "..", "rules");

/** Rules whose VALUES need the RD's eyes (bands, floors, caps, targets). */
const VALUE_RULE_RE = /^(SG03-|ST-slot|PB-|PR02|PR03|DR01|SG02)/;

function readYaml(file) {
  return YAML.parse(fs.readFileSync(path.join(RULES_DIR, file), "utf8"));
}

export function buildSheet(now = new Date()) {
  const files = fs.readdirSync(RULES_DIR).filter((f) => /\.ya?ml$/i.test(f)).sort();
  const rows = [];
  const extras = [];

  for (const file of files) {
    const doc = readYaml(file);
    const rules = Array.isArray(doc) ? doc : doc?.rules ?? [];
    for (const r of rules) {
      if (!r || typeof r !== "object" || !r.id) continue;
      const params = r.params && Object.keys(r.params).length ? JSON.stringify(r.params) : (r.check ?? "—");
      const pending = r.reviewed_by ? `signed ${r.reviewed_by}` : "☐ pending";
      if (VALUE_RULE_RE.test(r.id)) {
        rows.push(`| \`${r.id}\` | ${params} | ${r.source?.name ?? "?"} | ${r.confidence ?? "—"} | ${pending} | ☐ keep / ☐ replace: ____ |`);
      }
    }
    // DRI table engineering choices that are NOT straight from the book:
    if (doc?.dri_targets) {
      const pal = Object.entries(doc.dri_targets.pal_mapping ?? {}).map(([k, v]) => `${k}→${v}`).join(", ");
      extras.push(`- **PAL mapping** (app enum → DRI column): ${pal} — the *moderate→low_active* choice is ours, not the report's.`);
      extras.push("- **Sex fallback**: other/unspecified uses the female (lower, conservative-for-target) column.");
      extras.push("- **Under-3 rows** approximate the published age-3 values (the book gives 0–2 only as monthly tables).");
      extras.push("- **Table basis**: U.S. **normal-weight** rows (the app stores no height/weight); confirm or pick another basis.");
    }
    if (file === "energy_floors.yaml") {
      extras.push("- **Floor aggregation**: a household must clear the STRICTEST adult floor present (max), applied to the mean shared-plate target.");
      extras.push("- **Floor source**: NIH/NIDDK general-guidance minimums (1,200 F / 1,500 M) adopted as placeholders — replace with your own values if different.");
    }
    if (file === "planner_rules.yaml") {
      extras.push("- **Time caps apply to** prep+cook minutes per cooked slot; swaps/regen/reflow share the cap (MP02 wording).");
    }
  }

  const lines = [];
  lines.push("# OneTable Gate B — RD review sheet (rule values, floors, time caps)");
  lines.push("");
  lines.push(`Generated ${now.toISOString().slice(0, 10)} by \`scripts/gate-b-sheet.mjs\` from the shipped \`rules/\` —`);
  lines.push("the same sheet format as the alias review (PRD 13.3). You are the RD of record.");
  lines.push("");
  lines.push("For every row: keep, or write the replacement number. Nothing flips to reviewed until" );
  lines.push("this signed sheet lands; agents may not pre-fill it (PRD 13.3 'stop and ask').");
  lines.push("");
  lines.push("## Value rows");
  lines.push("");
  lines.push("| rule | value(s) | source | confidence | review state | decision |");
  lines.push("|------|----------|--------|------------|----------------|----------|");
  lines.push(...rows);
  lines.push("");
  lines.push("## Engineering choices riding on your review");
  lines.push("");
  lines.push(...extras);
  lines.push("");
  lines.push("## After sign-off");
  lines.push("");
  lines.push("- Values change only by editing `rules/*.yaml` in a PR (CI keeps every rule cited)." );
  lines.push("- `reviewed_by`/`reviewed_on` become your name/date on exactly the rules you signed." );
  lines.push("- The “Safety thresholds pending dietitian review.” banner disappears once both floors are signed." );
  lines.push("");
  return lines.join("\n");
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const outIdx = process.argv.indexOf("--out");
  const sheet = buildSheet();
  if (outIdx > -1 && process.argv[outIdx + 1]) {
    fs.writeFileSync(path.resolve(process.argv[outIdx + 1]), sheet);
    console.log(`gate-b sheet written to ${process.argv[outIdx + 1]} (${sheet.split("\n").length} lines)`);
  } else {
    console.log(sheet);
  }
}
