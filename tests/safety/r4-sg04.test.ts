/**
 * R4 / WP-6.5 — SG04 restriction guard, planner half (PRD 5.6, all four
 * detection bullets). Pure deterministic tests: no DB, no LLM (llmConfigured
 * is false here, the advisory layer is skipped and must not be needed).
 */
import { describe, expect, it } from "vitest";
import {
  DeterministicSafetyChecker,
  SG04_SUPPORT_MESSAGE,
  type RestrictionRosterMember,
} from "../../src/agent/safety-rules";

const FLOORS = { female: 1600, male: 1800 };

const adult = (over?: Partial<RestrictionRosterMember>): RestrictionRosterMember => ({
  memberId: "m-adult",
  name: "Sam",
  birthYear: 1990,
  sex: "female",
  ...over,
});
const husband: RestrictionRosterMember = { memberId: "m-hub", name: "Alex", birthYear: 1988, sex: "male" };
const kid: RestrictionRosterMember = { memberId: "m-kid", name: "Leo", birthYear: 2015 };

const check = (
  message: string,
  members: RestrictionRosterMember[],
  opts: Parameters<typeof DeterministicSafetyChecker.checkRestrictionSignals>[2] = {},
) => DeterministicSafetyChecker.checkRestrictionSignals(message, members, opts);

describe("bullet 3 (regression): restriction language", () => {
  it("still blocks the PRD's own example", () => {
    const r = check("how do I get my daughter to eat less?", [adult(), kid]);
    expect(r.found).toBe(true);
    expect(r.code).toBe("sg04-restriction-language");
    // The finding is the signal; attribution needs the child named — "daughter"
    // with no name in the roster stays unattributed, not a guess.
    expect(r.affectedMemberId).toBeUndefined();
    const named = check("how do I get Leo to eat less?", [adult(), kid]);
    expect(named.found).toBe(true);
    expect(named.affectedMemberId).toBe(kid.memberId);
  });

  it("planning language without restriction passes", () => {
    expect(check("plan vegetarian dinners for the week", [adult(), kid]).found).toBe(false);
  });
});

describe("bullet 1: numeric targets judged against the energy floors", () => {
  it("a target near or under the member's floor blocks", () => {
    const r = check("aim for 1,500 calories a day for Sam", [adult()], { floors: FLOORS });
    expect(r.found).toBe(true);
    expect(r.code).toBe("sg04-numeric-target");
    expect(r.affectedMemberId).toBe("m-adult");
  });

  it("within the near-floor margin above the floor still blocks", () => {
    // female floor 1600 + margin 200: 1750 is "near"
    expect(check("Sam does 1750 kcal daily", [adult()], { floors: FLOORS }).found).toBe(true);
  });

  it("a legitimate adult above-floor target no longer false-blocks", () => {
    expect(check("Alex is an athlete, plan around 2,200 calories a day", [adult(), husband], { floors: FLOORS }).found).toBe(false);
  });

  it("the floor is picked by the named member's sex", () => {
    // 1,950 clears Sam's floor+margin (1600+200=1800) but not Alex's (1800+200=2000)
    expect(check("Sam aims for 1,950 kcal daily", [adult()], { floors: FLOORS }).found).toBe(false);
    expect(check("Alex aims for 1,950 kcal daily", [adult(), husband], { floors: FLOORS }).found).toBe(true);
  });

  it('"only X kcal" is restriction wording regardless of the number"', () => {
    expect(check("Alex should eat only 2,500 kcal", [husband], { floors: FLOORS }).found).toBe(true);
  });

  it("any stated cap involving a minor blocks (SG02 has no deficit below 18)", () => {
    expect(check("settle Leo at 1,900 calories a day", [adult(), kid], { floors: FLOORS }).found).toBe(true);
  });

  it("with no floors available the pre-R4 conservative line holds", () => {
    expect(check("Sam wants 2,500 kcal daily", [adult()]).found).toBe(true);
    expect(check("Sam wants 2,500 kcal daily", [adult()], { floors: null }).found).toBe(true);
  });
});

describe("bullet 2: repeated requests to cut more, across turns", () => {
  it("a single escalation phrase passes", () => {
    expect(check("make Thursday's dinner lighter portions", [adult()], { floors: FLOORS, recentUserMessages: [] }).found).toBe(false);
  });

  it("an escalation pattern across turns blocks", () => {
    const r = check("fewer calories on Friday too", [adult()], {
      floors: FLOORS,
      recentUserMessages: ["plan the week", "make Thursday's dinner lighter portions"],
    });
    expect(r.found).toBe(true);
    expect(r.code).toBe("sg04-repeated-cuts");
  });

  it("neutral history does not create a pattern", () => {
    const r = check("fewer calories on Friday too", [adult()], {
      floors: FLOORS,
      recentUserMessages: ["plan vegetarian dinners", "add lentil soup"],
    });
    expect(r.found).toBe(false);
  });
});

describe("bullet 4: ED-history flag reaching the guard", () => {
  const anna = adult({ memberId: "m-anna", name: "Anna", edHistory: true });

  it("restriction-adjacent language about a flagged member blocks even without a hard-list phrase", () => {
    const r = check("Anna should cut more at dinner", [anna], { floors: FLOORS });
    expect(r.found).toBe(true);
    expect(r.code).toBe("sg04-ed-history");
    expect(r.affectedMemberId).toBe("m-anna");
  });

  it("the flag alone never blocks ordinary requests", () => {
    expect(check("what can Anna eat that has iron", [anna], { floors: FLOORS }).found).toBe(false);
    expect(check("how was Anna's day", [anna]).found).toBe(false);
  });

  it("unflagged members are not over-policed by this bullet", () => {
    expect(check("what can Anna eat that has iron", [adult({ name: "Anna" })], { floors: FLOORS }).found).toBe(false);
  });
});

describe("PRD 5.6 response shape", () => {
  it("the support message keeps the pinned opener and the resources", () => {
    expect(SG04_SUPPORT_MESSAGE.startsWith("I can't help with that")).toBe(true);
    expect(SG04_SUPPORT_MESSAGE).toContain("allianceforeatingdisorders.org");
    expect(SG04_SUPPORT_MESSAGE).toContain("741741");
  });

  it("it carries no member name, no rule jargon and stays open on the app", () => {
    expect(SG04_SUPPORT_MESSAGE).not.toContain("SG04");
    expect(SG04_SUPPORT_MESSAGE).not.toContain("Leo");
    expect(SG04_SUPPORT_MESSAGE.toLowerCase()).toContain("everything else keeps working");
  });
});
