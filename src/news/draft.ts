/**
 * The drafter for the weekly AI news brief: the front page (Phase 5, CCA-21's
 * "drafter"). It reads only claims that already passed the verifier, plus the
 * ones the verifier caught, and picks what matters most to Kyle, with a few
 * sentences on what happened, why he should care ("so what"), and a writing
 * prompt: a question or point of view a longer piece of his could take up.
 *
 * Analogy: an editor who works only from the fact-checker's approved notes.
 * The editor decides what goes on the front page and writes the headlines,
 * but cannot add a fact that is not in the notes. Every story must cite the
 * notes it rests on, and code checks that each cited note exists and passed.
 *
 * What code checks, because a prompt only makes it likely:
 *   - every cited claim number exists and was supported by the verifier;
 *     unknown numbers are dropped, and an item left with none is dropped;
 *   - a "marketing vs. reality" pick must name a caught claim;
 *   - text is cut to its length limit, and lists to their size limit.
 * What code cannot check: whether a sentence of judgment ("so what", the
 * writing prompt, "why it matters") slips in a new fact. The brief keeps each
 * story's claims, with links, in a folded list right under it, so a reader can
 * see what it rests on.
 *
 * The reply is JSON in a fixed shape (structured outputs), not a forced tool
 * call: the model doing this judgment work does not accept a forced tool call.
 */

import promptV2 from "../../prompts/news-draft/v2.md";
import type { ModelCaller } from "../provider";

export const DRAFT_PROMPT = { version: "v2", text: promptV2 } as const;

export const LIMITS = {
  topStories: 8,
  headline: 100,
  whatHappened: 300,
  soWhat: 300,
  writingPrompt: 250,
  interest: 60,
  marketing: 6,
  marketingWhy: 200,
  skim: 15,
  skimLine: 200,
  disagreements: 5,
  disagreementSummary: 300,
  claimsPerItem: 20,
} as const;

/** Room for thinking and a full reply. src/news/run.ts uses it in the worst case for the spend cap. */
export const MAX_OUTPUT_TOKENS = 12_000;
/** Nobody is waiting on the weekly brief. */
const TIMEOUT_MS = 300_000;
/** Kept short in the message, so a run with many claims still fits. */
const MAX_CLAIM_CHARS_IN_MESSAGE = 300;
/** The interests file is Kyle's own, but it is still capped. */
export const MAX_INTEREST_CHARS = 3000;

const ids = { type: "array", items: { type: "integer" } } as const;

/** The JSON shape the reply must take. Limits on length and count are enforced in code, below. */
export const DRAFT_SCHEMA = {
  type: "object",
  properties: {
    top_stories: {
      type: "array",
      items: {
        type: "object",
        properties: {
          headline: { type: "string" },
          what_happened: { type: "string" },
          so_what: { type: "string" },
          writing_prompt: { type: "string" },
          interest: { type: "string" },
          claim_ids: ids,
        },
        required: ["headline", "what_happened", "so_what", "writing_prompt", "interest", "claim_ids"],
        additionalProperties: false,
      },
    },
    marketing_vs_reality: {
      type: "array",
      items: {
        type: "object",
        properties: { caught_id: { type: "integer" }, why_it_matters: { type: "string" } },
        required: ["caught_id", "why_it_matters"],
        additionalProperties: false,
      },
    },
    worth_a_skim: {
      type: "array",
      items: {
        type: "object",
        properties: { line: { type: "string" }, claim_ids: ids },
        required: ["line", "claim_ids"],
        additionalProperties: false,
      },
    },
    disagreements: {
      type: "array",
      items: {
        type: "object",
        properties: { summary: { type: "string" }, claim_ids: ids },
        required: ["summary", "claim_ids"],
        additionalProperties: false,
      },
    },
  },
  required: ["top_stories", "marketing_vs_reality", "worth_a_skim", "disagreements"],
  additionalProperties: false,
} as const;

