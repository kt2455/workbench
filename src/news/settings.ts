/**
 * Settings for the news brief agent. This is configuration, like `vars` in
 * wrangler.jsonc for the Worker: the agent does not run in the Worker, so its
 * settings live here.
 *
 * Kyle chose the models on 2026-12-04: Sonnet 5.5 runs the loop, because
 * deciding what counts as this week's news is judgment; Haiku 5.5 fills in
 * the claim forms, which is bulk work, and it accepts a forced tool call.
 *
 * The prices must match the models named here. Change them in the same commit
 * as a model (CLAUDE.md). US dollars per million tokens, checked 2026-12-04.
 * Haiku 5.5's prices hold for prompts up to 100K tokens; one page (30,000
 * characters at most) stays well under that.
 *
 * `extractModel` and `extractPrices` are used by src/news/run.ts, which joins
 * the loop to claim extraction (src/news/claims.ts).
 */

export interface ModelPrices {
  input: number;
  output: number;
  /** Writing the prompt cache (5-minute entries cost 1.25 times input). */
  cacheWrite: number;
  /** Reading from the prompt cache. */
  cacheRead: number;
}

export interface AgentSettings {
  loopModel: string;
  loopPrices: ModelPrices;
  extractModel: string;
  extractPrices: ModelPrices;
  /** The most one run may spend, in US dollars, loop and extraction together. */
  runSpendCapUsd: number;
  /** Kept back from the loop for claim extraction, so the loop cannot use the whole cap. */
  extractReserveUsd: number;
  /** A safety net, not the stopping rule: the loop stops on stop_reason "end_turn". */
  maxModelCalls: number;
  /** Ceiling on each loop reply. */
  maxOutputTokens: number;
}

export const NEWS_AGENT_SETTINGS: AgentSettings = {
  loopModel: "claude-sonnet-5-5",
  loopPrices: { input: 2.0, output: 10.0, cacheWrite: 2.5, cacheRead: 0.1 },
  extractModel: "claude-haiku-5-5",
  extractPrices: { input: 0.1, output: 0.5, cacheWrite: 0.125, cacheRead: 0.01 },
  runSpendCapUsd: 1.5,
  extractReserveUsd: 0.3,
  maxModelCalls: 60,
  maxOutputTokens: 8000,
};
