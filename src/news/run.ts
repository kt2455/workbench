/**
 * One full run of the news brief prototype (CCA-12, CCA-19): the research
 * loop, claim extraction on every page it read, then the verifier, all under
 * one spend cap.
 *
 *   1. runAgent (src/news/agent.ts) decides which allowlisted pages to read.
 *      With `splitByGroup`, the coordinator (src/news/coordinator.ts) runs one
 *      such loop per kind of source, at the same time (CCA-21).
 *   2. extractClaims (src/news/claims.ts) turns each page into checked claims.
 *      A failure a second try can fix (a form filled in wrong, an excerpt not
 *      copied word for word) gets one retry, with the page, the failed output
 *      and the exact error. Nothing else is retried.
 *   3. Each claim is marked as inside the date window, outside it, or undated.
 *   4. verifyClaims (src/news/verify.ts) checks every in-window claim against
 *      its page. A claim the verifier rejects is not retried: the page does
 *      not support it, and asking again would not change that. It goes on the
 *      list for Kyle, with the verifier's reason and the kind of mistake.
 *   5. draftFrontPage (src/news/draft.ts) picks the stories that matter most
 *      to Kyle from the supported claims only, and code checks that every
 *      story cites claims that exist and passed.
 *
 * Nothing here publishes anything. The result is a plain object; the script in
 * scripts/news-brief.ts writes it to a file for Kyle to read.
 *
 * Spend: the loop gets the run's cap minus the extraction, verifier and
 * drafter reserves; extraction must stay under the cap minus the verifier's
 * and drafter's reserves; the verifier under the cap minus the drafter's; the
 * drafter may use what is left up to the full cap. Each call is checked
 * against its worst case first. Anything skipped for that reason is listed,
 * never silently dropped.
 */

import type { AgentTurnCaller, ModelCaller, ToolCaller } from "../provider";
import { runAgent, type RunReport } from "./agent";
import { runReaders, type ReaderResult } from "./coordinator";
import {
  CLAIMS_PROMPT,
  extractClaims,
  extractionMessage,
  FIXABLE_REASONS,
  isIsoDate,
  MAX_OUTPUT_TOKENS as EXTRACT_MAX_OUTPUT_TOKENS,
  type Claim,
  type ExtractionResult,
  type PreviousAttempt,
  type Rejected,
  type RejectReason,
} from "./claims";
import {
  DRAFT_PROMPT,
  draftFrontPage,
  draftMessage,
  MAX_OUTPUT_TOKENS as DRAFT_MAX_OUTPUT_TOKENS,
  type CaughtClaim,
  type Draft,
  type DraftClaim,
  type DraftResult,
} from "./draft";
import { ITEM_END, MAX_PAGE_CHARS, type Fetcher } from "./fetch-page";
import type { AgentSettings, ModelPrices } from "./settings";
import { SOURCES, type Source, type SourceGroup } from "./sources";
import {
  MAX_OUTPUT_TOKENS as VERIFY_MAX_OUTPUT_TOKENS,
  VERIFY_PROMPT,
  verifyClaims,
  verifyMessage,
  type Pattern,
  type Verification,
  type VerifyResult,
} from "./verify";

/**
 * Splits a page into parts of at most `limit` characters, so each extraction
 * call sees no more than a normal page. A long feed becomes several parts, each
 * with its own claim limit and checks.
 *
 * It cuts just after an item where it can (fetchPage ends every feed item with
 * the ITEM_END line). Failing that, at a blank line, then a line break, and
 * only as a last resort mid-line. When a cut falls inside an item, the next
 * part starts with that item's first line and its date line, followed by the
 * CONTINUED marker, so its claims can still be dated. Run 6 showed why the
 * marker is needed: posts and release notes have blank lines inside them, so
 * a blank line alone does not mark the end of an item.
 */
