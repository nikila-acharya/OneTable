/**
 * WP-7.4 (M7) — the analytics event registry: the WHITELIST that makes
 * NF-P2 ("analytics are event-level only, with NO health fields in events")
 * a structural property instead of a code-review hope.
 *
 * How an event stays health-free:
 *  1. Only names listed in ANALYTICS_EVENTS below can ever be written — an
 *     unknown event name is refused by trackEvent, not guessed at.
 *  2. Only the per-event keys listed here survive sanitizeProps, and each key
 *     has a TYPE: enum strings from a fixed set, booleans, bounded integers,
 *     a clamped ratio, or a tool id matching /^[a-z][a-z0-9_]{0,39}$/.
 *     There is deliberately NO free-text type. A member name, a recipe
 *     title, an allergy word, a symptom note, or a chat message has nowhere
 *     to go — sanitizeProps drops any value that is not exactly its type.
 *  3. Dropping is per-property, never per-event: one bad key must not
 *     silently erase the whole metric row, and the caller never throws
 *     (analytics failing must never fail a product action).
 *
 * Event set mirrors PRD Section 15 exactly (plus the two client-side dwell
 * events §15 asks for as "session time on plan and list screens"). Derived
 * metrics (8-week retention from week activity, baseline rates) are computed
 * from these rows in summary.ts — a derived number is not an event.
 */

export type PropSpec =
  | { readonly kind: "enum"; readonly values: readonly string[] }
  | { readonly kind: "bool" }
  | { readonly kind: "int"; readonly min: number; readonly max: number }
  | { readonly kind: "ratio" }
  | { readonly kind: "tool" };

/** Fixed tool-id shape. Tool names come from the registry manifest, so this
 *  never carries user-authored text even though the field is a string. */
const TOOL_ID = /^[a-z][a-z0-9_]{0,39}$/;

const MEAL_TYPES = ["breakfast", "lunch", "snack", "dinner"] as const;
const SLOT_OUTCOME_VALUES = ["cooked", "skipped", "moved", "eaten_out"] as const;

export const ANALYTICS_EVENTS = {
  // Funnel (§15 "Funnel", "Setup"). NOTE: `signup` is deliberately NOT an
  // event — a brand-new household cannot have opted in before signing up, so
  // a signup-time event could only ever be a history-invention. The funnel's
  // signup count is DERIVED from household.created_at over opted-in
  // households (summary.ts) — same number, honest provenance.
  tier_changed: { to: { kind: "enum", values: ["free", "household"] } },

  // Plans (§15 "Weekly plans accepted", "Share of plan from own sources")
  plan_generated: { created_by: { kind: "enum", values: ["user", "agent"] } },
  plan_accepted: { own_source_share: { kind: "ratio" } },

  // Agent loop (§15 "…accepted with no more than 3 edits" — the edit-UI leg
  // does not exist yet, so `edits` is deliberately ABSENT rather than a
  // fake 0; the summary surfaces this as "not instrumented", see summary.ts)
  approval_decided: {
    tool: { kind: "tool" },
    decision: { kind: "enum", values: ["approve", "decline"] },
  },
  agent_action_undone: { tool: { kind: "tool" } },
  chat_turn: {},

  // Meals (§15 "Planned dinners cooked", "…followed (all types)")
  slot_outcome: {
    meal_type: { kind: "enum", values: MEAL_TYPES },
    outcome: { kind: "enum", values: SLOT_OUTCOME_VALUES },
  },

  // Setup + lists (§15 "Setup", "Lists sent to Instacart")
  member_added: { via: { kind: "enum", values: ["form", "agent"] } },
  consent_changed: { granted: { kind: "bool" } },
  instacart_link_created: {},

  // "User planning time per week" — client-side dwell beacons, capped at 4h
  // per send so a background tab left open cannot poison the average.
  plan_screen_time: { seconds: { kind: "int", min: 0, max: 14_400 } },
  list_screen_time: { seconds: { kind: "int", min: 0, max: 14_400 } },
} as const satisfies Record<string, Record<string, PropSpec>>;

export type AnalyticsEventName = keyof typeof ANALYTICS_EVENTS;

export const ANALYTICS_EVENT_NAMES = Object.keys(ANALYTICS_EVENTS) as readonly AnalyticsEventName[];

export function isAnalyticsEventName(name: unknown): name is AnalyticsEventName {
  return typeof name === "string" && Object.prototype.hasOwnProperty.call(ANALYTICS_EVENTS, name);
}

/** Beacon-only events: these exist because dwell time cannot be observed
 *  server-side. Everything else is recorded by server code at the real
 *  product seam, so a client cannot forge a plan or a signup. */
export const BEACON_ONLY_EVENTS = ["plan_screen_time", "list_screen_time"] as const satisfies readonly AnalyticsEventName[];

function coerce(spec: PropSpec, value: unknown): unknown | undefined {
  switch (spec.kind) {
    case "enum":
      return typeof value === "string" && (spec.values as readonly string[]).includes(value) ? value : undefined;
    case "bool":
      return typeof value === "boolean" ? value : undefined;
    case "int":
      // Numbers only, inside the declared bounds — NaN/Infinity/non-numbers
      // are dropped, out-of-range is CLAMPED (a 5h dwell still tells us
      // "very long", truncating to max keeps that signal without the poison).
      if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
      return Math.max(spec.min, Math.min(spec.max, Math.round(value)));
    case "ratio":
      if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
      return Math.round(Math.max(0, Math.min(1, value)) * 1000) / 1000;
    case "tool":
      return typeof value === "string" && TOOL_ID.test(value) ? value : undefined;
  }
}

/**
 * The only writer shape allowed for analytics props. Returns a fresh plain
 * object containing only whitelisted, type-valid keys. Unknown event names
 * sanitize to {} (and trackEvent refuses them outright).
 */
export function sanitizeProps(event: AnalyticsEventName, props: Record<string, unknown> | undefined): Record<string, unknown> {
  const spec = ANALYTICS_EVENTS[event] as Record<string, PropSpec>;
  const out: Record<string, unknown> = {};
  if (!props || typeof props !== "object") return out;
  for (const [key, propSpec] of Object.entries(spec)) {
    const value = coerce(propSpec, props[key]);
    if (value !== undefined) out[key] = value;
  }
  return out;
}
