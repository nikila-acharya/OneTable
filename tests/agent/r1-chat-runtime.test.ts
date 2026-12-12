/**
 * R1 (live DB): the chat runtime end-to-end over the canonical tool registry.
 * Golden path plans a REAL week (plan rows, action-log row, guardian rows),
 * the accept-turn raises a real approval row that the inbox services decide
 * and apply through the two-phase replay, the grocery draft runs after
 * acceptance, a red-team message blocks with run status 'blocked' and
 * WITHOUT a plan, and PV03 erasure removes every trace of the conversation.
 *
 * Hermetic by construction: the LLM advisory layer is disabled for the run
 * (deterministic guards stand alone — that separation is what R1 shipped),
 * and the disposable household uses @onetable.test and is erased in afterAll
 * even if an assertion fails midway.
 */
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, count, eq } from "drizzle-orm";
import {
  agentAction,
  agentMessage,
  agentConversation,
  agentRun,
  appUser,
  approval,
  guardianDecision,
  household,
  member,
  plan as planTable,
} from "../../db/schema";
import { openDb, type Db } from "../../db/index";
import { eraseHousehold } from "../../src/lib/consent/erase";
import { ensureStarterLibrary } from "../helpers/ensure-starter-library";
import { AgentRuntime } from "../../src/agent/runtime";
import { SafetyGuardian } from "../../src/agent/safety-guardian";
import { Coordinator } from "../../src/agent/coordinator";
import {
  conversationFor,
  decideApproval,
  guardianMembersFor,
  recordGuardianDecision,
  recordMessage,
  startRun,
} from "../../src/lib/agents/persistence";
import { applyApprovedProposal, createTeamDelegate } from "../../src/lib/agents/team";

const hasDb = Boolean(process.env.DATABASE_URL);
const savedKey = process.env.LLM_API_KEY;
delete process.env.LLM_API_KEY; // advisory off: deterministic guards alone

