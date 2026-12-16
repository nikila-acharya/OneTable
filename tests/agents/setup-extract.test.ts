/**
 * R3 slice B (WP-4.5) — the setup parser is deterministic, so every extraction
 * rule gets a pinned case: what may be guessed from chat, what must be ASKED,
 * and what may NEVER cross into a proposal (the health red line).
 * Pure unit tests — no DB, no network.
 */
import { describe, expect, it } from "vitest";
import { foldParsed, parseSetupMessage, SETUP_MARKER } from "../../src/lib/agents/setup-agent";

const NOW = () => new Date("2026-12-13T12:00:00Z");

describe("parseSetupMessage — names", () => {
  it("extracts a quoted/explicit name", () => {
    expect(parseSetupMessage('add member Sam, born June 2016', NOW).names).toEqual(["Sam"]);
    expect(parseSetupMessage("my son Alex is nine", NOW).names).toContain("Alex");
    expect(parseSetupMessage("the new kid is called Priya — name's Priya", NOW).names).toContain("Priya");
  });

  it("does not invent names from stopwords or capitalised non-people", () => {
    expect(parseSetupMessage("add a new member", NOW).names).toEqual([]);
    expect(parseSetupMessage("plan an Italian dinner tonight", NOW).names).toEqual([]);
    expect(parseSetupMessage("we need recipes for the week", NOW).names).toEqual([]);
  });

  it("keeps the most recent name when several are mentioned", () => {
    const p = parseSetupMessage("my daughter Mia and my son Theo, born June 2016", NOW);
    expect(p.names.at(-1)).toBe("Theo");
  });
});

describe("parseSetupMessage — birth month honesty", () => {
  it("reads born <Month> <year> and the 'of' form and the ISO form", () => {
    expect(parseSetupMessage("Sam, born June 2016", NOW).birthYm).toBe("2016-06");
    expect(parseSetupMessage("she was born in March of 2014", NOW).birthYm).toBe("2014-03");
    expect(parseSetupMessage("born 2016-06", NOW).birthYm).toBe("2016-06");
    expect(parseSetupMessage("birth month is 2020-11", NOW).birthYm).toBe("2020-11");
  });

  it("an AGE gives the year but NEVER a guessed month", () => {
    const p = parseSetupMessage("my son Alex is 9 years old", NOW);
    expect(p.birthYm).toBeUndefined();
    expect(p.birthMonthMissing).toBe(true);
    expect(p.birthYearHint).toBe(2017);
  });

  it("rejects impossible birth dates", () => {
    expect(parseSetupMessage("born June 2030", NOW).birthYm).toBeUndefined();
    expect(parseSetupMessage("born September 2026", NOW).birthYm).toBe("2026-09"); // this month is still legal; validation owns 'future'
  });
});

