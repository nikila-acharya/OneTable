/**
 * R3 slice C2 (live DB) — WP-4.10 / AG06: autonomy settings + agent pause
 * end to end. Disposable @onetable.test households, erased in afterAll via
 * the PV03 seam. What this pins:
 *  - the settings row round-trips and an ABSENT row synthesizes the PRD
 *    defaults (nothing needs a backfill);
 *  - household_agent_settings cascades with the household (PV03);
 *  - the weekly cycle runs on the HOUSEHOLD'S day/hour, not just the Sunday
 *    default — including the occurrence key it writes;
 *  - a paused household is invisible to the scan and refused by the cycle;
 *  - a demoted draft_plan in the SCHEDULED cycle posts an approval card and
 *    creates no plan (code 'ask_first');
 *  - buildTeamRegistry with the household's overrides turns an A tool into a
 *    two-phase P flow in CHAT-shaped calls too (approval before any write).
 */
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import {
  approval as approvalTable,
  household,
  householdAgentSettings,
  plan as planTable,
} from "../../db/schema";
import { openDb, type Db } from "../../db/index";
import { eraseHousehold } from "../../src/lib/consent/erase";
import { ensureStarterLibrary } from "../helpers/ensure-starter-library";
import { createMember } from "../../src/lib/members/service";
import {
  AgentSettingsError,
  loadAgentSettings,
  updateAgentSettings,
} from "../../src/lib/agents/settings";
import { buildTeamRegistry } from "../../src/lib/agents/team";
import { startRun } from "../../src/lib/agents/persistence";
import { listDueHouseholds, runWeeklyPlanningCycle } from "../../src/lib/agents/weekly-cycle";

const hasDb = Boolean(process.env.DATABASE_URL);

/** Wednesday 2026-12-16 16:00 UTC — 9h after a 07:00 Wednesday occurrence. */
const WED_PM = () => new Date("2026-12-16T16:00:00Z");
/** Sunday 2026-12-13 16:00 UTC — 7h after the default 09:00 Sunday. */
const SUNDAY_PM = () => new Date("2026-12-13T16:00:00Z");

async function makeHousehold(db: Db, name: string, adultName: string): Promise<string> {
  const [hh] = await db
    .insert(household)
    .values({ name: `${name}-${randomBytes(4).toString("hex")}`, timezone: "UTC" })
    .returning();
  await createMember(
    db,
    hh!.id,
    { name: adultName, birthYm: "1990-05", sex: "female", activityLevel: "moderate" },
    SUNDAY_PM(),
  );
  return hh!.id;
}

