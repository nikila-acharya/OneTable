/**
 * WP-7.4 (M7) — token→dollar ESTIMATE for the agent cost dashboard.
 *
 * Honest by construction: `agent_run` stores TOKENS, not dollars, and no run
 * row records which model answered it (every agent call goes through
 * DEFAULT_AGENT_MODEL in src/agent/runtime.ts — ADR-016 pin). So the USD
 * figure below is an ESTIMATE from public list price, and the API names that
 * basis in every response. If the owner re-pins the model (§13.3 model-pin
 * pending), this file is the single place the estimate follows it.
 */
import { DEFAULT_AGENT_MODEL } from "../../agent/runtime";

/** USD per 1M tokens at the pinned model's public list price, blended for a
 *  70% input / 30% output mix [Guessing — the actual mix is not recorded].
 *  anthropic/claude-3.5-sonnet list: $3/M in, $15/M out → 0.7·3 + 0.3·15 = 6.6. */
const PRICE_PER_MTOK: Partial<Record<string, number>> = {
  "anthropic/claude-3.5-sonnet-20241022": 6.6,
  "anthropic/claude-sonnet-4.5": 6.6, // same public list tier as of writing
};

export interface CostEstimate {
  tokens: number;
  /** null when the running model has no price entry — we report tokens,
   *  never a made-up number. */
  usdEstimate: number | null;
  basis: string;
}

export function estimateCostUsd(tokens: number, model: string = DEFAULT_AGENT_MODEL): CostEstimate {
  const perMtok = PRICE_PER_MTOK[model];
  if (perMtok === undefined) {
    return { tokens, usdEstimate: null, basis: `no price entry for '${model}' — tokens only` };
  }
  return {
    tokens,
    usdEstimate: Math.round((tokens / 1_000_000) * perMtok * 100) / 100,
    basis: `estimate: ${model} list price, 70/30 in/out blend [Guessing]`,
  };
}
