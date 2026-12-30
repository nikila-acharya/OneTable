/**
 * WP-7.2 (second half) — per-tier monthly agent budgets: the §10.4 env
 * contract (exact names — the runtime rename incident is the precedent that a
 * wrong name fails SILENTLY, so precedence gets pinned here), the month
 * window maths, and the NF-10 behavior live: over cap, chat answers the
 * deterministic refusal creating NO run, the weekly cycle reports its code
 * creating NO run, and last month's spend does not count against this month.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomBytes, randomUUID } from "node:crypto";
import { count, eq } from "drizzle-orm";
import { openDb, type Db } from "../../db/index";
import { agentRun, household as householdTable } from "../../db/schema";
import { eraseHousehold } from "../../src/lib/consent/erase";
import {
  anyBudgetConfigured,
  BUDGET_ENV_NAMES,
  BUDGET_REFUSAL_COPY,
  budgetStateForTier,
  currentMonthUtcRange,
  householdBudgetState,
  monthlyTokenBudgetFor,
  parseBudget,
  tokensThisMonth,
} from "../../src/lib/agents/budget";
import { runChatTurn } from "../../src/lib/agents/turn";
import { runWeeklyPlanningCycle } from "../../src/lib/agents/weekly-cycle";

const hasDb = Boolean(process.env.DATABASE_URL);

/* ---------------------------------- pure ---------------------------------- */

describe("budget env contract (§10.4 names, no invented variants)", () => {
  it("names are exactly the PRD's", () => {
    expect(BUDGET_ENV_NAMES).toEqual({
      free: "AGENT_MONTHLY_TOKEN_BUDGET_FREE",
      household: "AGENT_MONTHLY_TOKEN_BUDGET_HOUSEHOLD",
    });
  });

  it("parseBudget: digits only; '0' is a real cap; garbage is UNSET, never 0", () => {
    expect(parseBudget("1200")).toBe(1200);
    expect(parseBudget("  99  ")).toBe(99);
    expect(parseBudget("0")).toBe(0);
    expect(parseBudget(undefined)).toBeNull();
    expect(parseBudget("")).toBeNull();
    expect(parseBudget("-5")).toBeNull();
    expect(parseBudget("many")).toBeNull();
    expect(parseBudget("1e9")).toBeNull();
  });

  it("tier picks the variable; wrong spellings are ignored (a typo must not silently disable the agent)", () => {
    const env = {
      AGENT_MONTHLY_TOKEN_BUDGET_FREE: "100",
      AGENT_MONTHLY_TOKEN_BUDGET_HOUSEHOLD: "500",
    } as unknown as NodeJS.ProcessEnv;
    expect(monthlyTokenBudgetFor("free", env)).toBe(100);
    expect(monthlyTokenBudgetFor("household", env)).toBe(500);
    expect(monthlyTokenBudgetFor("free", { AGENT_MONTHLY_TOKEN_BUDGET: "100" } as unknown as NodeJS.ProcessEnv)).toBeNull();
    expect(anyBudgetConfigured({} as unknown as NodeJS.ProcessEnv)).toBe(false);
    expect(anyBudgetConfigured({ AGENT_MONTHLY_TOKEN_BUDGET_HOUSEHOLD: "0" } as unknown as NodeJS.ProcessEnv)).toBe(true);
  });

  it("the window is the UTC calendar month", () => {
    const [s, e] = currentMonthUtcRange(new Date("2026-12-30T23:59:59Z"));
    expect(s.toISOString()).toBe("2026-12-01T00:00:00.000Z");
    expect(e.toISOString()).toBe("2027-01-01T00:00:00.000Z");
    const [ds, de] = currentMonthUtcRange(new Date("2027-02-03T00:00:00Z"));
    expect(ds.toISOString()).toBe("2027-02-01T00:00:00.000Z");
    expect(de.toISOString()).toBe("2027-03-01T00:00:00.000Z"); // leap-year February
  });
});

/* ---------------------------------- live ---------------------------------- */

const SUNDAY_PM = () => new Date("2026-12-13T16:00:00Z"); // 7h after the default Sunday 09:00 UTC

