/**
 * Claim extraction for the weekly AI news brief (Phase 5, plan steps 5.3 and 5.4).
 *
 * One source page goes in. A list of structured claims comes out, each tied to
 * the page it came from and to the exact words that support it. Later steps
 * verify each claim against its page (CCA-19) and assemble the brief.
 *
 * How it works:
 *
 *   1. The model is given the `record_claims` tool and is forced to call it
 *      (`tool_choice: { type: "tool" }`, in src/provider.ts). The tool's input
 *      schema is the form the claims must fit. The tool is never "run": its
 *      input is the answer.
 *   2. The schema allows `null` for the date, so a page with no date gives
 *      null instead of an invented one, and its category list has `other`
 *      (with a detail) and `unclear`, so an odd fact is not squeezed into the
 *      wrong box.
 *   3. This file then checks what came back, in code, because a schema can
 *      check shape but not truth: every excerpt must appear word for word on
 *      the page, and anything that fails is set aside with its reason.
 *
 * The page's address is stamped on each claim here, not asked of the model.
 * Code already knows which page it fetched; asking the model to copy the
 * address would only add a way for it to be wrong.
 */

import promptV1 from "../../prompts/news-claims/v1.md";
import type { ToolCaller } from "../provider";

export const CLAIMS_PROMPT = { version: "v1", text: promptV1 } as const;

export const CLAIM_CATEGORIES = ["release", "pricing", "deprecation", "policy", "other", "unclear"] as const;
export type ClaimCategory = (typeof CLAIM_CATEGORIES)[number];

/** Limits enforced in code. The prompt states the same ones. */
export const MAX_CLAIMS_PER_PAGE = 40;
export const MAX_CLAIM_CHARS = 300;
export const MAX_EXCERPT_CHARS = 300;
/**
 * The shortest excerpt accepted. Without it, an excerpt of one common word
 * such as "the" would pass the word-for-word check on almost any page.
 */
export const MIN_EXCERPT_CHARS = 15;
/**
 * A ceiling on the model's reply, and so on the cost of one page.
 * src/news/run.ts uses it in its per-page worst case for the spend cap.
 */
export const MAX_OUTPUT_TOKENS = 8000;
/** Nobody is waiting on the weekly brief, so a slow reply is allowed more time. */
const TIMEOUT_MS = 120_000;

/** The form the model fills in. Every object closes with `additionalProperties: false`, as strict tool use requires. */
export const RECORD_CLAIMS_TOOL = {
  name: "record_claims",
  description:
    "Record every factual claim the source page makes, each with the exact words from the page that support it. " +
    "Call this exactly once per page. Use an empty list when the page makes no claims.",
  inputSchema: {
    type: "object",
    properties: {
      claims: {
        type: "array",
        items: {
          type: "object",
          properties: {
            claim: { type: "string", description: "The fact in one plain sentence." },
            excerpt: { type: "string", description: "The supporting words, copied exactly from the page." },
            published_date: {
              type: ["string", "null"],
              description: "YYYY-MM-DD as given on the page, or null if the page gives no full date for this item.",
            },
            category: { type: "string", enum: [...CLAIM_CATEGORIES] },
            other_detail: {
              type: ["string", "null"],
              description: "The kind of fact when category is other; null otherwise.",
            },
          },
          required: ["claim", "excerpt", "published_date", "category", "other_detail"],
          additionalProperties: false,
        },
      },
    },
    required: ["claims"],
    additionalProperties: false,
  },
} as const;

/** One page from the allowlist, already fetched. */
export interface SourcePage {
  /** The address it was fetched from. */
  url: string;
  /** The page's readable text. */
  text: string;
}

export interface Claim {
  claim: string;
  source_url: string;
  excerpt: string;
  published_date: string | null;
  category: ClaimCategory;
  other_detail: string | null;
}

/**
 * Why a claim was set aside. Kept as a fixed list so rejections can be counted
 * by reason, which is how the error log becomes an eval set later (step 5.8).
 */