export function splitForExtraction(text: string, limit: number = MAX_PAGE_CHARS): string[] {
  const parts: string[] = [];
  const end = `\n${ITEM_END}\n`;
  let rest = text;
  // A header is carried only when it is much shorter than the text just cut
  // off, so every pass moves forward. Parts never pass the limit, so the
  // worst case below still holds.
  while (rest.length > limit) {
    // The cut goes just before the marker's closing line break, so a marker may
    // end one character past the limit.
    const itemCut = rest.lastIndexOf(end, limit - end.length + 1);
    const blank = rest.lastIndexOf("\n\n", limit - 2);
    const line = rest.lastIndexOf("\n", limit);
    const at =
      itemCut > limit / 2 ? itemCut + end.length - 1 : blank > limit / 2 ? blank : line > limit / 2 ? line : limit;
    parts.push(rest.slice(0, at));
    const betweenItems = itemCut > limit / 2;
    let carried = "";
    // A cut just before a marker is also between items: nothing to carry.
    const markerNext = rest.slice(at).replace(/^\n+/, "").startsWith(ITEM_END);
    if (!betweenItems && !markerNext) {
      // With no marker before the cut (the first item), the search starts at
      // the top of the feed, so the header may hold the feed's own title and
      // date. That is usually close to the newest item's date.
      const lastEnd = rest.lastIndexOf(end, at - 1);
      const itemStart = lastEnd < 0 ? 0 : lastEnd + end.length;
      const header = itemHeader(rest.slice(itemStart, at), Math.min(300, Math.floor(limit / 4)));
      if (header) carried = `${header}\n${CONTINUED}\n`;
    }
    rest = rest.slice(at).replace(/^\n+/, "");
    // A marker left at the start belongs to the item that just ended.
    if (markerNext) rest = rest.slice(ITEM_END.length).replace(/^\n+/, "");
    if (carried && carried.length < at / 2) rest = carried + rest;
  }
  if (rest.length > 0 || parts.length === 0) parts.push(rest);
  return parts;
}

/** Marks text carried over from the item a part continues. */
export const CONTINUED = "(continued from the item above)";

/**
 * What a continuing part needs from the start of its item: the first line (in
 * a feed, usually the title or the entry's id) and the first line within the
 * item's opening 3,000 characters that holds a date. Page text reaches this
 * after the date hook, so dates read YYYY-MM-DD. At most `max` characters.
 */
function itemHeader(item: string, max: number): string {
  const lines = item.split("\n").filter((l) => l.trim() !== "" && l !== CONTINUED && l !== ITEM_END);
  if (lines.length === 0) return "";
  let seen = 0;
  let dated: string | undefined;
  for (const l of lines.slice(1)) {
    seen += l.length + 1;
    if (seen > 3000) break;
    if (/\b\d{4}-\d{2}-\d{2}\b/.test(l)) {
      dated = l;
      break;
    }
  }
  const header = dated ? `${lines[0].slice(0, 200)}\n${dated.slice(0, 200)}` : lines[0];
  return header.slice(0, max);
}

/**
 * Worst case for extracting one part of a page: the prompt, the tool's form and a full
 * page in, counted at one token per 2 characters (real text averages nearer
 * 4), and a full reply out.
 */
const EXTRACT_WORST_INPUT_TOKENS = Math.ceil((CLAIMS_PROMPT.text.length + MAX_PAGE_CHARS + 4000) / 2);
const EXTRACT_WORST_OUTPUT_TOKENS = EXTRACT_MAX_OUTPUT_TOKENS;

/** The same worst case for a call whose message is already built: its real length, plus the prompt and room for the tool's form. */
function worstCallUsd(promptChars: number, message: string, maxOutputTokens: number, prices: ModelPrices): number {
  const input = Math.ceil((promptChars + message.length + 4000) / 2);
  return (input * prices.input + maxOutputTokens * prices.output) / 1_000_000;
}

const costUsd = (r: { inputTokens: number; outputTokens: number }, prices: ModelPrices) =>
  (r.inputTokens * prices.input + r.outputTokens * prices.output) / 1_000_000;

export type WindowPlace = "in_window" | "outside_window" | "undated";

export interface BriefClaim extends Claim {
  source_id: string;
  /** "announced" for changelogs and company blogs, "reported" for trade press, "commentary" for the rest (CCA-22). */
  label: "announced" | "reported" | "commentary";
  window: WindowPlace;
  /** Where the claim came from in `pages`: the page's position and the part's, both from 0. */
  page: number;
  part: number;
  /** The verifier's verdict. Null for claims outside the window or undated, which are not checked. */
  verification: Verification | null;
}

/**
 * One page as the extractor saw it, kept so a run can be checked by hand:
 * why a claim has no date, or why it was set aside. Page text is public news
 * from allowlisted sources. It goes only into the results file, which the job
 * keeps in the private news-brief repository, never into the printed summary.
 */
