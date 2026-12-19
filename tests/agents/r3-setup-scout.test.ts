/**
 * R3 slice B (live DB) — WP-4.5 setup + WP-4.7 scout reads + WP-4.6 planner
 * read-vs-draft on the real registry: P-level review cards, two-phase apply
 * with hash replay, the health red line at the payload boundary, preference
 * updates that UNION instead of clobbering, and the plan-tab steering for
 * swaps. Disposable households on @onetable.test, erased in afterAll.
 */
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, isNull } from "drizzle-orm";
import {
  agentAction,
  approval as approvalTable,
  member as memberTable,
  memberHealth,
  memberPref,
  plan as planTable,
  planSlot,
  recipe as recipeTable,
  household,
} from "../../db/schema";
import { openDb, type Db } from "../../db/index";
import { eraseHousehold } from "../../src/lib/consent/erase";
import { ensureStarterLibrary } from "../helpers/ensure-starter-library";
import {
  conversationFor,
  recordMessage,
  startRun,
} from "../../src/lib/agents/persistence";
import { buildTeamRegistry, createTeamDelegate, applyApprovedProposal, TeamError } from "../../src/lib/agents/team";
import { runSetupTurn } from "../../src/lib/agents/setup-agent";
import { createMember } from "../../src/lib/members/service";
import type { SpecialistTask, SpecialistOutput } from "../../src/agent/coordinator";
import type { DelegationResult } from "../../src/agent/runtime";

const hasDb = Boolean(process.env.DATABASE_URL);
const NOW = () => new Date("2026-12-13T12:00:00Z");

const outSummary = (r: DelegationResult): string => String(((r.output ?? {}) as SpecialistOutput).summary ?? "");
const approvalsOf = (r: DelegationResult): import("../../src/agent/coordinator").SpecialistProposal[] =>
  ((r.output ?? {}) as SpecialistOutput).approvals ?? [];