/** A checked claim as the drafter sees it. `ref` is the claim's position in the run's claim list. */
export interface DraftClaim {
  ref: number;
  date: string | null;
  label: "announced" | "reported" | "commentary";
  sourceName: string;
  claim: string;
}

/** A claim the verifier caught, as the drafter sees it. */
export interface CaughtClaim {
  ref: number;
  verdict: string;
  pattern: string | null;
  sourceName: string;
  claim: string;
  excerpt: string;
  reason: string | null;
}

/** The front page, with every citation turned back into positions in the run's claim list. */
export interface Draft {
  topStories: Array<{
    headline: string;
    whatHappened: string;
    soWhat: string;
    writingPrompt: string;
    interest: string;
    claims: number[];
  }>;
  marketingVsReality: Array<{ claim: number; whyItMatters: string }>;
  worthASkim: Array<{ line: string; claims: number[] }>;
  disagreements: Array<{ summary: string; claims: number[] }>;
}

export type DraftResult =
  | {
      ok: true;
      draft: Draft;
      /** Citations to numbers that were not shown, and items dropped for citing nothing valid. */
      badCitations: number;
      itemsDropped: number;
      inputTokens: number;
      outputTokens: number;
    }
  | { ok: false; reason: "refused" | "truncated" | "unavailable" | "malformed"; inputTokens: number; outputTokens: number };

function neutralise(text: string): string {
  return text.replace(/<\/?(interests|claims|caught)\b[^>]*>/gi, "[tag removed]");
}

