/**
 * WP-7.4 (M7, live DB): the opt-in latch is real, the sanitizer is enforced
 * at the ONLY writer, turning OFF deletes for real, PV03 erasure reaches the
 * table, and a broken analytics call can never break a product action.
 * Disposable households; erased via the PV03 seam in afterAll.
 */
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { analyticsEvent, household } from "../../db/schema";
import { openDb, type Db } from "../../db/index";
import { eraseHousehold } from "../../src/lib/consent/erase";
import { deleteAnalyticsEvents, trackEvent, trackEventSafe } from "../../src/lib/analytics/track";

const hasDb = Boolean(process.env.DATABASE_URL);

describe.skipIf(!hasDb)("WP-7.4 track.ts opt-in + deletion + PV03 (live DB)", () => {
  let db: Db;
  let sqlc: ReturnType<typeof openDb>["sql"];
  const created: string[] = [];

  const rowsFor = (hid: string) =>
    db.select().from(analyticsEvent).where(eq(analyticsEvent.householdId, hid));

  beforeAll(async () => {
    if (!process.env.ENCRYPTION_KEY) process.env.ENCRYPTION_KEY = randomBytes(32).toString("base64");
    const opened = openDb();
    db = opened.db;
    sqlc = opened.sql;
  });

  afterAll(async () => {
    for (const id of created) await eraseHousehold(db, id);
    await sqlc?.end();
  });

  const newHousehold = async (name: string, optIn = false) => {
    const [hh] = await db
      .insert(household)
      .values({ name, tier: "free", timezone: "UTC", analyticsOptIn: optIn })
      .returning();
    created.push(hh!.id);
    return hh!.id;
  };

  it("writes NOTHING while the household is opted out (the deployed default)", async () => {
    const hid = await newHousehold("f3-opted-out");
    const res = await trackEvent(db, hid, "plan_screen_time", { seconds: 120 });
    expect(res).toEqual({ tracked: false, reason: "opted_out" });
    expect(await rowsFor(hid)).toHaveLength(0);
  });

  it("records sanitized props once opted in", async () => {
    const hid = await newHousehold("f3-opted-in", true);
    const res = await trackEvent(db, hid, "slot_outcome", {
      meal_type: "dinner",
      outcome: "cooked",
      recipe: "Peanut noodles", // dropped by the registry
      member: "Joy", // dropped
      kcal: 640, // dropped
    });
    expect(res).toEqual({ tracked: true, reason: "recorded" });
    const rows = await rowsFor(hid);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.props).toEqual({ meal_type: "dinner", outcome: "cooked" });
    expect(JSON.stringify(rows[0]!.props)).not.toMatch(/peanut|Joy|640/i);
  });

  it("unknown event names are refused, not guessed", async () => {
    const hid = await newHousehold("f3-unknown", true);
    const res = await trackEvent(db, hid, "member_allergy_flagged" as never, { meal_type: "dinner" });
    expect(res).toEqual({ tracked: false, reason: "unknown_event" });
    expect(await rowsFor(hid)).toHaveLength(0);
  });

  it("turning OFF deletes every stored row and reports the count", async () => {
    const hid = await newHousehold("f3-toggle-off", true);
    await trackEvent(db, hid, "chat_turn");
    await trackEvent(db, hid, "chat_turn");
    expect(await rowsFor(hid)).toHaveLength(2);
    const deleted = await deleteAnalyticsEvents(db, hid);
    expect(deleted).toBe(2);
    expect(await rowsFor(hid)).toHaveLength(0);
  });

  it("PV03 erasure takes the events with the household (FK cascade)", async () => {
    const hid = await newHousehold("f3-erased", true);
    await trackEvent(db, hid, "plan_generated", { created_by: "agent" });
    expect(await rowsFor(hid)).toHaveLength(1);
    await eraseHousehold(db, hid);
    expect(await rowsFor(hid)).toHaveLength(0);
    // eraseHousehold already dropped the household row; the FK has no orphans
    const [ghost] = await db
      .select({ id: household.id })
      .from(household)
      .where(eq(household.id, hid))
      .limit(1);
    expect(ghost).toBeUndefined();
  });

  it("trackEventSafe swallows failures — analytics must never break the product", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    // a broken executor: the opt-in read itself explodes (DB blip mid-turn).
    // Note trackEvent on a NONEXISTENT household does not throw — it reads
    // opt-in false and quietly declines; only real errors reach the wrapper.
    const broken = { select: () => { throw new Error("db gone"); } } as unknown as Db;
    await expect(trackEventSafe(broken, "11111111-1111-4111-8111-111111111111", "chat_turn")).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalled();
    // the warn names the event and the error class only — never values
    const msg = String(warn.mock.calls[0]?.[0] ?? "");
    expect(msg).toContain("chat_turn");
    expect(msg).not.toContain("db gone");
    warn.mockRestore();
  });
});