export interface BriefPage {
  url: string;
  sourceId: string;
  /** The fetch cut the page at its length limit. */
  truncated: boolean;
  parts: Array<{
    text: string;
    /** Why extraction of this part failed or was skipped, if it was. */
    gap: "skipped_at_spend_cap" | Extract<Awaited<ReturnType<typeof extractClaims>>, { ok: false }>["reason"] | null;
    claims: number;
    /**
     * What the checks set aside from this part on either try, with what the
     * model wrote. Entries from the second try are marked `retried`; a
     * first-try entry may have been fixed by it.
     */
    rejected: Rejected[];
    /** Whether a second extraction call was made for this part, and why. */
    retry: "claims" | "call" | null;
    /** Why the second call failed, if it did. */
    retryGap: Extract<ExtractionResult, { ok: false }>["reason"] | null;
    /** Why verification of this part's claims failed or was skipped, if it was. */
    verifyGap: "skipped_at_spend_cap" | Extract<VerifyResult, { ok: false }>["reason"] | null;
  }>;
}

/** How the extractor's retries went: which failures a second try fixed, and which it could not. */
export interface RetryStats {
  /** Second calls made. */
  calls: number;
  /** Parts whose whole first reply was unusable, and how many of those the retry fixed. */
  wholeReplies: number;
  wholeRepliesFixed: number;
  /** Claims sent back to be fixed, and what came of them. */
  claimsSentBack: number;
  claimsFixed: number;
  claimsStillRejected: number;
  /** Claims the model left out on the retry, usually because the page does not support them. */
  claimsDropped: number;
  /** New claims a retry added beyond the ones it was asked to fix. Not kept: a retry only fixes. */
  extraClaimsIgnored: number;
  /** Calls sent a second time, unchanged, because the first got no answer (an outage, or a batch that ran out of time). */
  resent: number;
}

export interface BriefRun {
  window: { from: string; to: string };
  agent: Omit<RunReport, "pages" | "spentUsd"> & { spentUsd: number; pagesRead: number };
  claims: BriefClaim[];
  /**
   * Claims finally set aside by the checks in src/news/claims.ts, counted by
   * reason. A claim fixed on the retry is not counted. `dropped_on_retry`: the
   * model left a claim out when asked to fix it, usually because the page does
   * not support it.
   */
  rejectedByReason: Partial<Record<RejectReason | "dropped_on_retry", number>>;
  /** Pages (or parts of a long page) whose extraction failed or was skipped. */
  extractionGaps: Array<{ url: string; sourceId: string; reason: string }>;
  /** With `splitByGroup`: each reader's budget and result, in a fixed order. Null when one loop read everything. */
  readers: ReaderResult[] | null;
  /** Sources with no page read at all this run: the brief's coverage-gaps line. */
  sourcesNotRead: string[];
  /** Every page read, split into the parts extraction saw. */
  pages: BriefPage[];
  extractionRetries: RetryStats;
  /** Verdicts on in-window claims, counted, and rejections counted by the kind of mistake. */
  verdicts: Record<Verification["verdict"], number>;
  rejectedByPattern: Partial<Record<Pattern, number>>;
  /** Verdicts the verifier wrote that code could not use (unknown claim number, a second verdict, a bad value). */
  verifierProblems: number;
  /**
   * What goes to Kyle instead of into the brief, as positions in `claims`:
   * claims the verifier rejected, and claims it could not check. Coverage gaps
   * (sources not read, failed fetches, extraction gaps) are listed above.
   * Conflicting sources, the third trigger, come with the coordinator (CCA-21).
   */
  forKyle: { rejected: number[]; unverified: number[] };
  /** The front page. Null when it was not written; `draftGap` says why. */
  draft: Draft | null;
  draftGap: "skipped_at_spend_cap" | "no_checked_claims" | "no_caller" | Extract<DraftResult, { ok: false }>["reason"] | null;
  /** Citations the code threw away, items dropped for citing nothing valid, and supported claims not shown to the drafter. */
  draftChecks: { badCitations: number; itemsDropped: number; claimsLeftOut: number };
  extractSpentUsd: number;
  verifySpentUsd: number;
  draftSpentUsd: number;
  totalSpentUsd: number;
}

