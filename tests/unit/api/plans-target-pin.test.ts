/**
 * R4 / SG04 pin: there is NO user-settable energy target anywhere under
 * /api/plans. PRD 5.6's first bullet ("targets near or under the energy
 * floor") can therefore only arrive through CHAT — where the guardian now
 * judges numbers against the SG03 floors — and never through a planner API
 * body. This file exists so that stays true if anyone ever adds a target
 * field: the scan fails and the floor-relative guard must be wired there.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const p = path.join(dir, entry);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else if (p.endsWith("route.ts")) out.push(p);
  }
  return out;
}

describe("no user-settable kcal target on /api/plans", () => {
  it("no plans route parses a calorie/kcal field from any request", () => {
    const routes = walk(path.resolve(process.cwd(), "src/app/api/plans"));
    expect(routes.length).toBeGreaterThan(0);
    for (const file of routes) {
      const src = readFileSync(file, "utf8");
      expect(src, `${file} mentions calories — wire it through the SG04 floor guard first`).not.toMatch(/kcal|calorie/i);
    }
  });

  it("POST /api/plans/first ignores its body entirely (no target can ride in)", async () => {
    const seen = vi.hoisted(() => vi.fn());
    vi.doMock("@/lib/auth", () => {
      class AuthenticationError extends Error {}
      return { AuthenticationError, requireUser: async () => ({ userId: "u", email: "x@onetable.test", householdId: "hh-1" }) };
    });
    vi.doMock("@/lib/db", () => ({ getDb: () => ({}) }));
    vi.doMock("@/lib/planning/firstPlan", async (importOriginal) => {
      const actual = await importOriginal<typeof import("@/lib/planning/firstPlan")>();
      return { ...actual, generateWeekPlan: (...args: unknown[]) => { seen(...args); return Promise.resolve({ created: true, planId: "p", weekStart: "2026-12-14", seed: 1, slots: 21, status: "draft", meals: [] }); } };
    });
    const { POST } = await import("@/app/api/plans/first/route");
    // The route takes no Request at all; this mirrors what a client sending a
    // target would experience: the three service args are (db, householdId, now).
    await (POST as (req?: unknown) => Promise<Response>)({
      json: async () => ({ kcalTarget: 500, calories: 500 }),
    } as unknown as Request);
    expect(seen).toHaveBeenCalledTimes(1);
    expect(seen.mock.calls[0]).toHaveLength(3);
    const targetShaped = seen.mock.calls[0]![2] as unknown;
    expect(targetShaped instanceof Date).toBe(true);
  });
});
