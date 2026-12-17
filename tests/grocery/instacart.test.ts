/**
 * R4 / WP-5.3 + WP-6.5 (live DB): the Instacart handoff keeps both PRD 5.5
 * ACs — nothing runs without an approval record bound to the list version,
 * and the mock NEVER touches the network (fetch is spied for the whole
 * flow). Plus the R4 guardian roster: ED-history arrives as a boolean flag
 * only (NF-P6). Disposable households, erased in afterAll.
 */
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi, type MockInstance } from "vitest";
import { eq } from "drizzle-orm";
import {
  agentRun,
  groceryList,
  household,
  member,
  memberHealth,
  planSlot,
  recipeIngredient,
} from "../../db/schema";
import { openDb, type Db } from "../../db/index";
import { encryptHealth } from "../../db/crypto";
import { eraseHousehold } from "../../src/lib/consent/erase";
import { generateWeekPlan } from "../../src/lib/planning/firstPlan";
import { approvePlan } from "../../src/lib/planning/actions";
import { draftGroceryList, GroceryError } from "../../src/lib/grocery/service";
import {
  instacartEnabled,
  latestListForHousehold,
  resolveHouseholdList,
} from "../../src/lib/grocery/instacart";
import { buildTeamRegistry, applyApprovedProposal, TeamError } from "../../src/lib/agents/team";
import { decideApproval, guardianMembersFor } from "../../src/lib/agents/persistence";
import { ensureStarterLibrary } from "../helpers/ensure-starter-library";

const hasDb = Boolean(process.env.DATABASE_URL);