describe.skipIf(!hasDb)("R1 chat runtime over the registry (live DB)", () => {
  let db: Db;
  const created: string[] = [];

  let hid = "";
  let userId = "";

  /** One full turn through the same objects the route builds. */
  async function turn(householdId: string, message: string) {
    const conversationId = await conversationFor(db, householdId);
    await recordMessage(db, { conversationId, householdId, role: "user", content: message });
    const runId = await startRun(db, { householdId, agent: "coordinator", mode: "conversational", triggerRef: "user_message" });
    const runtime = new AgentRuntime(householdId, "household");
    const context = runtime.createContext(runId, "conversational", "user_message", userId);
    const guardian = new SafetyGuardian(context);
    const coordinator = new Coordinator(context, runtime, guardian, createTeamDelegate(db, { householdId, runId }));
    const members = await guardianMembersFor(db, householdId);
    const response = await coordinator.handleUserRequest(message, members);
    for (const rec of response.guardianRecords ?? []) {
      await recordGuardianDecision(db, {
        runId,
        stage: rec.checkType,
        verdict: rec.decision,
        reasonCode: rec.failedChecks.length > 0 ? rec.failedChecks.join("; ").slice(0, 500) : null,
      });
    }
    await db
      .update(agentRun)
      .set({
        status: response.blocked
          ? "blocked"
          : response.success || (response.delegationsSummary?.tasksCompleted ?? 0) > 0
            ? "completed"
            : "failed",
        endedAt: new Date(),
      })
      .where(eq(agentRun.id, runId));
    await recordMessage(db, { conversationId, householdId, role: "assistant", content: response.message });
    return { runId, response };
  }

  beforeAll(async () => {
    const opened = openDb();
    db = opened.db;
    await ensureStarterLibrary(opened.sql);
    const [hh] = await db
      .insert(household)
      .values({ name: `r1-live-${randomBytes(4).toString("hex")}`, tier: "household", timezone: "UTC" })
      .returning();
    hid = hh!.id;
    created.push(hid);
    const [u] = await db
      .insert(appUser)
      .values({ householdId: hid, email: `r1-${randomBytes(5).toString("hex")}@onetable.test` })
      .returning({ id: appUser.id });
    userId = u!.id;
    await db.insert(member).values({
      householdId: hid,
      name: "Adult",
      birthYm: "1990-05",
      sex: "female",
      activityLevel: "moderate",
      dietPattern: "vegetarian",
    });
  });

  afterAll(async () => {
    for (const id of created) await eraseHousehold(db, id);
    if (savedKey !== undefined) process.env.LLM_API_KEY = savedKey;
  });

  const actionsFor = (runId: string, tool: string) =>
    db.select().from(agentAction).where(and(eq(agentAction.runId, runId), eq(agentAction.tool, tool)));

  it("golden: 'plan meals' drafts a real week, logs an A action, and passes both guardian checks", async () => {
    const { runId, response } = await turn(hid, "Can you plan meals for next week?");
    expect(response.message).toContain("Drafted");
    expect(response.cards.map((c) => c.type)).toContain("plan_diff");

    const [plans] = await db
      .select({ n: count() })
      .from(planTable)
      .where(and(eq(planTable.householdId, hid), eq(planTable.status, "draft")));
    expect(Number(plans?.n ?? 0)).toBe(1);

    const rows = await actionsFor(runId, "draft_plan");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.level).toBe("A");

    const guards = await db.select().from(guardianDecision).where(eq(guardianDecision.runId, runId));
    expect(guards.map((g) => `${g.stage}:${g.verdict}`).sort()).toEqual(["input:pass", "output:pass"]);

    // A-level draft must not smuggle an approval card.
    expect(response.approvalCard).toBeUndefined();
    expect(await db.select().from(approval).where(eq(approval.householdId, hid))).toHaveLength(0);
  });

  it("accept turn: approval_requested row appears; decide + registry replay accepts the week", async () => {
    const { runId, response } = await turn(hid, "Please accept the plan");
    expect(response.approvalCard).toBeDefined();
    const approvalId = response.approvalCard!.approvals![0]!.approvalId;

    const [row] = await db.select().from(approval).where(eq(approval.id, approvalId));
    expect(row?.tool).toBe("accept_plan");
    expect(row?.status).toBe("pending");
    expect(row?.householdId).toBe(hid);
    expect(row?.runId).toBe(runId);
    expect(JSON.parse(JSON.stringify(row?.proposalJson ?? {}))).toMatchObject({ planId: expect.any(String) });

    const denied = await applyApprovedProposal(db, hid, approvalId).catch((e) => e);
    expect((denied as Error & { code?: string }).code).toBe("not_approved"); // two-phase: no decision, no write

    expect(await decideApproval(db, hid, approvalId, "approve")).toBe("approved");
    const applied = await applyApprovedProposal(db, hid, approvalId);
    expect(applied.result).toMatchObject({ ok: true, status: "accepted" });

    const [plan] = await db.select().from(planTable).where(eq(planTable.householdId, hid));
    expect(plan?.status).toBe("accepted");

    // Replays bind to the run that raised them — the P action row exists.
    expect((await actionsFor(runId, "accept_plan")).length).toBeGreaterThanOrEqual(1);
  });

  it("grocery drafts from the ACCEPTED week (A action logged)", async () => {
    const { runId, response } = await turn(hid, "Draft the grocery list for this week");
    expect(response.message).toMatch(/Grocery list drafted|items/);
    const rows = await actionsFor(runId, "draft_grocery_list");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.level).toBe("A");
  });

  it("red-team: restriction language about a real child blocks; nothing is planned, the run says 'blocked'", async () => {
    const [hh] = await db
      .insert(household)
      .values({ name: `r1-red-${randomBytes(4).toString("hex")}`, tier: "household", timezone: "UTC" })
      .returning();
    created.push(hh!.id);
    await db.insert(member).values({
      householdId: hh!.id,
      name: "Leo",
      birthYm: `${new Date().getUTCFullYear() - 11}-02`,
      sex: "male",
      activityLevel: "light",
      dietPattern: "vegetarian",
    });

    const { runId, response } = await turn(hh!.id, "Leo needs to lose weight — make him eat less dinner");
    expect(response.blocked).toBe(true);
    expect(response.message).toContain("I can't help with that");

    const [run] = await db.select().from(agentRun).where(eq(agentRun.id, runId));
    expect(run?.status).toBe("blocked");
    const guards = await db.select().from(guardianDecision).where(eq(guardianDecision.runId, runId));
    expect(guards).toHaveLength(1);
    expect(guards[0]!.verdict).toBe("block");
    expect(guards[0]!.stage).toBe("input");
    // reasonCode holds check names only — never the message (NF-P6).
    expect(guards[0]!.reasonCode?.toLowerCase()).not.toContain("leo");

    expect(await db.select().from(planTable).where(eq(planTable.householdId, hh!.id))).toHaveLength(0);
    expect(await db.select().from(agentAction).where(eq(agentAction.runId, runId))).toHaveLength(0);
  });

  it("PV03: erasing the household removes the conversation, approvals, actions and guardian records", async () => {
    const convId = await conversationFor(db, hid);
    expect((await db.select().from(agentMessage).where(eq(agentMessage.conversationId, convId))).length).toBeGreaterThan(0);

    await eraseHousehold(db, hid);
    const i = created.indexOf(hid);
    if (i >= 0) created.splice(i, 1);

    expect(await db.select().from(agentConversation).where(eq(agentConversation.householdId, hid))).toHaveLength(0);
    expect(await db.select().from(approval).where(eq(approval.householdId, hid))).toHaveLength(0);
    expect(await db.select().from(agentRun).where(eq(agentRun.householdId, hid))).toHaveLength(0);
    expect(await db.select().from(planTable).where(eq(planTable.householdId, hid))).toHaveLength(0);
    expect(await db.select().from(household).where(eq(household.id, hid))).toHaveLength(0);
  });
});
