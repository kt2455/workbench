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
 *
 * The verifier (src/news/verify.ts, CCA-19) checks each in-window claim
 * against its page. It is a second reader with no memory of the extraction,
 * and it runs on Haiku 5.5 too: checking a claim against a page is bulk work,
 * and Haiku 5.5 accepts the forced tool call the verdict form needs.
 *
 * Kyle raised the run cap from $1.50 to $2.00 on 2026-12-09, with $0.50 of it
 * kept for the verifier (since split with the drafter, below). The loop's share stayed at $1.20 then.
 *
 * The drafter (src/news/draft.ts) writes the brief's front page from the
 * checked claims. It runs on Sonnet 5.5, like the loop: choosing what matters
 * is judgment. It was added later on 2026-12-09, inside the same $2.00 cap: the
 * verifier's $0.50 reserve is split, $0.20 for the verifier (run 8 spent $0.06
 * on it) and $0.30 for the drafter (one call; worst case about $0.22).
 *
 * Kyle moved reserve to the loop on 2026-12-09, after run 11: with batches,
 * extraction and the verifier spent $0.07 and $0.04 of their $0.30 and $0.20,
 * while the loop stopped at its $1.20 share. Now extraction keeps $0.15, the
 * verifier $0.10, and the loop's share is $1.45. The cap is unchanged.
 *
 * The coordinator (CCA-21, src/news/coordinator.ts): with `splitByGroup`, the
 * loop's share is split among four readers, one per kind of source, by number
 * of sources with a minimum per reader (`minReaderShareUsd`), and the page
 * limit and `maxModelCalls` by number of sources alone. What they leave
 * unspent pays for one follow-up reader if a source went unopened. Each
 * reader keeps the loop's own check before every call, so the overshoot Kyle
 * accepted on 2026-12-08 (up to one call after a cache miss) can now happen
 * once per reader; the provider's monthly cap still holds.
 *
 * Batches (CCA-20): with `useBatches` on, extraction and verification go
 * through the provider's batch service at half price (`batchPriceFactor`,
 * checked 2026-12-09 for Haiku 5.5: $0.05 in and $0.25 out per million). The
 * loop and the drafter do not: the loop is a conversation, and the drafter is
 * one call that a batch would only delay. Most batches finish within an hour;
 * the service allows 24. A batch that runs past `batchMaxWaitMinutes` is
 * cancelled. `batchStopAfterMinutes` counts from the start of the run: after
 * it, a running batch is cancelled and no new one is sent, so the job ends
 * inside its 180-minute limit in the news-brief repository (a cancelled batch
 * gets 5 more minutes of checks, then the front page, at most 5 minutes).
 *
 * With batches, a step's calls all start together, and each books its worst
 * case against the cap before any answer comes back. So fewer parts may fit
 * than when calls went one at a time and real costs, far below the worst
 * case, came in as they went. At half price this matters only when the loop
 * has used nearly all of its share. Parts skipped this way get another
 * round once the first round's real costs are in, and are listed as gaps only
 * if they still do not fit.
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
  verifyModel: string;
  verifyPrices: ModelPrices;
  /** The most one run may spend, in US dollars: loop, extraction, verification and the front page together. */
  runSpendCapUsd: number;
  /** Kept back from the loop for claim extraction, so the loop cannot use the whole cap. */
  extractReserveUsd: number;
  /** Kept back from the loop and extraction for the verifier. */
  verifyReserveUsd: number;
  draftModel: string;
  draftPrices: ModelPrices;
  /** Kept back from everything before it for the drafter. */
  draftReserveUsd: number;
  /** A safety net, not the stopping rule: the loop stops on stop_reason "end_turn". */
  maxModelCalls: number;
  /** Ceiling on each loop reply. */
  maxOutputTokens: number;
  /** Split the research among readers, one per kind of source, run at the same time (src/news/coordinator.ts). */
  splitByGroup: boolean;
  /**
   * The least budget any reader gets when the loop is split by group (Kyle's choice, 2026-12-10): enough
   * for the second call that opens the articles an index page lists. Taken from the other readers' shares.
   */
  minReaderShareUsd: number;
  /** Send extraction and verification through the batch service. */
  useBatches: boolean;
  /** What a batched call costs as a share of the normal price. */
  batchPriceFactor: number;
  batchPollSeconds: number;
  batchMaxWaitMinutes: number;
  batchStopAfterMinutes: number;
}

export const NEWS_AGENT_SETTINGS: AgentSettings = {
  loopModel: "claude-sonnet-5-5",
  loopPrices: { input: 2.0, output: 10.0, cacheWrite: 2.5, cacheRead: 0.1 },
  extractModel: "claude-haiku-5-5",
  extractPrices: { input: 0.1, output: 0.5, cacheWrite: 0.125, cacheRead: 0.01 },
  verifyModel: "claude-haiku-5-5",
  verifyPrices: { input: 0.1, output: 0.5, cacheWrite: 0.125, cacheRead: 0.01 },
  runSpendCapUsd: 2.0,
  extractReserveUsd: 0.15,
  verifyReserveUsd: 0.1,
  draftModel: "claude-sonnet-5-5",
  draftPrices: { input: 2.0, output: 10.0, cacheWrite: 2.5, cacheRead: 0.1 },
  draftReserveUsd: 0.3,
  maxModelCalls: 60,
  maxOutputTokens: 8000,
  splitByGroup: true,
  minReaderShareUsd: 0.2,
  useBatches: true,
  batchPriceFactor: 0.5,
  batchPollSeconds: 30,
  batchMaxWaitMinutes: 60,
  batchStopAfterMinutes: 120,
};
