/**
 * The verifier for the weekly AI news brief (Phase 5, plan step 5.4, CCA-19).
 *
 * The extractor (src/news/claims.ts) reads a page and writes claims. Its code
 * checks prove each excerpt is on the page, but not that the claim says what
 * the excerpt says. This file asks a second reader, who never saw the
 * extraction, to check each claim against the page.
 *
 * Analogy: a newspaper's fact-checker. The reporter wrote the story; the
 * fact-checker gets the story and the source notes, not the reporter's
 * reasoning, and marks each sentence as fine, stretched, or wrong.
 *
 * One call covers one part of a page and all of that part's in-window claims.
 * The design first proposed one call per claim; one per part sends each page
 * once instead of once per claim. From run 7's numbers (about 415 in-window
 * claims), that is an estimated 60 calls a run instead of 400, which keeps the
 * verifier well inside its $0.50 reserve.
 *
 * The verdict form is a forced tool call, like extraction. Code then checks
 * the verdicts: every claim must get exactly one valid verdict, and a claim
 * without one is marked "unverified", never passed.
 */

import promptV1 from "../../prompts/news-verify/v1.md";
import type { ToolCaller } from "../provider";

export const VERIFY_PROMPT = { version: "v1", text: promptV1 } as const;

export const VERDICTS = ["supported", "overstated", "wrong_date", "not_supported"] as const;
export type Verdict = (typeof VERDICTS)[number];

/** The kind of mistake in a claim that is not supported. Counted per run, for the step 5.8 error log. */
export const PATTERNS = ["wrong_number", "wrong_subject", "plan_as_fact", "opinion_as_fact", "wrong_date", "not_on_page", "other"] as const;
export type Pattern = (typeof PATTERNS)[number];

export const MAX_REASON_CHARS = 200;
/** Room for 40 verdicts with full reasons. src/news/run.ts uses it in the worst case for the spend cap. */
export const MAX_OUTPUT_TOKENS = 6000;
const TIMEOUT_MS = 120_000;

/** The form the verifier fills in. Every object closes with `additionalProperties: false`, as strict tool use requires. */
export const RECORD_VERDICTS_TOOL = {
  name: "record_verdicts",
  description: "Record one verdict for every claim, judged against the source page only. Call this exactly once.",
  inputSchema: {
    type: "object",
    properties: {
      verdicts: {
        type: "array",
        items: {
          type: "object",
          properties: {
            claim_id: { type: "integer", description: "The claim's number, exactly as given." },
            verdict: { type: "string", enum: [...VERDICTS] },
            reason: { type: "string", description: "One sentence on what the page says, at most 200 characters." },
            detected_pattern: {
              anyOf: [{ type: "string", enum: [...PATTERNS] }, { type: "null" }],
              description: "The kind of mistake, or null when the verdict is supported.",
            },
          },
          required: ["claim_id", "verdict", "reason", "detected_pattern"],
          additionalProperties: false,
        },
      },
    },
    required: ["verdicts"],
    additionalProperties: false,
  },
} as const;

export interface ClaimToCheck {
  claim: string;
  excerpt: string;
  published_date: string | null;
}

/**
 * What the verifier decided about one claim. `unverified` means no usable
 * verdict came back (the call failed, was skipped at the spend cap, or left
 * this claim out), so the claim goes to Kyle instead of into the brief.
 */
export interface Verification {
  verdict: Verdict | "unverified";
  reason: string | null;
  detected_pattern: Pattern | null;
}

export type VerifyResult =
  | {
      ok: true;
      /** One entry per claim, in the order the claims were given. */
      verifications: Verification[];
      /** Verdicts that were unusable: unknown claim number, a second verdict for a claim, or a bad verdict. */
      problems: number;
      inputTokens: number;
      outputTokens: number;
    }
  | {
      ok: false;
      reason: "refused" | "truncated" | "no_tool_call" | "unavailable" | "malformed";
      inputTokens: number;
      outputTokens: number;
    };

/** Replaces any tag that could close a block early, so page text and claims stay inside their tags. */
function neutralise(text: string): string {
  return text.replace(/<\/?(source|claims)\b[^>]*>/gi, "[tag removed]");
}

/** One line per claim; line breaks inside a claim become spaces so numbering stays clear. */
function oneLine(text: string): string {
  return neutralise(text).replace(/\s+/g, " ").trim();
}