describe.skipIf(!hasDb)("R3 slice C2: AG06 autonomy + pause (live DB)", () => {
  let db: Db;
  let sql!: ReturnType<typeof openDb>["sql"];
  const ids: string[] = [];

  beforeAll(async () => {
    const opened = openDb();
    db = opened.db;
    sql = opened.sql;
    await ensureStarterLibrary(sql);
  });

  afterAll(async () => {
    for (const id of ids) await eraseHousehold(db, id);
  });

  describe("settings service", () => {
    let hid = "";
    beforeAll(async () => {
      hid = await makeHousehold(db, "r3c2-service", "Ada");
      ids.push(hid);
    });

    it("absent row = PRD defaults, unpaused", async () => {
      const s = await loadAgentSettings(db, hid);
      expect(s).toEqual({
        exists: false,
        agentPaused: false,
        askFirstTools: [],
        weeklyRunWeekday: 0,
        weeklyRunHour: 9,
        quietStartMinute: 21 * 60,
        quietEndMinute: 7 * 60,
        nudgeCapPerDay: 2,
      });
    });

    it("partial upsert round-trips; a settings-only patch never touches the pause column", async () => {
      const after = await updateAgentSettings(db, hid, {
        askFirstTools: ["draft_plan", "write_memory"],
        weeklyRunWeekday: 3,
        weeklyRunHour: 7,
      });
      expect(after.exists).toBe(true);
      expect(after.askFirstTools).toEqual(["draft_plan", "write_memory"]);
      expect(after.weeklyRunWeekday).toBe(3);
      expect(after.weeklyRunHour).toBe(7);
      expect(after.agentPaused).toBe(false); // untouched
      const [row] = await db
        .select({ quiet: householdAgentSettings.quietStartMinute })
        .from(householdAgentSettings)
        .where(eq(householdAgentSettings.householdId, hid));
      expect(row!.quiet).toBe(21 * 60); // default preserved through the upsert
    });

    it("the pause switch writes the household column (shared with the dispatcher)", async () => {
      const after = await updateAgentSettings(db, hid, { agentPaused: true });
      expect(after.agentPaused).toBe(true);
      const [hh] = await db.select({ p: household.agentPaused }).from(household).where(eq(household.id, hid));
      expect(hh!.p).toBe(true);
      await updateAgentSettings(db, hid, { agentPaused: false });
    });

    it("an invalid patch is refused and changes nothing in the table", async () => {
      const before = await loadAgentSettings(db, hid);
      await expect(updateAgentSettings(db, hid, { askFirstTools: ["accept_plan"] })).rejects.toThrow(AgentSettingsError);
      await expect(updateAgentSettings(db, hid, { weeklyRunHour: 24 })).rejects.toThrow(AgentSettingsError);
      const after = await loadAgentSettings(db, hid);
      expect(after.askFirstTools).toEqual(before.askFirstTools);
      expect(after.weeklyRunHour).toBe(before.weeklyRunHour);
    });
  });

  describe("per-household schedule + pause in the dispatcher", () => {
    let wed = "";
    let paused = "";

    beforeAll(async () => {
      wed = await makeHousehold(db, "r3c2-wed", "Bea");
      paused = await makeHousehold(db, "r3c2-paused", "Cy");
      ids.push(wed, paused);
      await updateAgentSettings(db, wed, { weeklyRunWeekday: 3, weeklyRunHour: 7 });
      await updateAgentSettings(db, paused, { weeklyRunWeekday: 3, weeklyRunHour: 7, agentPaused: true });
    });

    it("a Wednesday-07:00 household is not_due on the Sunday clock", async () => {
      const res = await runWeeklyPlanningCycle(db, wed, { now: SUNDAY_PM });
      expect(res.code).toBe("not_due");
    });

    it("…and runs on its own Wednesday, keyed by the Wednesday date", async () => {
      const res = await runWeeklyPlanningCycle(db, wed, { now: WED_PM });
      expect(res.code).toBe("ran");
      expect(res.occurrenceDate).toBe("2026-12-16");
      expect(res.approvalId).toBeTruthy();
    });

    it("the scan finds the unpaused Wednesday household and never the paused one", async () => {
      const due = await listDueHouseholds(db, { now: WED_PM });
      expect(due.some((d) => d.householdId === wed)).toBe(true);
      expect(due.some((d) => d.householdId === paused)).toBe(false);
      expect(due.find((d) => d.householdId === wed)?.occurrenceDate).toBe("2026-12-16");
    });

    it("an unpaused household with a default schedule still follows Sunday", async () => {
      // 'wed' was due on Wednesday; a DEFAULT household is due on the Sunday
      // clock instead — and NOT due mid-week (proves the fallback, not a blanket 'always').
      const plain = await makeHousehold(db, "r3c2-default", "Dee");
      ids.push(plain);
      const res = await runWeeklyPlanningCycle(db, plain, { now: WED_PM });
      expect(res.code).toBe("not_due");
    });
  });

  describe("autonomy in the two run paths", () => {
    it("scheduled cycle: demoted draft_plan posts an approval card and creates no plan", async () => {
      const hid = await makeHousehold(db, "r3c2-askfirst", "Eve");
      ids.push(hid);
      await updateAgentSettings(db, hid, { askFirstTools: ["draft_plan"] });

      const res = await runWeeklyPlanningCycle(db, hid, { now: SUNDAY_PM });
      expect(res.code).toBe("ask_first");
      expect(res.approvalId).toBeTruthy();

      const plans = await db.select().from(planTable).where(eq(planTable.householdId, hid));
      expect(plans.length).toBe(0);
      const [card] = await db
        .select()
        .from(approvalTable)
        .where(and(eq(approvalTable.householdId, hid), eq(approvalTable.tool, "draft_plan")));
      expect(card).toBeTruthy();
      expect(card!.status).toBe("pending");
    });

    it("chat-shaped registry call: the household's overrides demote draft_plan to P before any write", async () => {
      const hid = await makeHousehold(db, "r3c2-chatdemote", "Fay");
      ids.push(hid);
      await updateAgentSettings(db, hid, { askFirstTools: ["draft_plan"] });

      // exactly what the chat route now does every turn:
      const settings = await loadAgentSettings(db, hid);
      const runId = await startRun(db, { householdId: hid, agent: "coordinator", mode: "conversational", triggerRef: "unit" });
      const registry = buildTeamRegistry(db, SUNDAY_PM, Object.fromEntries(settings.askFirstTools.map((n) => [n, "P"] as const)));
      const out = await registry.call("planner", "draft_plan", {}, { householdId: hid, runId });
      expect(out.ok).toBe(true);
      if (!out.ok) return;
      expect(out.outcome).toBe("approval_requested");
      const plans = await db.select().from(planTable).where(eq(planTable.householdId, hid));
      expect(plans.length).toBe(0);
    });

    it("PV03: erasing a household erases its settings row with it", async () => {
      const hid = await makeHousehold(db, "r3c2-erase", "Gia");
      await updateAgentSettings(db, hid, { askFirstTools: ["reflow_week"] });
      await eraseHousehold(db, hid);
      const rows = await db
        .select()
        .from(householdAgentSettings)
        .where(eq(householdAgentSettings.householdId, hid));
      expect(rows.length).toBe(0);
    });
  });
});