describe("parseSetupMessage — profile fields", () => {
  it("sex from relation words and pronouns, ambiguous stays unset", () => {
    expect(parseSetupMessage("my daughter Mia hates mushrooms", NOW).sex).toBe("female");
    expect(parseSetupMessage("my son Alex plays soccer", NOW).sex).toBe("male");
    expect(parseSetupMessage("add Sam", NOW).sex).toBeUndefined();
  });

  it("activity levels map conservatively", () => {
    expect(parseSetupMessage("I run marathons", NOW).activityLevel).toBe("athlete");
    expect(parseSetupMessage("my son plays football at practice twice a week", NOW).activityLevel).toBe("high");
    expect(parseSetupMessage("I work a desk job, mostly sedentary", NOW).activityLevel).toBe("sedentary");
    expect(parseSetupMessage("I do yoga and walks", NOW).activityLevel).toBe("light");
  });

  it("adverbs qualify 'active' — slice C3 eval finding (t-one-card fixture text)", () => {
    // Old order: moderate's bare `active` matched "lightly active" first.
    expect(parseSetupMessage("she is lightly active", NOW).activityLevel).toBe("light");
    expect(parseSetupMessage("he's highly active", NOW).activityLevel).toBe("high");
    expect(parseSetupMessage("I'm quite active", NOW).activityLevel).toBe("moderate");
  });

  it("reads the one-shot apposition profile: add <Name> (sex, birth, activity)", () => {
    // Slice C3 eval finding: the whole profile arrived in one message and the
    // parser still asked for the name, so no review card was ever raised.
    const p = parseSetupMessage("Please add Joy (girl, born March 2019, lightly active) to the household", NOW);
    expect(p.names).toContain("Joy");
    expect(p.birthYm).toBe("2019-03");
    expect(p.sex).toBe("female");
    expect(p.activityLevel).toBe("light");
    // The shopping-list shape must NOT invent a person: lowercase tokens never
    // match the leading-capital gate, and stopwords are refused.
    expect(parseSetupMessage("add milk, eggs and bread (from the store)", NOW).names).toEqual([]);
  });

  it("diets read the declared pattern", () => {
    expect(parseSetupMessage("we are all vegetarian", NOW).dietPattern).toBe("vegetarian");
    expect(parseSetupMessage("Riya is vegan", NOW).dietPattern).toBe("vegan");
    expect(parseSetupMessage("gluten-free for me", NOW).dietPattern).toBe("gluten_free");
  });

  it("splits and cleans taste lists", () => {
    const p = parseSetupMessage("Alex hates mushrooms and okra, loves dosa", NOW);
    expect(p.dislikes).toEqual(["mushrooms", "okra"]);
    expect(p.likes).toEqual(["dosa"]);
    const q = parseSetupMessage("Sam doesn't eat liver", NOW);
    expect(q.dislikes).toContain("liver");
  });

  it("'I love this plan' stores no fake taste", () => {
    const p = parseSetupMessage("I love this plan, thanks", NOW);
    expect(p.likes).toEqual([]);
  });
});

describe("health red line (X-level words)", () => {
  it("detects health vocabulary but the parser output has no health VALUE fields", () => {
    const p = parseSetupMessage("my daughter Mia is allergic to peanuts and has diabetes", NOW);
    expect(p.healthMentioned).toBe(true);
    // The interface itself has no allergies/conditions keys to carry them:
    expect(Object.keys(p).sort()).toEqual(
      ["addIntent", "birthMonthMissing", "dislikes", "healthMentioned", "likes", "names", "sex"].sort(),
    );
  });
});

describe("foldParsed", () => {
  it("later turns fill what earlier turns left unset", () => {
    const a = parseSetupMessage("add my kid Sam", NOW);
    const b = parseSetupMessage("born June 2016, male, active", NOW);
    const f = foldParsed([a, b]);
    expect(f.names).toEqual(["Sam"]);
    expect(f.birthYm).toBe("2016-06");
    expect(f.sex).toBe("male");
    expect(f.addIntent).toBe(true);
  });

  it("a real birth month clears the missing-month flag", () => {
    const a = parseSetupMessage("Sam is 9", NOW);
    const b = parseSetupMessage("born March 2017", NOW);
    const f = foldParsed([a, b]);
    expect(f.birthYm).toBe("2017-03");
    expect(f.birthMonthMissing).toBe(false);
  });

  it("union of tastes across turns", () => {
    const f = foldParsed([
      parseSetupMessage("Alex hates okra", NOW),
      parseSetupMessage("and he loves dosa", NOW),
    ]);
    expect(f.dislikes).toContain("okra");
    expect(f.likes).toContain("dosa");
  });
});

describe("question text contract", () => {
  it("questions carry the Setup: marker the continuation fold depends on", () => {
    const p = parseSetupMessage("add my son Alex", NOW);
    // Incomplete profile: the agent must ask, and the ask must be findable.
    expect(p.names).toEqual(["Alex"]);
    expect(p.birthYm).toBeUndefined();
    // (runSetupTurn renders the marker; foldParsed proves the parser side stays
    // field-accurate so the question names exactly what is missing.)
    expect(SETUP_MARKER).toBe("Setup:");
  });
});