describe.skipIf(!hasDb)("WP-5.3 instacart handoff + R4 roster flags (live DB)", () => {
  let db: Db;
  let sqlc: ReturnType<typeof openDb>["sql"];
  const created: string[] = [];
  let hid = "";
  let otherHid = "";
  let planId = "";
  let runId = "";
  let listId = "";
  let fetchSpy: MockInstance<typeof globalThis.fetch>;

  const ic = (on: boolean) => {
    if (on) process.env.FEATURE_INSTACART = "1";
    else delete process.env.FEATURE_INSTACART;
  };

  const raiseCard = async (target: { listId: string; version: number }) => {
    const registry = buildTeamRegistry(db);
    const outcome = await registry.call(
      "grocery",
      "send_to_instacart",
      target,
      { runId, householdId: hid },
    );
    if (!outcome.ok || outcome.outcome !== "approval_requested") {
      throw new Error(`expected approval_requested, got ${JSON.stringify(outcome)}`);
    }
    return outcome.approvalId;
  };

  beforeAll(async () => {
    if (!process.env.ENCRYPTION_KEY) process.env.ENCRYPTION_KEY = randomBytes(32).toString("base64");
    const opened = openDb();
    db = opened.db;
    sqlc = opened.sql;
    // Same as every other live-planning suite: without the starter library the
    // household pool is too small to plan under the ST-slot-time-cap (R2).
    await ensureStarterLibrary(opened.sql);
    fetchSpy = vi.spyOn(globalThis, "fetch");
    const [hh] = await db
      .insert(household)
      .values({ name: "r4-instacart", tier: "household", timezone: "UTC" })
      .returning();
    hid = hh!.id;
    created.push(hid);
    const [hh2] = await db
      .insert(household)
      .values({ name: "r4-instacart-other", tier: "household", timezone: "UTC" })
      .returning();
    otherHid = hh2!.id;
    created.push(otherHid);
    await db.insert(member).values([
      { householdId: hid, name: "Anna", birthYm: "1990-05", sex: "female", activityLevel: "moderate", dietPattern: "unspecified" },
      { householdId: hid, name: "Bob", birthYm: "1988-03", sex: "male", activityLevel: "moderate", dietPattern: "unspecified" },
    ]);
    const d = new Date();
    d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
    const weekStart = d.toISOString().slice(0, 10);
    const drafted = await generateWeekPlan(db, hid, new Date(`${weekStart}T12:00:00Z`));
    planId = drafted.planId;
    await approvePlan(db, hid, planId);
    const slots = await db.select().from(planSlot).where(eq(planSlot.planId, planId));
    const recipeIds = [...new Set(slots.map((s) => s.sharedRecipeId).filter(Boolean) as string[])];
    for (const rid of recipeIds) {
      const rows = await db.select().from(recipeIngredient).where(eq(recipeIngredient.recipeId, rid));
      if (!rows.length) {
        await db.insert(recipeIngredient).values([
          { recipeId: rid, position: 0, rawText: "2 cups milk" },
          { recipeId: rid, position: 1, rawText: "3 onions" },
        ]);
      }
    }
    const draft = await draftGroceryList(db, hid, { planId });
    listId = draft.listId;
    const [run] = await db
      .insert(agentRun)
      .values({ householdId: hid, agent: "grocery", mode: "chat", triggerRef: "r4-test", status: "running" })
      .returning({ id: agentRun.id });
    runId = run!.id;
  });

  afterAll(async () => {
    fetchSpy.mockRestore();
    ic(false);
    for (const id of created) await eraseHousehold(db, id);
    await sqlc.end({ timeout: 5 });
  });

  it("R4 roster: ED-history is a flag only — no condition text leaves the query", async () => {
    const [anna] = await db
      .select({ id: member.id })
      .from(member)
      .where(eq(member.householdId, hid))
      .orderBy(member.name);
    await db.insert(memberHealth).values({
      memberId: anna!.id,
      dataEnc: encryptHealth({
        heightCm: null,
        weightKg: null,
        conditions: ["eating-disorder history"],
        allergies: [],
        otherAllergens: [],
      }),
    });
    const roster = await guardianMembersFor(db, hid);
    expect(roster).toHaveLength(2);
    const flagged = roster.find((m) => m.memberId === anna!.id);
    expect(flagged?.edHistory).toBe(true);
    expect(roster.find((m) => m.memberId !== anna!.id)?.edHistory).toBe(false);
    // NF-P6: the roster object is flag-only — the encrypted condition text
    // never appears anywhere in it, and both sexes arrive for the floor pick.
    expect(JSON.stringify(roster)).not.toMatch(/eating|disorder/i);
    expect(roster.map((m) => m.sex).sort()).toEqual(["female", "male"]);
  });

  it("flag OFF end-to-end: card may exist, apply refuses, nothing writes, no network", async () => {
    ic(false);
    expect(instacartEnabled()).toBe(false);
    // Even a fully approved handoff cannot run while the flag is off.
    const approvalId = await raiseCard({ listId, version: 1 });
    expect(await decideApproval(db, hid, approvalId, "approve")).toBe("approved");
    await expect(applyApprovedProposal(db, hid, approvalId)).rejects.toBeInstanceOf(TeamError);
    let code = "";
    await applyApprovedProposal(db, hid, approvalId).catch((e: unknown) => {
      code = e instanceof TeamError ? e.code : String(e);
    });
    expect(code).toBe("instacart_disabled");
    const [row] = await db.select().from(groceryList).where(eq(groceryList.id, listId));
    expect(row!.instacartUrl).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("no approval record => the tool cannot run (two-phase P)", async () => {
    ic(true);
    const registry = buildTeamRegistry(db);
    const outcome = await registry.call(
      "grocery",
      "send_to_instacart",
      { listId, version: 1 },
      { runId, householdId: hid },
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) throw new Error("registry call failed");
    expect(outcome.outcome).toBe("approval_requested");
    const [row] = await db.select().from(groceryList).where(eq(groceryList.id, listId));
    expect(row!.instacartUrl).toBeNull(); // proposed, not executed
  });

  it("approve + apply stores the MOCK handoff link and never calls the network", async () => {
    ic(true);
    const approvalId = await raiseCard({ listId, version: 1 });
    expect(await decideApproval(db, hid, approvalId, "approve")).toBe("approved");
    const applied = await applyApprovedProposal(db, hid, approvalId);
    expect(applied.tool).toBe("send_to_instacart");
    expect(applied.result.ok).toBe(true);
    expect(String(applied.result.url)).toContain("instacart.com/mock-handoff/");
    expect(applied.result.mock).toBe(true);
    const [row] = await db.select().from(groceryList).where(eq(groceryList.id, listId));
    expect(row!.instacartUrl).toBe(String(applied.result.url));
    expect(row!.instacartSentAt).not.toBeNull();
    expect(row!.instacartVersion).toBe(1);
    expect(fetchSpy).not.toHaveBeenCalled(); // PRD 5.5 AC: no network call to Instacart
  });

  it("re-draft after approval invalidates the stale version", async () => {
    ic(true);
    const stale = await raiseCard({ listId, version: 1 });
    expect(await decideApproval(db, hid, stale, "approve")).toBe("approved");
    const redraft = await draftGroceryList(db, hid, { planId });
    expect(redraft.version).toBe(2);
    const latest = await latestListForHousehold(db, hid);
    expect(latest?.version).toBe(2);
    let err: unknown;
    await applyApprovedProposal(db, hid, stale).catch((e) => (err = e));
    expect(err).toBeInstanceOf(TeamError);
    expect((err as TeamError).message).toMatch(/version 2/);
    const [v1row] = await db.select().from(groceryList).where(eq(groceryList.id, listId));
    expect(v1row!.instacartVersion).toBe(1); // the previous approved handoff stands
  });

  it("household scoping: a foreign list id reads as not_found", async () => {
    ic(true);
    await expect(resolveHouseholdList(db, otherHid, listId)).rejects.toBeInstanceOf(GroceryError);
    expect(await latestListForHousehold(db, otherHid)).toBeNull();
  });
});