export interface BriefOptions {
  turnCaller: AgentTurnCaller;
  toolCaller: ToolCaller;
  /** For the drafter, which replies in JSON rather than through a forced tool call. Without it, no front page. */
  modelCaller?: ModelCaller;
  /** Told about each reader as it finishes, when the research is split (the crash-recovery manifest). */
  onReader?: (reader: ReaderResult, report: RunReport) => void;
  /** What Kyle wants the front page to favour. Kept in the private news-brief repository. */
  interests?: string;
  settings: AgentSettings;
  window: { from: string; to: string };
  fetcher?: Fetcher;
  sources?: readonly Source[];
  retryDelayMs?: number;
}

/** Used when no interests file is given, so the front page still has a reader in mind. */
export const DEFAULT_INTERESTS =
  "No interests were given. Favour what someone who advises companies on AI would most need to know: major releases, price, policy and security changes.";

/** The most claims the drafter is shown, newest first; the rest are counted. */
export const MAX_DRAFT_CLAIMS = 600;

const labelFor = (group: SourceGroup): BriefClaim["label"] =>
  group === "commentary" ? "commentary" : group === "trade_press" ? "reported" : "announced";

export function placeInWindow(date: string | null, window: { from: string; to: string }): WindowPlace {
  if (date === null) return "undated";
  return date >= window.from && date <= window.to ? "in_window" : "outside_window";
}

