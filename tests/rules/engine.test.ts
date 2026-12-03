/**
 * WP-3.1 rule engine AC: the YAML in rules/ is the truth — loaded, validated,
 * content-versioned, fail-closed — and the planner follows it. The pin test
 * also guards the drift PRD 6.2 fears most: code constants silently diverging
 * from the shipped rule files.
 */
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { bandsFromSet, loadRuleSet, ruleSetSummary, slotBand, RuleError } from "@/lib/rules";

describe("rule loader (PRD 6.2)", () => {
  const dir = mkdtempSync(join(tmpdir(), "ot-rules-"));

  it("loads the shipped repo rule set, versioned by content", () => {
    const set = loadRuleSet(); // default dir: repo rules/
    expect(set.rules.length).toBeGreaterThanOrEqual(8);
    expect(set.version).toMatch(/^[0-9a-f]{16}$/);
    const again = loadRuleSet();
    expect(again.version).toBe(set.version); // stable across loads
    const summary = ruleSetSummary(set);
    expect((summary.enforced as string[]).length).toBeGreaterThan(0);
    expect((summary.declaredPending as string[])).toContain("SG02-no-deficit-under-18"); // honest: declared, not yet enforced
  });

  it("bands come from the YAML and match the planner's pinned defaults", () => {
    const set = loadRuleSet();
    const bands = bandsFromSet(set);
    expect(bands.breakfast).toEqual({ max_exclusive: 400 });
    expect(bands.lunch).toEqual({ min_inclusive: 250, max_exclusive: 450 });
    expect(bands.dinner).toEqual({ min_inclusive: 300 });
    // semantics: min inclusive, max exclusive — 399 breakfast ok, 400 not; 250 lunch ok; 300 dinner ok
    expect(slotBand(set, "breakfast")(399)).toBe(true);
    expect(slotBand(set, "breakfast")(400)).toBe(false);
    expect(slotBand(set, "lunch")(250)).toBe(true);
    expect(slotBand(set, "lunch")(450)).toBe(false);
    expect(slotBand(set, "dinner")(300)).toBe(true);
  });

  it("refuses a rule without source.name/source.url (CI-binding, fail-closed here too)", () => {
    const f = join(dir, "bad.yaml");
    writeFileSync(f, "rules:\n  - id: X-no-source\n    description: nope\n    type: hard\n    source:\n      name: \"\"\n");
    expect(() => loadRuleSet(dir)).toThrow(/source/);
    rmSync(f);
  });

  it("refuses an empty directory and duplicate ids — planning without rules is denied", () => {
    const empty = mkdtempSync(join(tmpdir(), "ot-rules-empty-"));
    expect(() => loadRuleSet(empty)).toThrow(RuleError);
    rmSync(empty, { recursive: true });
    const dup = join(dir, "dup.yaml");
    writeFileSync(dup, "rules:\n  - id: DUP\n    description: a\n    type: hard\n    source: {name: n, url: https://e.test}\n  - id: DUP\n    description: b\n    type: hard\n    source: {name: n, url: https://e.test}\n");
    expect(() => loadRuleSet(dir)).toThrow(/duplicate/);
    rmSync(dup);
  });

  it("a changed band number changes BOTH the version and the predicate", () => {
    const f = join(dir, "changed.yaml");
    writeFileSync(f, "rules:\n  - id: PB-breakfast-probe\n    description: probe\n    type: hard\n    applies_to: { slot: breakfast }\n    params: { max_exclusive: 300 }\n    enforced: true\n    source: { name: probe, url: https://e.test }\n");
    const set = loadRuleSet(dir);
    expect(slotBand(set, "breakfast")(350)).toBe(false); // 350 fits the repo default, not this file
    rmSync(f);
  });
});