describe.skipIf(!hasDb)("budget enforcement (live DB)", () => {
  let db: Db;
  const created: string[] = [];
  const savedEnv: Record<string, string | undefined> = {};
  const savedKey = process.env.LLM_API_KEY;

  async function newHousehold(): Promise<string> {
    const [hh] = await db
      .insert(householdTable)
      .values({ name: `budget-${randomBytes(4).toString("hex")}`, timezone: "UTC" })
      .returning();
    created.push(hh!.id);
    return hh!.id;
  }

  async function addRun(householdId: string, tokens: number, createdAt?: Date) {
    await db.insert(agentRun).values({
      householdId,
      agent: "coordinator",
      mode: "chat",
      status: "completed",
      tokens,
      ...(createdAt ? { createdAt } : {}),
      endedAt: createdAt ?? new Date(),
    });
  }

  async function runCount(householdId: string): Promise<number> {
    const [row] = await db
      .select({ n: count() })
      .from(agentRun)
      .where(eq(agentRun.householdId, householdId));
    return row!.n;
  }

  function setCap(v: string) {
    process.env.AGENT_MONTHLY_TOKEN_BUDGET_FREE = v;
  }

  beforeAll(() => {
    db = openDb().db;
    for (const k of ["AGENT_MONTHLY_TOKEN_BUDGET_FREE", "AGENT_MONTHLY_TOKEN_BUDGET_HOUSEHOLD"]) {
      savedEnv[k] = process.env[k];
    }
  });

  afterAll(async () => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    for (const id of created) await eraseHousehold(db, id);
  });

  const SUNDAY_DEC = new Date("2026-12-10T09:00:00Z"); // always inside the December window these tests query

  it("tokensThisMonth counts this household's current-month runs only", async () => {
    const id = await newHousehold();
    await addRun(id, 40, SUNDAY_DEC);
    await addRun(id, 7, new Date("2026-11-15T10:00:00Z")); // last month
    const other = await newHousehold();
    await addRun(other, 1000, SUNDAY_DEC); // different household
    const used = await tokensThisMonth(db, id, SUNDAY_PM());
    expect(used).toBe(40);
  });

  it("cap unset -> never exceeded but used stays the REAL sum; cap 0 -> exceeded even at zero", async () => {
    const id = await newHousehold();
    await addRun(id, 123, SUNDAY_DEC);
    delete process.env.AGENT_MONTHLY_TOKEN_BUDGET_FREE;
    const off = await budgetStateForTier(db, id, "free", { now: SUNDAY_PM() });
    expect(off).toEqual({ tier: "free", cap: null, used: 123, exceeded: false });
    setCap("0");
    const zero = await budgetStateForTier(db, id, "free", { now: SUNDAY_PM() });
    expect(zero.exceeded).toBe(true);
    setCap("500");
    const ok = await budgetStateForTier(db, id, "free", { now: SUNDAY_PM() });
    expect(ok).toEqual({ tier: "free", cap: 500, used: 123, exceeded: false });
    delete process.env.AGENT_MONTHLY_TOKEN_BUDGET_FREE;
  });

  it("over cap: chat answers the deterministic refusal, creates NO run, and the thread SAYS SO (NF-10)", async () => {
    const id = await newHousehold();
    await addRun(id, 9_000);
    setCap("100");
    delete process.env.LLM_API_KEY; // deterministic floor, like the eval harness
    try {
      const before = await runCount(id);
      const res = await runChatTurn(db, { householdId: id, userId: `budget-${randomBytes(3).toString("hex")}` }, "what’s for dinner tonight?");
      expect(res.message).toBe(BUDGET_REFUSAL_COPY);
      expect(res.budgetExceeded).toBe(true);
      expect(res.runId).toBeNull();
      expect(res.cards).toEqual([]);
      expect(await runCount(id)).toBe(before); // zero runs — the refusal pre-dates any run row
    } finally {
      if (savedKey !== undefined) process.env.LLM_API_KEY = savedKey;
      delete process.env.AGENT_MONTHLY_TOKEN_BUDGET_FREE;
    }
  });

  it("under cap: the turn runs normally (no refusal flag) — enforcement cannot over-reach", async () => {
    const id = await newHousehold();
    await addRun(id, 10);
    setCap("1000000");
    delete process.env.LLM_API_KEY;
    try {
      const res = await runChatTurn(db, { householdId: id, userId: `budget-${randomBytes(3).toString("hex")}` }, "what’s for dinner tonight?");
      expect(res.budgetExceeded).not.toBe(true);
      expect(res.message).not.toBe(BUDGET_REFUSAL_COPY);
      expect(res.runId).toBeTruthy();
    } finally {
      if (savedKey !== undefined) process.env.LLM_API_KEY = savedKey;
      delete process.env.AGENT_MONTHLY_TOKEN_BUDGET_FREE;
    }
  });

  it("over cap: the due weekly cycle reports agent_budget_exceeded and writes NOTHING", async () => {
    const id = await newHousehold();
    await addRun(id, 500, SUNDAY_DEC);
    setCap("100");
    const before = await runCount(id);
    const res = await runWeeklyPlanningCycle(db, id, { now: SUNDAY_PM });
    expect(res.code).toBe("agent_budget_exceeded");
    expect(res.runId).toBeNull();
    expect(await runCount(id)).toBe(before); // no run row for a refused cycle
    delete process.env.AGENT_MONTHLY_TOKEN_BUDGET_FREE;
  });

  it("householdBudgetState: null for a ghost household; the status surface reads through it", async () => {
    expect(await householdBudgetState(db, randomUUID())).toBeNull();
  });
});
