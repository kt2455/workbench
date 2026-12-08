/**
 * One full run of the news brief prototype (CCA-12): the research loop, then
 * claim extraction on every page it read, all under one spend cap.
 *
 *   1. runAgent (src/news/agent.ts) decides which allowlisted pages to read.
 *   2. extractClaims (src/news/claims.ts) turns each page into checked claims.
 *   3. Each claim is marked as inside the date window, outside it, or undated.
 *
 * Nothing here publishes anything. The result is a plain object; the script in
 * scripts/news-brief.ts writes it to a file for Kyle to read.
 *
 * Spend: the loop gets the run's cap minus a reserve for extraction, and
 * extraction stops before any page, or part of a long page, that could pass
 * the full cap. Anything skipped for that reason is listed, never silently
 * dropped.
 */

import type { AgentTurnCaller, ToolCaller } from "../provider";
import { runAgent, type RunReport } from "./agent";
import {
  CLAIMS_PROMPT,
  extractClaims,
  isIsoDate,
  MAX_OUTPUT_TOKENS as EXTRACT_MAX_OUTPUT_TOKENS,
  type Claim,
  type Rejected,
  type RejectReason,
} from "./claims";
import { ITEM_END, MAX_PAGE_CHARS, type Fetcher } from "./fetch-page";
import type { AgentSettings } from "./settings";
import { SOURCES, type Source, type SourceGroup } from "./sources";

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

export type WindowPlace = "in_window" | "outside_window" | "undated";

export interface BriefClaim extends Claim {
  source_id: string;
  /** "announced" for changelogs and company blogs, "commentary" for the rest (CCA-22). */
  label: "announced" | "commentary";
  window: WindowPlace;
  /** Where the claim came from in `pages`: the page's position and the part's, both from 0. */
  page: number;
  part: number;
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
    /** What the checks set aside from this part, with what the model wrote. */
    rejected: Rejected[];
  }>;
}

export interface BriefRun {
  window: { from: string; to: string };
  agent: Omit<RunReport, "pages" | "spentUsd"> & { spentUsd: number; pagesRead: number };
  claims: BriefClaim[];
  /** Claims set aside by the checks in src/news/claims.ts, counted by reason. */
  rejectedByReason: Partial<Record<RejectReason, number>>;
  /** Pages (or parts of a long page) whose extraction failed or was skipped. */
  extractionGaps: Array<{ url: string; sourceId: string; reason: string }>;
  /** Sources with no page read at all this run: the brief's coverage-gaps line. */
  sourcesNotRead: string[];
  /** Every page read, split into the parts extraction saw. */
  pages: BriefPage[];
  extractSpentUsd: number;
  totalSpentUsd: number;
}

export interface BriefOptions {
  turnCaller: AgentTurnCaller;
  toolCaller: ToolCaller;
  settings: AgentSettings;
  window: { from: string; to: string };
  fetcher?: Fetcher;
  sources?: readonly Source[];
  retryDelayMs?: number;
}

const labelFor = (group: SourceGroup): BriefClaim["label"] => (group === "commentary" ? "commentary" : "announced");

export function placeInWindow(date: string | null, window: { from: string; to: string }): WindowPlace {
  if (date === null) return "undated";
  return date >= window.from && date <= window.to ? "in_window" : "outside_window";
}

export async function runBrief(options: BriefOptions): Promise<BriefRun> {
  const { settings, window } = options;
  const sources = options.sources ?? SOURCES;
  const byId = new Map(sources.map((s) => [s.id, s]));

  const loopCap = Math.max(0, settings.runSpendCapUsd - settings.extractReserveUsd);
  const report = await runAgent({
    caller: options.turnCaller,
    settings: { ...settings, runSpendCapUsd: loopCap },
    window,
    fetcher: options.fetcher,
    sources,
    retryDelayMs: options.retryDelayMs,
  });

  const prices = settings.extractPrices;
  const worstPage = (EXTRACT_WORST_INPUT_TOKENS * prices.input + EXTRACT_WORST_OUTPUT_TOKENS * prices.output) / 1_000_000;
  let extractSpent = 0;
  const claims: BriefClaim[] = [];
  const rejectedByReason: BriefRun["rejectedByReason"] = {};
  const extractionGaps: BriefRun["extractionGaps"] = [];

  const briefPages: BriefPage[] = [];

  for (const [pageIndex, page] of report.pages.entries()) {
    const source = byId.get(page.sourceId);
    const label = labelFor(source?.group ?? "commentary");
    const kept: BriefPage = { url: page.url, sourceId: page.sourceId, truncated: page.truncated, parts: [] };
    briefPages.push(kept);
    for (const [partIndex, part] of splitForExtraction(page.text).entries()) {
      const record: BriefPage["parts"][number] = { text: part, gap: null, claims: 0, rejected: [] };
      kept.parts.push(record);
      if (report.spentUsd + extractSpent + worstPage > settings.runSpendCapUsd) {
        extractionGaps.push({ url: page.url, sourceId: page.sourceId, reason: "skipped_at_spend_cap" });
        record.gap = "skipped_at_spend_cap";
        continue;
      }
      const result = await extractClaims({ url: page.url, text: part }, { model: settings.extractModel, caller: options.toolCaller });
      extractSpent += (result.inputTokens * prices.input + result.outputTokens * prices.output) / 1_000_000;
      if (!result.ok) {
        extractionGaps.push({ url: page.url, sourceId: page.sourceId, reason: result.reason });
        record.gap = result.reason;
        continue;
      }
      for (const claim of result.claims) {
        claims.push({
          ...claim,
          source_id: page.sourceId,
          label,
          window: placeInWindow(claim.published_date, window),
          page: pageIndex,
          part: partIndex,
        });
      }
      record.claims = result.claims.length;
      record.rejected = result.rejected;
      for (const rejected of result.rejected) rejectedByReason[rejected.reason] = (rejectedByReason[rejected.reason] ?? 0) + 1;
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
    sourcesNotRead: sources.filter((s) => !read.has(s.id)).map((s) => s.id),
    pages: briefPages,
    extractSpentUsd: round(extractSpent),
    totalSpentUsd: round(spentUsd + extractSpent),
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
export function summarise(run: BriefRun): string {
  const count = (w: WindowPlace) => run.claims.filter((c) => c.window === w).length;
  const rejected = Object.entries(run.rejectedByReason)
    .map(([reason, n]) => `${reason} ${n}`)
    .join(", ");
  return [
    `Window: ${run.window.from} to ${run.window.to}`,
    `Outcome: ${run.agent.outcome} after ${run.agent.modelCalls} model calls`,
    `Pages read: ${run.agent.pagesRead}; fetches refused by the allowlist: ${run.agent.blocked.length}; failed after retry: ${run.agent.failures.length}`,
    `Claims: ${count("in_window")} in the window, ${count("undated")} undated, ${count("outside_window")} outside it`,
    `Claims set aside: ${rejected || "none"}`,
    `Sources not read: ${run.sourcesNotRead.join(", ") || "none"}`,
    `Extraction gaps: ${run.extractionGaps.length}`,
    `Spent: $${run.totalSpentUsd.toFixed(4)} (loop $${run.agent.spentUsd.toFixed(4)}, extraction $${run.extractSpentUsd.toFixed(4)})`,
  ].join("\n");
}
