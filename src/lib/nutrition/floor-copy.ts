/**
 * Client-safe copy module (no node: imports) — the SG03 placeholder banner the
 * PRD mandates while floor values await Gate B review (PRD 5.4: 'the app shows
 * a dev-only banner: "Safety thresholds pending dietitian review."'). Kept
 * separate from targets.ts so UI bundles never pull fs/yaml through it.
 */
export const FLOOR_BANNER_COPY = "Safety thresholds pending dietitian review.";
