/**
 * WP-7.4 (M7, pure) — the event registry + sanitizer: the STRUCTURAL half of
 * NF-P2 ("event-level only, no health fields"). Everything the health-free
 * guarantee rests on must hold without a database:
 *  - unknown event names never sanitize to anything,
 *  - only whitelisted keys with type-correct values survive,
 *  - free text has NO representation that survives (this is where the health
 *    claim is actually made — a value named `note`/`allergy`/anything with a
 *    member word in it is dropped because there is no string type except a
 *    fixed enum or a tool-id-shaped registry name),
 *  - numbers clamp and round instead of poisoning averages.
 */
import { describe, expect, it } from "vitest";
import {
  ANALYTICS_EVENTS,
  ANALYTICS_EVENT_NAMES,
  BEACON_ONLY_EVENTS,
  isAnalyticsEventName,
  sanitizeProps,
} from "../../src/lib/analytics/events";

describe("WP-7.4 analytics event registry (pure)", () => {
  it("names are exactly the §15 set + the two beacons — and signup is deliberately absent", () => {
    expect([...ANALYTICS_EVENT_NAMES].sort()).toEqual(
      [
        "agent_action_undone",
        "approval_decided",
        "chat_turn",
        "consent_changed",
        "instacart_link_created",
        "list_screen_time",
        "member_added",
        "plan_accepted",
        "plan_generated",
        "plan_screen_time",
        "slot_outcome",
        "tier_changed",
      ].sort(),
    );
    // A brand-new household cannot pre-opt-in, so a signup EVENT would be
    // invented history; the funnel derives the count instead. If someone
    // re-adds the event, this test forces the conversation.
    expect(ANALYTICS_EVENTS).not.toHaveProperty("signup");
    expect(isAnalyticsEventName("signup")).toBe(false);
  });

  it("rejects unknown and non-string names", () => {
    expect(isAnalyticsEventName("plan_deleted")).toBe(false);
    expect(isAnalyticsEventName(7)).toBe(false);
    expect(isAnalyticsEventName(undefined)).toBe(false);
  });

  it("beacon-only stays exactly the two dwell events", () => {
    expect(BEACON_ONLY_EVENTS).toEqual(["plan_screen_time", "list_screen_time"]);
  });

  it("keeps type-correct props", () => {
    expect(sanitizeProps("slot_outcome", { meal_type: "dinner", outcome: "cooked" })).toEqual({
      meal_type: "dinner",
      outcome: "cooked",
    });
    expect(sanitizeProps("approval_decided", { tool: "draft_plan", decision: "approve" })).toEqual({
      tool: "draft_plan",
      decision: "approve",
    });
    expect(sanitizeProps("consent_changed", { granted: false })).toEqual({ granted: false });
    expect(sanitizeProps("tier_changed", { to: "household" })).toEqual({ to: "household" });
    expect(sanitizeProps("plan_accepted", { own_source_share: 2 / 3 })).toEqual({ own_source_share: 0.667 });
  });

  it("drops non-enum values, unknown keys, and every free-text field", () => {
    const polluted = sanitizeProps("slot_outcome", {
      meal_type: "dinner",
      outcome: "ate_the_whole_pan_by_2am", // not an enum value
      recipe: "Pasta with peanut sauce", // no key at all
      note: "peanut allergy flaring up", // no key at all
      member: "Joy", // no key at all
      kcal: 500, // no key at all
    });
    expect(polluted).toEqual({ meal_type: "dinner" });
    expect(JSON.stringify(polluted)).not.toMatch(/peanut|Joy|allergy|500/i);
  });

  it("tool ids must look like registry manifest names, never sentences", () => {
    expect(sanitizeProps("agent_action_undone", { tool: "record_meal_outcome" })).toEqual({ tool: "record_meal_outcome" });
    for (const bad of ["Mom's casserole", "DROP TABLE", "allergy: peanut", "A_tool", "x".repeat(60), "", "1leading"]) {
      expect(sanitizeProps("approval_decided", { tool: bad, decision: "approve" })).not.toHaveProperty("tool");
    }
  });

  it("booleans are booleans only; ints clamp and reject NaN/Infinity/strings", () => {
    expect(sanitizeProps("consent_changed", { granted: "true" })).toEqual({});
    expect(sanitizeProps("plan_screen_time", { seconds: 99999 })).toEqual({ seconds: 14_400 });
    expect(sanitizeProps("plan_screen_time", { seconds: -4 })).toEqual({ seconds: 0 });
    expect(sanitizeProps("plan_screen_time", { seconds: NaN })).toEqual({});
    expect(sanitizeProps("plan_screen_time", { seconds: Infinity })).toEqual({});
    expect(sanitizeProps("plan_screen_time", { seconds: "90" })).toEqual({});
    expect(sanitizeProps("plan_screen_time", { seconds: 90.7 })).toEqual({ seconds: 91 });
  });

  it("ratios clamp to [0,1] and round to three decimals", () => {
    expect(sanitizeProps("plan_accepted", { own_source_share: 1.7 })).toEqual({ own_source_share: 1 });
    expect(sanitizeProps("plan_accepted", { own_source_share: -0.2 })).toEqual({ own_source_share: 0 });
    expect(sanitizeProps("plan_accepted", { own_source_share: "0.5" })).toEqual({});
  });

  it("missing/absurd props object still yields a plain {}", () => {
    expect(sanitizeProps("chat_turn", undefined)).toEqual({});
    expect(sanitizeProps("chat_turn", undefined)).toEqual({});
    expect(sanitizeProps("chat_turn", null as unknown as Record<string, unknown>)).toEqual({});
  });
});
