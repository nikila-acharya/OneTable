/**
 * WP-7.4 (M7, live DB): the §15 events actually fire at the real product
 * seams — plan generation, acceptance (+ own-source share), meal check-off
 * (and its idempotent press NOT ticking), approval decisions, and a
 * successful undo. All households opted IN; erased via PV03 after. The final
 * invariant test asserts the health-free claim ON the rows the product wrote:
 * every stored key is whitelisted and no value carries free text.
 */
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import {
  agentAction,
  agentRun,
  analyticsEvent,
  household,
  member,
  nudge as nudgeTable,
  planSlot,
} from "../../db/schema";
import { openDb, type Db } from "../../db/index";
import { eraseHousehold } from "../../src/lib/consent/erase";
import { ensureStarterLibrary } from "../helpers/ensure-starter-library";
import { generateWeekPlan } from "../../src/lib/planning/firstPlan";
import { approvePlan } from "../../src/lib/planning/actions";
import { setSlotOutcome } from "../../src/lib/tracking/outcome";
import { decideApproval, saveApproval, undoAction } from "../../src/lib/agents/persistence";

const hasDb = Boolean(process.env.DATABASE_URL);

describe.skipIf(!hasDb)("WP-7.4 product-seam events (live DB)", () => {
  let db: Db;
  let sqlc: ReturnType<typeof openDb>["sql"];
  const created: string[] = [];
  let hid = "";
  let planId = "";

  const events = async (event?: string) =>
    db
      .select()
      .from(analyticsEvent)
      .where(event
        ? and(eq(analyticsEvent.householdId, hid), eq(analyticsEvent.event, event))
        : eq(analyticsEvent.householdId, hid));

  beforeAll(async () => {
    if (!process.env.ENCRYPTION_KEY) process.env.ENCRYPTION_KEY = randomBytes(32).toString("base64");
    const opened = openDb();
    db = opened.db;
    sqlc = opened.sql;
    await ensureStarterLibrary(opened.sql);
    const [hh] = await db
      .insert(household)
      .values({ name: "r6-f3-hooks", tier: "household", timezone: "UTC", analyticsOptIn: true })
      .returning();
    hid = hh!.id;
    created.push(hid);
    await db.insert(member).values([
      { householdId: hid, name: "Anna", birthYm: "1990-05", sex: "female", activityLevel: "moderate", dietPattern: "unspecified" },
      { householdId: hid, name: "Bob", birthYm: "1988-03", sex: "male", activityLevel: "moderate", dietPattern: "unspecified" },
    ]);
  });

  afterAll(async () => {
    for (const id of created) await eraseHousehold(db, id);
    await sqlc?.end();
  });

  it("plan generation ticks plan_generated and acceptance ticks plan_accepted with a share", async () => {
    expect(await events("plan_generated")).toHaveLength(0);
    const gen = await generateWeekPlan(db, hid);
    expect(gen.created).toBe(true);
    planId = gen.planId;
    const genEvents = await events("plan_generated");
    expect(genEvents).toHaveLength(1);
    expect(genEvents[0]!.props).toEqual({ created_by: "agent" });

    const acc = await approvePlan(db, hid, gen.planId);
    expect(acc.status).toBe("accepted");
    const accEvents = await events("plan_accepted");
    expect(accEvents).toHaveLength(1);
    const share = accEvents[0]!.props.own_source_share;
    expect(typeof share).toBe("number");
    expect(share).toBeGreaterThanOrEqual(0);
    expect(share).toBeLessThanOrEqual(1);

    // idempotent re-approve ticks nothing (it returns before the tx/hook)
    await approvePlan(db, hid, gen.planId);
    expect(await events("plan_accepted")).toHaveLength(1);
  });

  it("meal check-off ticks slot_outcome; the idempotent press does not", async () => {
    expect(planId, "plan from the previous step").toBeTruthy();
    const slots = await db.select().from(planSlot).where(eq(planSlot.planId, planId));
    expect(slots.length).toBeGreaterThan(0);
    const target = slots[0]!;

    const r = await setSlotOutcome(db, hid, target.id, "cooked");
    expect(r.actionId).toBeTruthy();
    const rows = await events("slot_outcome");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.props).toEqual({ meal_type: target.mealType, outcome: "cooked" });

    // same mark again: the idempotent press returned before the hook fired
    await setSlotOutcome(db, hid, target.id, "cooked");
    expect(await events("slot_outcome")).toHaveLength(1);
  });

  it("approval decisions tick approval_decided with the manifest tool id", async () => {
    const [run] = await db
      .insert(agentRun)
      .values({ householdId: hid, agent: "coordinator", mode: "chat" })
      .returning({ id: agentRun.id });
    const approvalId = await saveApproval(db, {
      householdId: hid,
      runId: run!.id,
      card: {
        id: "c-1",
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
        householdId: hid,
        proposedBy: "coordinator",
        tool: "draft_plan",
        summary: "Draft week",
      },
    });
    const outcome = await decideApproval(db, hid, approvalId, "approve");
    expect(outcome).toBe("approved");
    const rows = await events("approval_decided");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.props).toEqual({ tool: "draft_plan", decision: "approve" });

    const second = await saveApproval(db, {
      householdId: hid,
      runId: run!.id,
      card: {
        id: "c-2",
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
        householdId: hid,
        proposedBy: "coordinator",
        tool: "schedule_nudge",
        summary: "Pantry nudge",
      },
    });
    await decideApproval(db, hid, second, "decline");
    const after = await events("approval_decided");
    expect(after).toHaveLength(2);
    expect(after.map((r) => (r.props as { decision: string }).decision).sort()).toEqual(["approve", "decline"]);
    await decideApproval(db, hid, approvalId, "approve"); // already_decided → silent
    expect(await events("approval_decided")).toHaveLength(2);
  });

  it("a successful undo ticks agent_action_undone; a refused revert does not", async () => {
    const [run] = await db
      .insert(agentRun)
      .values({ householdId: hid, agent: "coordinator", mode: "event" })
      .returning({ id: agentRun.id });
    const [ndg] = await db
      .insert(nudgeTable)
      .values({ householdId: hid, type: "spoilage", status: "pending", scheduledFor: new Date(Date.now() + 3_600_000) })
      .returning({ id: nudgeTable.id });

    const [action] = await db
      .insert(agentAction)
      .values({
        runId: run!.id,
        agent: "coordinator",
        tool: "schedule_nudge",
        level: "A",
        inputsSummary: { nudgeId: ndg!.id },
        undoPayload: { nudgeId: ndg!.id },
      })
      .returning({ id: agentAction.id });

    // sent nudges refuse their revert (documented honesty) — proves the event
    // marks only SUCCESSFUL undos
    const [ndg2] = await db
      .insert(nudgeTable)
      .values({ householdId: hid, type: "spoilage", status: "sent", scheduledFor: new Date(), sentAt: new Date() })
      .returning({ id: nudgeTable.id });
    const [badAction] = await db
      .insert(agentAction)
      .values({
        runId: run!.id,
        agent: "coordinator",
        tool: "schedule_nudge",
        level: "A",
        inputsSummary: {},
        undoPayload: { nudgeId: ndg2!.id },
      })
      .returning({ id: agentAction.id });

    expect(await undoAction(db, hid, action!.id)).toBe("undone");
    const undone = await events("agent_action_undone");
    expect(undone).toHaveLength(1);
    expect(undone[0]!.props).toEqual({ tool: "schedule_nudge" });

    expect(await undoAction(db, hid, badAction!.id)).toBe("revert_failed");
    expect(await events("agent_action_undone")).toHaveLength(1);
  });

  it("STRUCTURAL invariant: rows the product wrote carry no free text anywhere", async () => {
    const rows = await events();
    expect(rows.length).toBeGreaterThan(0);
    const ALLOWED_KEYS = new Set([
      "to", "created_by", "own_source_share", "tool", "decision",
      "meal_type", "outcome", "via", "granted", "seconds",
    ]);
    for (const r of rows) {
      for (const [k, v] of Object.entries(r.props)) {
        expect(ALLOWED_KEYS.has(k), `${r.event}.${k}`).toBe(true);
        if (typeof v === "string") {
          // enums and tool ids only: no spaces, no apostrophes, no member words
          expect(v).toMatch(/^[a-z][a-z0-9_]{0,39}$/);
        }
        expect(["string", "number", "boolean"]).toContain(typeof v);
      }
      expect(r.event).toMatch(/^[a-z_]+$/);
    }
  });
});