export type RejectReason =
  | "not_an_object"
  | "missing_field"
  | "bad_category"
  | "missing_other_detail"
  | "claim_too_long"
  | "excerpt_too_long"
  | "excerpt_too_short"
  | "excerpt_not_in_source"
  | "over_limit";

export interface Rejected {
  /** The claim's position in the model's list, counting from 0. */
  index: number;
  reason: RejectReason;
  /** What the model wrote, for the error log. Source text is public news, never visitor text. */
  raw: unknown;
  /** Set when this came from the second try (src/news/run.ts), so the error log shows what a retry could not fix. */
  retried?: true;
}

export type ExtractionResult =
  | {
      ok: true;
      claims: Claim[];
      rejected: Rejected[];
      /** How many dates were not real YYYY-MM-DD dates and were cleared to null. */
      datesCleared: number;
      inputTokens: number;
      outputTokens: number;
    }
  | {
      ok: false;
      /** `malformed`: the tool was called but its input was not a list of claims. */
      reason: "refused" | "truncated" | "no_tool_call" | "unavailable" | "malformed";
      inputTokens: number;
      outputTokens: number;
    };

/** Builds the user message. The page is wrapped in tags that it cannot close early. */
export function sourceMessage(page: SourcePage): string {
  const text = page.text.replace(/<\/?source\b[^>]*>/gi, "[tag removed]");
  return `<source>\n${text}\n</source>`;
}

/**
 * Failures a second try can fix: the form was filled in wrong, or an excerpt
 * was not copied word for word. CCA-19's rule: retry only when it can help.
 * `over_limit` is not here, because the page simply had more claims than
 * allowed, and asking again would not change that.
 */
export const FIXABLE_REASONS: readonly RejectReason[] = [
  "not_an_object",
  "missing_field",
  "bad_category",
  "missing_other_detail",
  "claim_too_long",
  "excerpt_too_long",
  "excerpt_too_short",
  "excerpt_not_in_source",
];

/** What each fixable reason means, in words the model can act on. */
const REASON_HELP: Record<RejectReason, string> = {
  not_an_object: "this entry was not a claim with the required fields",
  missing_field: "the claim or the excerpt was empty",
  bad_category: "the category was not one of the listed values",
  missing_other_detail: "the category was other, but other_detail was empty",
  claim_too_long: `the claim was longer than ${MAX_CLAIM_CHARS} characters`,
  excerpt_too_long: `the excerpt was longer than ${MAX_EXCERPT_CHARS} characters`,
  excerpt_too_short: `the excerpt was shorter than ${MIN_EXCERPT_CHARS} characters`,
  excerpt_not_in_source: "the excerpt does not appear word for word in the source",
  over_limit: "the page had more claims than allowed",
};

/**
 * A second try, with what went wrong the first time. `claims`: some claims
 * failed the checks, and these are the ones to fix. `call`: the whole reply
 * was unusable.
 */
export type PreviousAttempt =
  | { kind: "claims"; rejected: readonly Rejected[] }
  | { kind: "call"; reason: "malformed" | "no_tool_call" };

/**
 * The user message for an extraction call. On a retry it adds, after the
 * source, the failed output and the exact error for each claim (CCA-19:
 * retry with the source, the failed output and the error). The failed output
 * is model text that may quote the page, so its tags are neutralised too.
 */
export function extractionMessage(page: SourcePage, previous?: PreviousAttempt): string {
  const base = sourceMessage(page);
  if (!previous) return base;
  if (previous.kind === "call") {
    return `${base}\n\nYour previous reply could not be used: it did not record the claims with the record_claims tool in the required form. Read the source again and record its claims with record_claims.`;
  }
  const entries = previous.rejected.map((r, i) => {
    const raw = JSON.stringify(r.raw ?? null).replace(/<\/?(source|previous_attempt)\b[^>]*>/gi, "[tag removed]");
    return `${i + 1}. Problem: ${REASON_HELP[r.reason]}.\n   What you wrote: ${raw}`;
  });
  return (
    `${base}\n\n<previous_attempt>\n${entries.join("\n")}\n</previous_attempt>\n\n` +
    "Some claims you recorded from this source failed the checks above. Record corrected versions of only those claims " +
    "with record_claims. Copy each excerpt exactly from the source. If the source does not support a claim, leave that claim out."
  );
}