/** Builds the user message: the page part, then the numbered claims, each in tags it cannot close early. */
export function verifyMessage(pageText: string, claims: readonly ClaimToCheck[]): string {
  const lines = claims.map(
    (c, i) => `${i + 1}. ${oneLine(c.claim)} | excerpt: "${oneLine(c.excerpt)}" | date: ${c.published_date ?? "null"}`,
  );
  return `<source>\n${neutralise(pageText)}\n</source>\n\n<claims>\n${lines.join("\n")}\n</claims>`;
}

/** Asks the verifier for a verdict on every claim, then checks what came back. */
export async function verifyClaims(
  pageText: string,
  claims: readonly ClaimToCheck[],
  options: { model: string; caller: ToolCaller; id?: string },
): Promise<VerifyResult> {
  const result = await options.caller({
    id: options.id,
    model: options.model,
    system: VERIFY_PROMPT.text,
    user: verifyMessage(pageText, claims),
    maxOutputTokens: MAX_OUTPUT_TOKENS,
    timeoutMs: TIMEOUT_MS,
    tool: {
      name: RECORD_VERDICTS_TOOL.name,
      description: RECORD_VERDICTS_TOOL.description,
      inputSchema: RECORD_VERDICTS_TOOL.inputSchema as unknown as Record<string, unknown>,
    },
  });

  if (!result.ok) {
    return result.reason === "unavailable"
      ? { ok: false, reason: "unavailable", inputTokens: 0, outputTokens: 0 }
      : { ok: false, reason: result.reason, inputTokens: result.inputTokens, outputTokens: result.outputTokens };
  }
  const usage = { inputTokens: result.inputTokens, outputTokens: result.outputTokens };
  if (!isRecord(result.input) || !Array.isArray(result.input.verdicts)) {
    return { ok: false, reason: "malformed", ...usage };
  }
  return { ok: true, ...checkVerdicts(result.input.verdicts, claims.length), ...usage };
}

/**
 * The checks a schema cannot do: every claim gets exactly one verdict. A claim
 * with none, or with two, is unverified. Exported for tests.
 */
export function checkVerdicts(items: unknown[], claimCount: number): { verifications: Verification[]; problems: number } {
  const found: Array<Verification | "conflict" | undefined> = new Array(claimCount).fill(undefined);
  let problems = 0;

  for (const raw of items) {
    const parsed = parseVerdict(raw, claimCount);
    if (parsed === null) {
      problems += 1;
      continue;
    }
    const [slot, verification] = parsed;
    if (found[slot] === undefined) {
      found[slot] = verification;
    } else {
      // Two verdicts for one claim: trust neither.
      problems += 1;
      found[slot] = "conflict";
    }
  }

  const verifications = found.map((v): Verification => {
    if (v === undefined) return { verdict: "unverified", reason: "The verifier gave no verdict for this claim.", detected_pattern: null };
    if (v === "conflict") return { verdict: "unverified", reason: "The verifier gave more than one verdict for this claim.", detected_pattern: null };
    return v;
  });
  return { verifications, problems };
}

/** Reads one verdict. Returns the claim's slot (from 0) and the verdict, or null if it is unusable. */
function parseVerdict(raw: unknown, claimCount: number): [number, Verification] | null {
  if (!isRecord(raw)) return null;
  const { claim_id, verdict, reason, detected_pattern } = raw;
  if (typeof claim_id !== "number" || !Number.isInteger(claim_id) || claim_id < 1 || claim_id > claimCount) return null;
  // Enum values may not keep their capitalisation (structured outputs docs), so compare in lower case.
  const v = typeof verdict === "string" ? verdict.trim().toLowerCase() : "";
  if (!(VERDICTS as readonly string[]).includes(v)) return null;
  const text = typeof reason === "string" && reason.trim() !== "" ? reason.trim().slice(0, MAX_REASON_CHARS) : null;

  let pattern: Pattern | null = null;
  if (v !== "supported") {
    const p = typeof detected_pattern === "string" ? detected_pattern.trim().toLowerCase() : "";
    // A rejection always carries a pattern, so it can be counted; one the form does not list becomes "other".
    pattern = (PATTERNS as readonly string[]).includes(p) ? (p as Pattern) : "other";
  }
  return [claim_id - 1, { verdict: v as Verdict, reason: text, detected_pattern: pattern }];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