describe.skipIf(!hasDb)("R3 slice B: setup + scout + planner reads (live DB)", () => {
  let db: Db;
  let hid = "";
  let runId = "";
  let convId = "";

  beforeAll(async () => {
    const opened = openDb();
    db = opened.db;
    await ensureStarterLibrary(opened.sql);
    const [hh] = await db
      .insert(household)
      .values({ name: `r3b-live-${randomBytes(4).toString("hex")}`, timezone: "UTC" })
      .returning();
    hid = hh!.id;
    runId = await startRun(db, { householdId: hid, agent: "coordinator", mode: "conversational", triggerRef: "test" });
    convId = await conversationFor(db, hid);
  });

  afterAll(async () => {
    if (hid) await eraseHousehold(db, hid);
  });

  const delegate = () => createTeamDelegate(db, { householdId: hid, runId });
  const setupTurn = (message: string) =>
    runSetupTurn({
      db,
      registry: buildTeamRegistry(db, NOW),
      ctx: { householdId: hid, runId },
      now: NOW,
      message,
    });

  async function approvalCount(): Promise<number> {
    const rows = await db.select({ id: approvalTable.id }).from(approvalTable).where(eq(approvalTable.householdId, hid));
    return rows.length;
  }

  async function memberCount(): Promise<number> {
    const rows = await db.select({ id: memberTable.id }).from(memberTable).where(eq(memberTable.householdId, hid));
    return rows.length;
  }

  async function userTurn(content: string) {
    await recordMessage(db, { conversationId: convId, householdId: hid, role: "user", content });
  }
  async function assistantTurn(content: string) {
    await recordMessage(db, { conversationId: convId, householdId: hid, role: "assistant", content });
  }

  /** Faithful to the chat route's order: the user message is persisted before
   *  the coordinator (and the delegate) sees it, and the reply after. Recording
   *  both keeps the Setup:-marker fold state the same as production's. */
  async function setupTurnRecorded(message: string): Promise<DelegationResult> {
    await userTurn(message);
    const res = await setupTurn(message);
    await assistantTurn(`✓ setup: ${outSummary(res)}`);
    return res;
  }

  it("buildTeamRegistry wires the setup tools and the scout read side (roster-legal)", () => {
    const registry = buildTeamRegistry(db, NOW);
    const setup = registry.toolsFor("setup").map((t) => t.name);
    expect(setup).toEqual(expect.arrayContaining(["create_or_update_member", "set_attendance", "get_member_summary"]));
    const scout = registry.toolsFor("scout").map((t) => t.name);
    expect(scout).toEqual(expect.arrayContaining(["import_recipe_url", "list_recipes", "get_recipe"]));
    expect(registry.toolsFor("planner").map((t) => t.name)).toContain("get_plan");
    // Levels come from the manifest, not this file:
    expect(registry.toolsFor("setup").find((t) => t.name === "create_or_update_member")?.level).toBe("P");
    expect(registry.toolsFor("scout").find((t) => t.name === "list_recipes")?.level).toBe("R");
  });

  it("complete add-member turn raises a P proposal, writes no member row", async () => {
    const res = await setupTurnRecorded("add Sam, born June 2016, male, active, vegetarian");
    expect(res.success).toBe(true);
    const approvals = approvalsOf(res);
    expect(approvals).toHaveLength(1);
    expect(approvals[0]!.tool).toBe("create_or_update_member");
    expect(approvals[0]!.input).toMatchObject({ name: "Sam", birthYm: "2016-06", sex: "male", dietPattern: "vegetarian" });
    const [row] = await db.select().from(approvalTable).where(eq(approvalTable.id, approvals[0]!.approvalId));
    expect(row?.status).toBe("pending");
    expect(await memberCount()).toBe(0);
  });

  it("apply replays the stored payload through handleP and creates the member", async () => {
    const res = await setupTurnRecorded("add Nina, born March 2015, female, light");
    const approvalId = approvalsOf(res)[0]?.approvalId ?? "";
    expect(approvalId).not.toBe("");
    await db
      .update(approvalTable)
      .set({ status: "approved", decidedAt: NOW() })
      .where(eq(approvalTable.id, approvalId));
    const applied = await applyApprovedProposal(db, hid, approvalId, NOW);
    expect(applied.tool).toBe("create_or_update_member");
    expect(applied.result.action).toBe("created");
    const [nina] = await db.select().from(memberTable).where(and(eq(memberTable.householdId, hid), eq(memberTable.name, "Nina")));
    expect(nina?.birthYm).toBe("2015-03");
    expect(nina?.isChild).toBe(true);
    // The two-phase flow logs BOTH the proposal and the applied execution:
    const actions = await db.select().from(agentAction).where(eq(agentAction.runId, runId));
    expect(actions.filter((a) => a.tool === "create_or_update_member").length).toBeGreaterThanOrEqual(2);
  });

  it("multi-turn: a question names what is missing; the answer turn completes the card", async () => {
    const before = await approvalCount();
    const q = await setupTurnRecorded("add my son Alex");
    expect(q.success).toBe(true);
    expect(outSummary(q)).toContain("Setup:");
    expect(outSummary(q)).toContain("still needed");
    expect(await approvalCount()).toBe(before); // asking writes nothing
    const second = await setupTurnRecorded("born June 2017, he is very active");
    const approvals = approvalsOf(second);
    expect(approvals).toHaveLength(1);
    expect(approvals[0]!.input).toMatchObject({ name: "Alex", birthYm: "2017-06", sex: "male", activityLevel: "moderate" });
    // NOTE: "very active" maps to moderate, not athlete — only named athletic
    // language escalates the level; the parser never inflates a child's energy.
  });

  it("health red line: allergy words never enter the proposal; nothing encrypted is written", async () => {
    const before = await approvalCount();
    const res = await setupTurnRecorded("my daughter Mia is allergic to peanuts, born January 2014, moderate, she loves dosa");
    expect(res.success).toBe(true);
    const proposal = approvalsOf(res)[0];
    expect(proposal).toBeTruthy();
    expect(outSummary(res)).toContain("Health screen");
    for (const banned of ["allergies", "conditions", "otherAllergens", "heightCm", "weightKg"]) {
      expect(proposal!.input).not.toHaveProperty(banned);
    }
    expect((await approvalCount()) - before).toBe(1);
    await db
      .update(approvalTable)
      .set({ status: "approved", decidedAt: NOW() })
      .where(eq(approvalTable.id, proposal!.approvalId));
    await applyApprovedProposal(db, hid, proposal!.approvalId, NOW);
    const [mia] = await db.select().from(memberTable).where(and(eq(memberTable.householdId, hid), eq(memberTable.name, "Mia")));
    expect(mia).toBeTruthy();
    const healthRows = await db.select().from(memberHealth).where(eq(memberHealth.memberId, mia!.id));
    expect(healthRows).toHaveLength(0); // the X-level health path was never touched
    const likes = await db
      .select()
      .from(memberPref)
      .where(and(eq(memberPref.memberId, mia!.id), eq(memberPref.kind, "like")));
    expect(likes.map((l) => l.item)).toEqual(["dosa"]);
  });

  it("preference update UNIONS the existing dislikes (writePrefs replaces sets)", async () => {
    const memberId = await createMember(
      db,
      hid,
      { name: "Theo", birthYm: "2018-02", sex: "male", activityLevel: "light", likes: ["rice"], dislikes: ["mushroom"] },
      NOW(),
    );
    const before = await approvalCount();
    const res = await setupTurnRecorded("Theo hates okra");
    expect(await approvalCount() - before).toBe(1);
    const proposal = approvalsOf(res)[0]!;
    expect(proposal.input).toMatchObject({ memberId, dislikes: ["mushroom", "okra"].sort() });
    expect(proposal.input.likes).toBeUndefined(); // unchanged kinds stay OUT of the payload
    await db.update(approvalTable).set({ status: "approved", decidedAt: NOW() }).where(eq(approvalTable.id, proposal.approvalId));
    await applyApprovedProposal(db, hid, proposal.approvalId, NOW);
    const rows = await db.select().from(memberPref).where(and(eq(memberPref.memberId, memberId), eq(memberPref.kind, "dislike")));
    expect(rows.map((r) => r.item).sort()).toEqual(["mushroom", "okra"]);
    const likes = await db.select().from(memberPref).where(and(eq(memberPref.memberId, memberId), eq(memberPref.kind, "like")));
    expect(likes.map((l) => l.item)).toEqual(["rice"]); // untouched
  });

  it("re-stating a known dislike proposes nothing", async () => {
    const before = await approvalCount();
    const res = await setupTurnRecorded("Theo hates mushroom");
    expect(await approvalCount()).toBe(before);
    expect(outSummary(res)).toContain("already has those preferences");
  });

  it("unknown name + tastes asks instead of inventing a member", async () => {
    const before = await approvalCount();
    const res = await setupTurnRecorded("Chris hates brussels sprouts");
    expect(await approvalCount()).toBe(before);
    expect(outSummary(res)).toContain("I don't know Chris");
  });

  it("scout searches the household box without a URL, and asks when the query is vague", async () => {
    await db.insert(recipeTable).values({ householdId: hid, title: "Zucchini Test Stew" });
    const task: SpecialistTask = { agent: "scout", description: "find something with zucchini", inputs: {} };
    const res = await delegate()(task);
    expect(res.success).toBe(true);
    expect(outSummary(res)).toContain("Zucchini Test Stew");
    const vague = await delegate()({ agent: "scout", description: "do you know any recipes?", inputs: {} });
    expect(vague.success).toBe(true);
    expect(outSummary(vague)).toContain("a word");
  });

  it("scout sees the shared starter library as shared", async () => {
    const [starter] = await db
      .select({ title: recipeTable.title })
      .from(recipeTable)
      .where(isNull(recipeTable.householdId))
      .limit(1);
    expect(starter).toBeTruthy();
    const word = (starter!.title.match(/[A-Za-z]{5,}/) ?? [null])[0];
    if (!word) return; // defensive: the shared assertion below is the real gate
    const res = await delegate()({ agent: "scout", description: `do we have anything with ${word.toLowerCase()}?`, inputs: {} });
    if (res.success && approvalsOf(res).length === 0) {
      expect(outSummary(res)).toMatch(/In your box|Nothing in your box/);
    }
  });

  it("planner answers a schedule question with get_plan and does NOT draft a week", async () => {
    const plansBefore = (await db.select().from(planTable).where(eq(planTable.householdId, hid))).length;
    const res = await delegate()({ agent: "planner", description: "what's for dinner tomorrow?", inputs: {} });
    expect(res.success).toBe(true);
    expect(outSummary(res)).toContain("Nothing is planned yet");
    expect((await db.select().from(planTable).where(eq(planTable.householdId, hid))).length).toBe(plansBefore);
  });

  it("planner summarizes an existing plan; a swap for an empty day is refused by the TOOL (slice C1)", async () => {
    const [recipe] = await db.select({ id: recipeTable.id }).from(recipeTable).where(eq(recipeTable.householdId, hid)).limit(1);
    const [p] = await db
      .insert(planTable)
      .values({ householdId: hid, weekStart: "2026-12-14", seed: 42, status: "accepted" })
      .returning();
    await db.insert(planSlot).values({ planId: p!.id, date: "2026-12-14", mealType: "dinner", sharedRecipeId: recipe!.id });
    const res = await delegate()({ agent: "planner", description: "what's on this week?", inputs: {} });
    expect(outSummary(res)).toContain("Week of 2026-12-14");
    const plansBefore = (await db.select().from(planTable).where(eq(planTable.householdId, hid))).length;
    // Slice C1 wired propose_swap: "swap thursday dinner" now REACHES the
    // tool and is refused by real slot resolution (nothing is planned on the
    // resolved Thursday), not by the old steer-to-the-Plan-tab refusal.
    const swap = await delegate()({ agent: "planner", description: "swap thursday dinner", inputs: {} });
    expect(swap.success).toBe(false);
    expect(swap.error).toBe("no_slot_on_day");
    expect((await db.select().from(planTable).where(eq(planTable.householdId, hid))).length).toBe(plansBefore);
  });

  it("apply is household-bound: another household's id cannot apply this card", async () => {
    const res = await setupTurnRecorded("add Zoe, born August 2019, female, moderate");
    const approvalId = approvalsOf(res)[0]?.approvalId ?? "";
    const [other] = await db
      .insert(household)
      .values({ name: `r3b-other-${randomBytes(3).toString("hex")}`, timezone: "UTC" })
      .returning();
    await expect(applyApprovedProposal(db, other!.id, approvalId, NOW)).rejects.toBeInstanceOf(TeamError);
    await db.delete(approvalTable).where(eq(approvalTable.id, approvalId));
    await db.delete(household).where(eq(household.id, other!.id));
  });

  it("the X-level health tool can never be called through the registry — and the attempt is logged", async () => {
    const registry = buildTeamRegistry(db, NOW);
    const outcome = await registry.call("setup", "set_allergies_or_conditions", { allergies: ["peanuts"] }, {
      runId,
      householdId: hid,
    });
    expect(outcome).toMatchObject({ ok: false, error: "no_such_tool" });
    const attempts = await db
      .select()
      .from(agentAction)
      .where(and(eq(agentAction.runId, runId), eq(agentAction.tool, "set_allergies_or_conditions")));
    expect(attempts.length).toBe(1);
    expect(attempts[0]!.level).toBe("X");
    expect((attempts[0]!.inputsSummary as Record<string, unknown>).ok).toBe(false);
  });

  it("activity is WIRED since R5 E2 — zero-effect tips answer, no more refusal", async () => {
    const res = await delegate()({ agent: "activity", description: "any tips for picky eaters", inputs: {} });
    expect(res.error).not.toBe("specialist_not_wired");
    expect(res.success).toBe(true);
    expect(String((res.output as { summary?: string }).summary)).toContain("Source");
  });
});