/** Asks the model for the page's claims, then checks every one. */
export async function extractClaims(
  page: SourcePage,
  options: { model: string; caller: ToolCaller; previous?: PreviousAttempt; id?: string },
): Promise<ExtractionResult> {
  const result = await options.caller({
    id: options.id,
    model: options.model,
    system: CLAIMS_PROMPT.text,
    user: extractionMessage(page, options.previous),
    maxOutputTokens: MAX_OUTPUT_TOKENS,
    timeoutMs: TIMEOUT_MS,
    tool: {
      name: RECORD_CLAIMS_TOOL.name,
      description: RECORD_CLAIMS_TOOL.description,
      inputSchema: RECORD_CLAIMS_TOOL.inputSchema as unknown as Record<string, unknown>,
    },
  });

  if (!result.ok) {
    return result.reason === "unavailable"
      ? { ok: false, reason: "unavailable", inputTokens: 0, outputTokens: 0 }
      : { ok: false, reason: result.reason, inputTokens: result.inputTokens, outputTokens: result.outputTokens };
  }

  const usage = { inputTokens: result.inputTokens, outputTokens: result.outputTokens };
  if (!isRecord(result.input) || !Array.isArray(result.input.claims)) {
    return { ok: false, reason: "malformed", ...usage };
  }
  return { ok: true, ...checkClaims(result.input.claims, page), ...usage };
}

/**
 * The checks a schema cannot do. Exported so the verifier (CCA-19) and tests
 * can run them on their own.
 */
export function checkClaims(
  items: unknown[],
  page: SourcePage,
): { claims: Claim[]; rejected: Rejected[]; datesCleared: number } {
  const claims: Claim[] = [];
  const rejected: Rejected[] = [];
  let datesCleared = 0;
  const pageText = squash(page.text);

  items.forEach((raw, index) => {
    const reject = (reason: RejectReason) => rejected.push({ index, reason, raw });

    if (index >= MAX_CLAIMS_PER_PAGE) return reject("over_limit");
    if (!isRecord(raw)) return reject("not_an_object");

    const { claim, excerpt, published_date, category, other_detail } = raw;
    if (typeof claim !== "string" || claim.trim() === "" || typeof excerpt !== "string" || excerpt.trim() === "") {
      return reject("missing_field");
    }

    // The structured outputs docs say enum values are not guaranteed to keep
    // their capitalisation, so compare in lower case.
    const cat = typeof category === "string" ? category.trim().toLowerCase() : "";
    if (!isCategory(cat)) return reject("bad_category");

    const detail = typeof other_detail === "string" && other_detail.trim() !== "" ? other_detail.trim() : null;
    if (cat === "other" && detail === null) return reject("missing_other_detail");

    if (claim.trim().length > MAX_CLAIM_CHARS) return reject("claim_too_long");
    if (excerpt.trim().length > MAX_EXCERPT_CHARS) return reject("excerpt_too_long");
    if (squash(excerpt).length < MIN_EXCERPT_CHARS) return reject("excerpt_too_short");

    // Word for word, allowing only for differences in spacing and line breaks.
    if (!pageText.includes(squash(excerpt))) return reject("excerpt_not_in_source");

    const date = isIsoDate(published_date) ? published_date : null;
    if (published_date !== null && date === null) datesCleared += 1;

    claims.push({
      claim: claim.trim(),
      source_url: page.url,
      excerpt: excerpt.trim(),
      published_date: date,
      category: cat,
      other_detail: cat === "other" ? detail : null,
    });
  });

  return { claims, rejected, datesCleared };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCategory(value: string): value is ClaimCategory {
  return (CLAIM_CATEGORIES as readonly string[]).includes(value);
}

/** Collapses runs of spaces and line breaks, so a wrapped line still matches. */
function squash(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** A real calendar date written as YYYY-MM-DD. "2026-02-30" is not one. */
export function isIsoDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}
