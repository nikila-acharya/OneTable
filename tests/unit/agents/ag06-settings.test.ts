/**
 * R3 slice C2 (WP-4.10 / AG06) — the validation authority, no database.
 *
 * Tests-as-AC from PRD 7.2 (movement DOWN only) + PRD 8 AG06:
 *  - only manifest-A tool names may be demoted; every other level (P, R, X),
 *    the Team level and invented names are refused BEFORE any write;
 *  - bounds mirror the DB checks (weekday 0-6, hour 0-23, minutes 0-1440,
 *    cap 0-24); non-integers and strings are refused;
 *  - the stored-name -> registry-override mapping silently drops anything
 *    that is not an A-level name (a hand-poisoned row can only ever demote
 *    what is demotable);
 *  - DEMOTABLE_TOOLS is exactly the manifest's A set — the AG06 page offers
 *    these toggles and nothing else.
 */
import { describe, expect, it } from "vitest";
import {
  AgentSettingsError,
  DEFAULT_AGENT_SETTINGS,
  DEMOTABLE_TOOLS,
  autonomyOverridesFrom,
  validateAgentSettingsPatch,
} from "../../../src/lib/agents/settings";
import { TOOL_MANIFEST, type ToolName } from "../../../agent/tools/manifest";

describe("AG06 patch validation (down-only, PRD 7.2)", () => {
  it("accepts a full well-formed patch", () => {
    const clean = validateAgentSettingsPatch({
      agentPaused: true,
      askFirstTools: ["draft_plan", "import_recipe_url"],
      weeklyRunWeekday: 3,
      weeklyRunHour: 7,
      quietStartMinute: 1320,
      quietEndMinute: 480,
      nudgeCapPerDay: 0,
    });
    expect(clean).toEqual({
      agentPaused: true,
      askFirstTools: ["draft_plan", "import_recipe_url"],
      weeklyRunWeekday: 3,
      weeklyRunHour: 7,
      quietStartMinute: 1320,
      quietEndMinute: 480,
      nudgeCapPerDay: 0,
    });
  });

  it("dedupes and sorts askFirstTools", () => {
    const clean = validateAgentSettingsPatch({ askFirstTools: ["write_memory", "draft_plan", "write_memory"] });
    expect(clean.askFirstTools).toEqual(["draft_plan", "write_memory"]);
  });

  it("refuses every non-A level: P, R, X, Team and invented names", () => {
    // "move accept_plan up to A" — expressed as a promotion attempt — is a 400.
    for (const bad of ["accept_plan", "get_plan", "delete_data", "delegate", "not_a_tool", "change_billing"]) {
      expect(() => validateAgentSettingsPatch({ askFirstTools: [bad] })).toThrow(AgentSettingsError);
    }
    // X names must never become demotable either way.
    try {
      validateAgentSettingsPatch({ askFirstTools: ["delete_data"] });
    } catch (e) {
      expect((e as AgentSettingsError).code).toBe("invalid_askFirstTools");
    }
  });

  it("refuses non-string and non-array askFirstTools shapes", () => {
    expect(() => validateAgentSettingsPatch({ askFirstTools: "draft_plan" })).toThrow(/askFirstTools/);
    expect(() => validateAgentSettingsPatch({ askFirstTools: [42] })).toThrow(/askFirstTools/);
    expect(() => validateAgentSettingsPatch({ agentPaused: "yes" })).toThrow(/agentPaused/);
  });

  it("enforces the DB-check bounds on numbers", () => {
    expect(() => validateAgentSettingsPatch({ weeklyRunWeekday: 7 })).toThrow(/weeklyRunWeekday/);
    expect(() => validateAgentSettingsPatch({ weeklyRunWeekday: -1 })).toThrow(/weeklyRunWeekday/);
    expect(() => validateAgentSettingsPatch({ weeklyRunWeekday: 1.5 })).toThrow(/weeklyRunWeekday/);
    expect(() => validateAgentSettingsPatch({ weeklyRunWeekday: "0" })).toThrow(/weeklyRunWeekday/);
    expect(() => validateAgentSettingsPatch({ weeklyRunHour: 24 })).toThrow(/weeklyRunHour/);
    expect(() => validateAgentSettingsPatch({ quietStartMinute: 1441 })).toThrow(/quietStartMinute/);
    expect(() => validateAgentSettingsPatch({ quietEndMinute: -5 })).toThrow(/quietEndMinute/);
    expect(() => validateAgentSettingsPatch({ nudgeCapPerDay: 25 })).toThrow(/nudgeCapPerDay/);
    // edge values that match the checks are accepted
    expect(validateAgentSettingsPatch({ weeklyRunWeekday: 6, weeklyRunHour: 23, quietStartMinute: 1440, nudgeCapPerDay: 24 })).toEqual({
      weeklyRunWeekday: 6,
      weeklyRunHour: 23,
      quietStartMinute: 1440,
      nudgeCapPerDay: 24,
    });
  });

  it("a partial patch carries only the provided fields", () => {
    expect(validateAgentSettingsPatch({ agentPaused: false })).toEqual({ agentPaused: false });
    expect(validateAgentSettingsPatch({})).toEqual({});
  });
});

describe("AG06 overrides mapping", () => {
  it("maps A names to P and drops anything else (poisoned-row safety)", () => {
    const o = autonomyOverridesFrom(["draft_plan", "accept_plan", "delete_data", "ghost_tool"]);
    expect(o).toEqual({ draft_plan: "P" });
  });
  it("an empty list is the default registry (no overrides)", () => {
    expect(autonomyOverridesFrom([])).toEqual({});
  });
});

describe("AG06 the offered surface", () => {
  it("DEMOTABLE_TOOLS is exactly the manifest's A-level set", () => {
    const aNames = (Object.keys(TOOL_MANIFEST) as ToolName[])
      .filter((n) => TOOL_MANIFEST[n] === "A")
      .sort();
    expect(DEMOTABLE_TOOLS).toEqual(aNames);
    // and no X or P name leaks in (the registry would throw on one anyway)
    for (const n of DEMOTABLE_TOOLS) expect(TOOL_MANIFEST[n as ToolName]).toBe("A");
  });

  it("PRD defaults: Sunday 09:00, quiet 21:00-07:00, 2 nudges/day, no demotions", () => {
    expect(DEFAULT_AGENT_SETTINGS).toEqual({
      askFirstTools: [],
      weeklyRunWeekday: 0,
      weeklyRunHour: 9,
      quietStartMinute: 21 * 60,
      quietEndMinute: 7 * 60,
      nudgeCapPerDay: 2,
    });
  });
});