export async function runBrief(options: BriefOptions): Promise<BriefRun> {
  const { settings, window } = options;
  const sources = options.sources ?? SOURCES;
  const byId = new Map(sources.map((s) => [s.id, s]));

  const loopCap = Math.max(0, settings.runSpendCapUsd - settings.extractReserveUsd - settings.verifyReserveUsd - settings.draftReserveUsd);
  const extractCap = Math.max(0, settings.runSpendCapUsd - settings.verifyReserveUsd - settings.draftReserveUsd);
  const verifyCap = Math.max(0, settings.runSpendCapUsd - settings.draftReserveUsd);
  const loopOptions = {
    caller: options.turnCaller,
    settings: { ...settings, runSpendCapUsd: loopCap },
    window,
    fetcher: options.fetcher,
    sources,
    retryDelayMs: options.retryDelayMs,
  };
  let readers: ReaderResult[] | null = null;
  let report: RunReport;
  if (settings.splitByGroup) {
    const split = await runReaders({ ...loopOptions, onReader: options.onReader });
    report = split.report;
    readers = split.readers;
  } else {
    report = await runAgent(loopOptions);
  }

  // With batches on, extraction and verification cost a share of the normal price (src/news/settings.ts).
  const factor = settings.useBatches ? settings.batchPriceFactor : 1;
  const prices = settings.extractPrices;
  const worstPage = ((EXTRACT_WORST_INPUT_TOKENS * prices.input + EXTRACT_WORST_OUTPUT_TOKENS * prices.output) / 1_000_000) * factor;
  let extractSpent = 0;
  let verifySpent = 0;
  /**
   * The worst cases of calls started but not yet answered. With batches, many
   * calls are out at once, so each one books its worst case before it starts
   * and gives it back when its real cost is known. Without batches, calls go
   * one at a time, as before, and this is never more than one call's worth.
   */
  let booked = 0;
  const book = (worst: number, cap: number): boolean => {
    if (report.spentUsd + extractSpent + verifySpent + booked + worst > cap) return false;
    booked += worst;
    return true;
  };
  /** Runs `fn` on every item: all at once with batches, so they share a batch; one at a time without. */
  const forEach = async <T, R>(items: readonly T[], fn: (item: T, index: number) => Promise<R>): Promise<R[]> => {
    if (settings.useBatches) return Promise.all(items.map(fn));
    const out: R[] = [];
    for (const [i, item] of items.entries()) out.push(await fn(item, i));
    return out;
  };
  /**
   * Runs `forEach`, then again on the items it skipped at the spend cap, as
   * long as each round gets something done. With batches, a round books every
   * call's worst case at once, so items can be skipped that fit once real
   * costs (far lower) are known. Without batches a second round skips at once.
   */
  const inRounds = async <T>(items: readonly T[], fn: (item: T) => Promise<void>, skipped: (item: T) => boolean): Promise<void> => {
    let todo = [...items];
    while (todo.length > 0) {
      await forEach(todo, fn);
      const left = todo.filter(skipped);
      if (left.length === todo.length) return;
      todo = left;
    }
  };

  const claims: BriefClaim[] = [];
  const rejectedByReason: BriefRun["rejectedByReason"] = {};
  const extractionGaps: BriefRun["extractionGaps"] = [];
  const retries: RetryStats = {
    calls: 0,
    wholeReplies: 0,
    wholeRepliesFixed: 0,
    claimsSentBack: 0,
    claimsFixed: 0,
    claimsStillRejected: 0,
    claimsDropped: 0,
    extraClaimsIgnored: 0,
    resent: 0,
  };

  /**
   * Calls the batch caller could not collect an answer for, though the
   * provider may have answered and charged for them (ToolResult's
   * `maybeCharged`). Each counts at its worst case and is not sent again.
   */
  const maybeCharged = new Set<string>();
  const toolCaller: ToolCaller = async (request) => {
    const result = await options.toolCaller(request);
    if (!result.ok && result.reason === "unavailable" && result.maybeCharged && request.id) maybeCharged.add(request.id);
    return result;
  };

  const briefPages: BriefPage[] = [];
  /** One call, booked against extraction's share of the cap. Null when it does not fit. */
  const extract = async (target: { url: string; text: string }, id: string, previous?: PreviousAttempt): Promise<ExtractionResult | null> => {
    const worst = previous
      ? worstCallUsd(CLAIMS_PROMPT.text.length, extractionMessage(target, previous), EXTRACT_WORST_OUTPUT_TOKENS, prices) * factor
      : worstPage;
    if (!book(worst, extractCap)) return null;
    const result = await extractClaims(target, { model: settings.extractModel, caller: toolCaller, previous, id });
    booked -= worst;
    extractSpent += maybeCharged.has(id) ? worst : costUsd(result, prices) * factor;
    return result;
  };

  type Part = { pageIndex: number; partIndex: number; sourceId: string; url: string; label: BriefClaim["label"]; record: BriefPage["parts"][number] };
  const parts: Part[] = [];
  for (const [pageIndex, page] of report.pages.entries()) {
    const source = byId.get(page.sourceId);
    const label = labelFor(source?.group ?? "commentary");
    const kept: BriefPage = { url: page.url, sourceId: page.sourceId, truncated: page.truncated, parts: [] };
    briefPages.push(kept);
    for (const [partIndex, text] of splitForExtraction(page.text).entries()) {
      const record: BriefPage["parts"][number] = { text, gap: null, claims: 0, rejected: [], retry: null, retryGap: null, verifyGap: null };
      kept.parts.push(record);
      parts.push({ pageIndex, partIndex, sourceId: page.sourceId, url: page.url, label, record });
    }
  }

  /** Extracts one part, with its retries. Returns the claims it keeps; the caller adds them in page order. */
  const extractPart = async (part: Part): Promise<Claim[]> => {
    const { record } = part;
    const target = { url: part.url, text: record.text };
    const name = `p${part.pageIndex}-${part.partIndex}`;
    let result = await extract(target, `extract-${name}`);
    if (result === null) {
      record.gap = "skipped_at_spend_cap";
      return [];
    }

    // An outage, or a batch that did not answer in time: send the same request once more.
    if (!result.ok && result.reason === "unavailable" && !maybeCharged.has(`extract-${name}`)) {
      const again = await extract(target, `resend-${name}`);
      if (again !== null) {
        retries.resent += 1;
        result = again;
      }
    }

    // Retry 1: the whole reply was unusable, which a second try can fix.
    if (!result.ok && (result.reason === "malformed" || result.reason === "no_tool_call")) {
      const previous: PreviousAttempt = { kind: "call", reason: result.reason };
      retries.wholeReplies += 1;
      const second = await extract(target, `retry-${name}`, previous);
      if (second !== null) {
        record.retry = "call";
        retries.calls += 1;
        result = second;
        if (result.ok) retries.wholeRepliesFixed += 1;
        else record.retryGap = result.reason;
      }
    }
    if (!result.ok) {
      record.gap = result.reason;
      return [];
    }

    let accepted = result.claims;
    const rejected = result.rejected;
    let log: Rejected[] = rejected;
    let setAside: Rejected[] = rejected;

    // Retry 2: some claims failed checks a second try can fix. Only those go back.
    // Only once per part, and not after a whole-reply retry, so a part costs at most two calls (three after an outage).
    const fixable = rejected.filter((r) => FIXABLE_REASONS.includes(r.reason));
    if (fixable.length > 0 && record.retry === null) {
      const previous: PreviousAttempt = { kind: "claims", rejected: fixable };
      const second = await extract(target, `retry-${name}`, previous);
      if (second !== null) {
        record.retry = "claims";
        retries.calls += 1;
        retries.claimsSentBack += fixable.length;
        if (second.ok) {
          // A "fixed" claim that repeats one already kept is not added twice.
          const seen = new Set(accepted.map((c) => c.claim));
          const unseen = second.claims.filter((c) => !seen.has(c.claim));
          const fresh = unseen.slice(0, fixable.length);
          retries.extraClaimsIgnored += unseen.length - fresh.length;
          const stillRejected = second.rejected.map((r): Rejected => ({ ...r, retried: true }));
          const dropped = Math.max(0, fixable.length - fresh.length - stillRejected.length);
          retries.claimsFixed += fresh.length;
          retries.claimsStillRejected += stillRejected.length;
          retries.claimsDropped += dropped;
          accepted = [...accepted, ...fresh];
          // The part keeps both tries in its log; the counts hold only what was finally set aside.
          log = [...rejected, ...stillRejected];
          setAside = [...rejected.filter((r) => !FIXABLE_REASONS.includes(r.reason)), ...stillRejected];
          if (dropped > 0) rejectedByReason.dropped_on_retry = (rejectedByReason.dropped_on_retry ?? 0) + dropped;
        } else {
          // The retry itself failed: the first try's rejections stand.
          retries.claimsStillRejected += fixable.length;
          record.retryGap = second.reason;
        }
      }
    }

    record.claims = accepted.length;
    record.rejected = log;
    for (const r of setAside) rejectedByReason[r.reason] = (rejectedByReason[r.reason] ?? 0) + 1;
    return accepted;
  };

  const extracted = new Map<Part, Claim[]>();
  await inRounds(
    parts,
    async (part) => {
      part.record.gap = null;
      extracted.set(part, await extractPart(part));
    },
    (part) => part.record.gap === "skipped_at_spend_cap",
  );
  // Added in page order, so a run's claim list does not depend on which answer came back first.
  parts.forEach((part) => {
    if (part.record.gap !== null) extractionGaps.push({ url: part.url, sourceId: part.sourceId, reason: part.record.gap });
    for (const claim of extracted.get(part) ?? []) {
      claims.push({
        ...claim,
        source_id: part.sourceId,
        label: part.label,
        window: placeInWindow(claim.published_date, window),
        page: part.pageIndex,
        part: part.partIndex,
        verification: null,
      });
    }
  });

  // Verification: one call per part, for that part's in-window claims.
  const vPrices = settings.verifyPrices;
  let verifierProblems = 0;
  const groups = new Map<string, number[]>();
  claims.forEach((c, i) => {
    if (c.window !== "in_window") return;
    const key = `${c.page}/${c.part}`;
    groups.set(key, [...(groups.get(key) ?? []), i]);
  });
  const unverified = (reason: string): Verification => ({ verdict: "unverified", reason, detected_pattern: null });

  const verifyGroup = async (indexes: number[]) => {
    const first = claims[indexes[0]];
    const record = briefPages[first.page].parts[first.part];
    record.verifyGap = null;
    const toCheck = indexes.map((i) => claims[i]);
    const worst = worstCallUsd(VERIFY_PROMPT.text.length, verifyMessage(record.text, toCheck), VERIFY_MAX_OUTPUT_TOKENS, vPrices) * factor;

    let result: VerifyResult | null = null;
    // One retry, for an outage only. A verdict is never asked for twice.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (!book(worst, verifyCap)) break;
      const id = `${attempt === 0 ? "verify" : "reverify"}-p${first.page}-${first.part}`;
      result = await verifyClaims(record.text, toCheck, { model: settings.verifyModel, caller: toolCaller, id });
      booked -= worst;
      verifySpent += maybeCharged.has(id) ? worst : costUsd(result, vPrices) * factor;
      if (result.ok || result.reason !== "unavailable" || maybeCharged.has(id)) break;
    }
    if (result === null) {
      record.verifyGap = "skipped_at_spend_cap";
      for (const i of indexes) claims[i].verification = unverified("Not checked: the run reached its spend cap.");
    } else if (!result.ok) {
      record.verifyGap = result.reason;
      for (const i of indexes) claims[i].verification = unverified(`Not checked: the verifier's reply failed (${result.reason}).`);
    } else {
      verifierProblems += result.problems;
      const verifications = result.verifications;
      indexes.forEach((claimIndex, slot) => {
        claims[claimIndex].verification = verifications[slot];
      });
    }
  };
  await inRounds([...groups.values()], verifyGroup, (indexes) => {
    const first = claims[indexes[0]];
    return briefPages[first.page].parts[first.part].verifyGap === "skipped_at_spend_cap";
  });

  const verdicts: BriefRun["verdicts"] = { supported: 0, overstated: 0, wrong_date: 0, not_supported: 0, unverified: 0 };
  const rejectedByPattern: BriefRun["rejectedByPattern"] = {};
  const forKyle: BriefRun["forKyle"] = { rejected: [], unverified: [] };
  claims.forEach((c, i) => {
    if (!c.verification) return;
    verdicts[c.verification.verdict] += 1;
    if (c.verification.verdict === "unverified") forKyle.unverified.push(i);
    else if (c.verification.verdict !== "supported") {
      forKyle.rejected.push(i);
      const p = c.verification.detected_pattern ?? "other";
      rejectedByPattern[p] = (rejectedByPattern[p] ?? 0) + 1;
    }
  });

  // The front page: supported claims only, plus what the verifier caught.
  const sourceName = (id: string) => byId.get(id)?.name ?? id;
  const supported = claims
    .map((c, ref) => ({ c, ref }))
    .filter(({ c }) => c.verification?.verdict === "supported")
    .sort((a, b) => (b.c.published_date ?? "").localeCompare(a.c.published_date ?? ""));
  const draftClaims: DraftClaim[] = supported.slice(0, MAX_DRAFT_CLAIMS).map(({ c, ref }) => ({
    ref,
    date: c.published_date,
    label: c.label,
    sourceName: sourceName(c.source_id),
    claim: c.claim,
  }));
  const caught: CaughtClaim[] = forKyle.rejected.map((ref) => {
    const c = claims[ref];
    const v = c.verification as Verification;
    return {
      ref,
      verdict: v.verdict,
      pattern: v.detected_pattern,
      sourceName: sourceName(c.source_id),
      claim: c.claim,
      excerpt: c.excerpt,
      reason: v.reason,
    };
  });
  let draft: Draft | null = null;
  let draftGap: BriefRun["draftGap"] = null;
  let draftSpent = 0;
  const draftChecks = { badCitations: 0, itemsDropped: 0, claimsLeftOut: Math.max(0, supported.length - MAX_DRAFT_CLAIMS) };
  const interests = options.interests?.trim() ? options.interests : DEFAULT_INTERESTS;
  if (!options.modelCaller) {
    draftGap = "no_caller";
  } else if (draftClaims.length === 0) {
    draftGap = "no_checked_claims";
  } else {
    const dPrices = settings.draftPrices;
    const worst = worstCallUsd(DRAFT_PROMPT.text.length, draftMessage(interests, draftClaims, caught), DRAFT_MAX_OUTPUT_TOKENS, dPrices);
    if (report.spentUsd + extractSpent + verifySpent + worst > settings.runSpendCapUsd) {
      draftGap = "skipped_at_spend_cap";
    } else {
      const result = await draftFrontPage(interests, draftClaims, caught, { model: settings.draftModel, caller: options.modelCaller });
      draftSpent += costUsd(result, dPrices);
      if (result.ok) {
        draft = result.draft;
        draftChecks.badCitations = result.badCitations;
        draftChecks.itemsDropped = result.itemsDropped;
      } else {
        draftGap = result.reason;
      }
    }
  }

  const read = new Set(report.pages.map((p) => p.sourceId));
  const { pages, spentUsd, ...rest } = report;
  const round = (n: number) => Math.round(n * 1_000_000) / 1_000_000;
  return {
    window,
    agent: { ...rest, spentUsd, pagesRead: pages.length },
    claims,
    rejectedByReason,
    extractionGaps,
    readers,
    sourcesNotRead: sources.filter((s) => !read.has(s.id)).map((s) => s.id),
    pages: briefPages,
    extractionRetries: retries,
    verdicts,
    rejectedByPattern,
    verifierProblems,
    forKyle,
    draft,
    draftGap,
    draftChecks,
    extractSpentUsd: round(extractSpent),
    verifySpentUsd: round(verifySpent),
    draftSpentUsd: round(draftSpent),
    totalSpentUsd: round(spentUsd + extractSpent + verifySpent + draftSpent),
  };
}