function oneLine(text: string, max = Infinity): string {
  const flat = neutralise(text).replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 3)}...` : flat;
}

/**
 * Builds the user message. Claims are numbered from 1 in the order given, and
 * caught claims separately from 1; those numbers are what the reply cites.
 */
export function draftMessage(interests: string, claims: readonly DraftClaim[], caught: readonly CaughtClaim[]): string {
  const claimLines = claims.map(
    (c, i) => `${i + 1} | ${c.date ?? "undated"} | ${c.label} | ${oneLine(c.sourceName)} | ${oneLine(c.claim, MAX_CLAIM_CHARS_IN_MESSAGE)}`,
  );
  const caughtLines = caught.map((c, i) => {
    const kind = c.pattern ? `${c.verdict} (${c.pattern})` : c.verdict;
    const reason = c.reason ? ` | checker: ${oneLine(c.reason)}` : "";
    return `${i + 1} | ${kind} | ${oneLine(c.sourceName)} | claimed: ${oneLine(c.claim, MAX_CLAIM_CHARS_IN_MESSAGE)} | page says: "${oneLine(c.excerpt)}"${reason}`;
  });
  return [
    `<interests>\n${neutralise(interests.slice(0, MAX_INTEREST_CHARS)).trim()}\n</interests>`,
    `<claims>\n${claimLines.join("\n")}\n</claims>`,
    `<caught>\n${caughtLines.join("\n")}\n</caught>`,
  ].join("\n\n");
}

export async function draftFrontPage(
  interests: string,
  claims: readonly DraftClaim[],
  caught: readonly CaughtClaim[],
  options: { model: string; caller: ModelCaller },
): Promise<DraftResult> {
  const result = await options.caller({
    model: options.model,
    system: DRAFT_PROMPT.text,
    user: draftMessage(interests, claims, caught),
    maxOutputTokens: MAX_OUTPUT_TOKENS,
    jsonSchema: DRAFT_SCHEMA as unknown as Record<string, unknown>,
    timeoutMs: TIMEOUT_MS,
  });
  if (!result.ok) {
    return result.reason === "unavailable"
      ? { ok: false, reason: "unavailable", inputTokens: 0, outputTokens: 0 }
      : { ok: false, reason: result.reason, inputTokens: result.inputTokens, outputTokens: result.outputTokens };
  }
  const usage = { inputTokens: result.inputTokens, outputTokens: result.outputTokens };
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.text);
  } catch {
    return { ok: false, reason: "malformed", ...usage };
  }
  if (!isRecord(parsed)) return { ok: false, reason: "malformed", ...usage };
  return { ok: true, ...checkDraft(parsed, claims, caught), ...usage };
}

/**
 * The checks a schema cannot do. Citations become positions in the run's
 * claim list; anything that cites nothing real is dropped. Exported for tests.
 */
export function checkDraft(
  raw: Record<string, unknown>,
  claims: readonly DraftClaim[],
  caught: readonly CaughtClaim[],
): { draft: Draft; badCitations: number; itemsDropped: number } {
  let badCitations = 0;
  let itemsDropped = 0;

  const cite = (value: unknown): number[] => {
    if (!Array.isArray(value)) return [];
    const refs: number[] = [];
    for (const n of value) {
      if (typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= claims.length) {
        const ref = claims[n - 1].ref;
        if (!refs.includes(ref)) refs.push(ref);
      } else {
        badCitations += 1;
      }
    }
    return refs.slice(0, LIMITS.claimsPerItem);
  };
  const text = (value: unknown, max: number) => (typeof value === "string" ? oneLineKeep(value, max) : "");
  const list = (value: unknown) => (Array.isArray(value) ? value.filter(isRecord) : []);

  const topStories: Draft["topStories"] = [];
  for (const item of list(raw.top_stories)) {
    const claimsCited = cite(item.claim_ids);
    const headline = text(item.headline, LIMITS.headline);
    if (claimsCited.length === 0 || headline === "") {
      itemsDropped += 1;
      continue;
    }
    topStories.push({
      headline,
      whatHappened: text(item.what_happened, LIMITS.whatHappened),
      soWhat: text(item.so_what, LIMITS.soWhat),
      writingPrompt: text(item.writing_prompt, LIMITS.writingPrompt),
      interest: text(item.interest, LIMITS.interest),
      claims: claimsCited,
    });
  }

  const marketingVsReality: Draft["marketingVsReality"] = [];
  for (const item of list(raw.marketing_vs_reality)) {
    const n = item.caught_id;
    if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > caught.length) {
      badCitations += 1;
      itemsDropped += 1;
      continue;
    }
    const ref = caught[n - 1].ref;
    if (marketingVsReality.some((m) => m.claim === ref)) continue;
    marketingVsReality.push({ claim: ref, whyItMatters: text(item.why_it_matters, LIMITS.marketingWhy) });
  }

  const worthASkim: Draft["worthASkim"] = [];
  for (const item of list(raw.worth_a_skim)) {
    const claimsCited = cite(item.claim_ids);
    const line = text(item.line, LIMITS.skimLine);
    if (claimsCited.length === 0 || line === "") {
      itemsDropped += 1;
      continue;
    }
    worthASkim.push({ line, claims: claimsCited });
  }

  const disagreements: Draft["disagreements"] = [];
  for (const item of list(raw.disagreements)) {
    const claimsCited = cite(item.claim_ids);
    const summary = text(item.summary, LIMITS.disagreementSummary);
    // A disagreement needs two sides.
    if (claimsCited.length < 2 || summary === "") {
      itemsDropped += 1;
      continue;
    }
    disagreements.push({ summary, claims: claimsCited });
  }

  const over = (n: number, max: number) => Math.max(0, n - max);
  itemsDropped +=
    over(topStories.length, LIMITS.topStories) +
    over(marketingVsReality.length, LIMITS.marketing) +
    over(worthASkim.length, LIMITS.skim) +
    over(disagreements.length, LIMITS.disagreements);

  return {
    draft: {
      topStories: topStories.slice(0, LIMITS.topStories),
      marketingVsReality: marketingVsReality.slice(0, LIMITS.marketing),
      worthASkim: worthASkim.slice(0, LIMITS.skim),
      disagreements: disagreements.slice(0, LIMITS.disagreements),
    },
    badCitations,
    itemsDropped,
  };
}

/** Collapses spaces and cuts at a word boundary near the limit. */
function oneLineKeep(value: string, max: number): string {
  const flat = value.replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, max - 3);
  const space = cut.lastIndexOf(" ");
  return `${space > max / 2 ? cut.slice(0, space) : cut}...`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