/**
 * Reads the window from two optional settings: both blank means the last seven
 * days; otherwise both must be real dates, FROM on or before TO.
 */
export function parseWindow(from: string, to: string, today: Date): { ok: true; window: { from: string; to: string } } | { ok: false } {
  if (from === "" && to === "") return { ok: true, window: lastWeek(today) };
  if (!isIsoDate(from) || !isIsoDate(to) || from > to) return { ok: false };
  return { ok: true, window: { from, to } };
}

/** The seven full days before `today` (UTC), as YYYY-MM-DD. */
export function lastWeek(today: Date): { from: string; to: string } {
  const day = (offset: number) => new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - offset));
  return { from: day(7).toISOString().slice(0, 10), to: day(1).toISOString().slice(0, 10) };
}

/**
 * A short summary with numbers only: safe to show in a job log. Page text,
 * claims and the agent's note stay in the results file.
 */
/** A reader's outcome in words for the summary's Readers line. */
function readerOutcome(reader: ReaderResult): string {
  return reader.noteSkipped
    ? "finished without its closing note (budget ran out after every source was opened)"
    : reader.outcome.replace(/_/g, " ");
}

export function summarise(run: BriefRun): string {
  const count = (w: WindowPlace) => run.claims.filter((c) => c.window === w).length;
  const rejected = Object.entries(run.rejectedByReason)
    .map(([reason, n]) => `${reason} ${n}`)
    .join(", ");
  const r = run.extractionRetries;
  const v = run.verdicts;
  const patterns = Object.entries(run.rejectedByPattern)
    .map(([pattern, n]) => `${pattern} ${n}`)
    .join(", ");
  return [
    `Window: ${run.window.from} to ${run.window.to}`,
    `Outcome: ${run.agent.outcome} after ${run.agent.modelCalls} model calls`,
    ...(run.readers
      ? [
          `Readers: ${run.readers
            .map((r) => `${r.name} ${readerOutcome(r)}, ${r.modelCalls} calls, ${r.pagesRead} pages, $${r.spentUsd.toFixed(4)} of $${r.budgetUsd.toFixed(2)}`)
            .join("; ")}`,
        ]
      : []),
    `Pages read: ${run.agent.pagesRead}; fetches refused by the allowlist: ${run.agent.blocked.length}; failed (retried where it could help): ${run.agent.failures.length}; pages with wording aimed at AI: ${run.agent.flagged?.length ?? 0}`,
    `Claims: ${count("in_window")} in the window, ${count("undated")} undated, ${count("outside_window")} outside it`,
    `Claims set aside: ${rejected || "none"}`,
    `Sources not read: ${run.sourcesNotRead.join(", ") || "none"}`,
    `Extraction gaps: ${run.extractionGaps.length}`,
    `Extractor retries: ${r.calls} calls; claims sent back ${r.claimsSentBack}, fixed ${r.claimsFixed}, still rejected ${r.claimsStillRejected}, dropped ${r.claimsDropped}, extras ignored ${r.extraClaimsIgnored}; whole replies retried ${r.wholeReplies}, fixed ${r.wholeRepliesFixed}; resent after no answer ${r.resent}`,
    `Verifier: ${v.supported} supported, ${v.overstated} overstated, ${v.wrong_date} wrong date, ${v.not_supported} not supported, ${v.unverified} unverified; unusable verdicts ${run.verifierProblems}`,
    `Rejected by kind of mistake: ${patterns || "none"}`,
    `For Kyle: ${run.forKyle.rejected.length} rejected, ${run.forKyle.unverified.length} unverified`,
    run.draft
      ? `Front page: ${run.draft.topStories.length} top stories, ${run.draft.marketingVsReality.length} marketing vs. reality, ${run.draft.worthASkim.length} to skim, ${run.draft.disagreements.length} disagreements; citations dropped ${run.draftChecks.badCitations}, items dropped ${run.draftChecks.itemsDropped}`
      : `Front page: not written (${run.draftGap})`,
    `Spent: $${run.totalSpentUsd.toFixed(4)} (loop $${run.agent.spentUsd.toFixed(4)}, extraction $${run.extractSpentUsd.toFixed(4)}, verifier $${run.verifySpentUsd.toFixed(4)}, front page $${run.draftSpentUsd.toFixed(4)})`,
  ].join("\n");
}
