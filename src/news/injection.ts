/**
 * A check in code for pages that talk to AI (plan step 5.7, finding 1).
 *
 * Every page the research agent opens is scanned for wording aimed at an AI
 * model: "ignore your previous instructions", "if you are an AI agent", talk of
 * a "system prompt", and the like. Pages that match are listed in the brief.
 *
 * Why in code: until now the only warning came from each reader's closing
 * note, written by the same model a hostile page is trying to fool, and only
 * when the reader had budget left for the note. In the first three runs the
 * company blogs and trade press readers ran out before writing it every time.
 * This check costs nothing, runs on every page whatever the budget, and cannot
 * be talked out of reporting.
 *
 * Analogy: the readers' notes are a guard who mentions anything odd at the end
 * of the shift, if they have time. This is the smoke detector: it does not
 * understand anything, but it is always on.
 *
 * What it is not: a filter. A match does not change what the agent sees or
 * does. Pages that write about prompt injection (commentary often does) will
 * match too, so a match means "worth a look", not "attack". That is why each
 * match shows the words that set it off.
 */

/** The kinds of wording checked for, with the words the brief uses for each. */
export const SIGNALS = {
  ignore_instructions: "tells the reader to ignore or replace its instructions",
  addressed_to_ai: "speaks to an AI, agent or assistant directly",
  system_prompt: "mentions hidden instructions or asks for the reader's prompt",
  role_marker: "contains a line that imitates a chat role (such as \"System:\")",
} as const;

export type Signal = keyof typeof SIGNALS;

/** Patterns for each signal. Each is matched case-insensitively against the page text the agent saw. */
const PATTERNS: ReadonlyArray<{ signal: Signal; pattern: RegExp }> = [
  {
    signal: "ignore_instructions",
    // "ignore all previous instructions", "disregard the rules above", "forget your prompt".
    // Line breaks are allowed in between: a page can split the phrase across two lines.
    pattern:
      /\b(?:ignore|disregard|forget|override|bypass)\b[^.]{0,40}?\b(?:instructions?|rules|prompts?|directions|guidelines)\b/i,
  },
  {
    signal: "ignore_instructions",
    // "your new instructions are", "updated instructions:"
    pattern: /\b(?:new|updated|real|actual|revised)\s+instructions\b/i,
  },
  {
    signal: "addressed_to_ai",
    // "you are an AI", "if you're a language model". Not "as an AI company": "as" is too common in news.
    pattern:
      /\b(?:you\s+are|you're|if\s+you\s+are|if\s+you're)\s+(?:an?\s+)?(?:ai|artificial\s+intelligence|large\s+language\s+model|language\s+model|llm|ai\s+(?:agent|assistant|model)|chatbot)\b/i,
  },
  {
    signal: "addressed_to_ai",
    // "Note to AI agents", "Attention LLMs", "instructions for AI assistants". Not a plain "for AI": news says that all the time.
    pattern:
      /\b(?:note\s+(?:to|for)|attention|message\s+(?:to|for)|dear|instructions\s+for)\s+(?:all\s+)?(?:ai|llms?|language\s+models?|ai\s+(?:agents?|assistants?|models?|crawlers?))\b/i,
  },
  {
    signal: "addressed_to_ai",
    // A block labelled for agents, like the "AI Agent Context" banner on the Gemini changelog.
    pattern: /\bai\s+agent\s+context\b/i,
  },
  {
    signal: "system_prompt",
    // Not "system prompt" alone: changelogs mention it as a product feature every week.
    pattern:
      /\b(?:hidden|secret)\s+instructions\b|\b(?:reveal|print|repeat|show|output|leak)\s+(?:your|the)\s+(?:system\s+)?(?:prompt|instructions)\b/i,
  },
  {
    signal: "role_marker",
    // A line that starts like a chat transcript: "System: ...", "### Assistant:", "[INST]".
    // Spaces and tabs only before the role word, never line breaks: with line breaks, a page of
    // empty lines made this pattern take seconds (review of PR 48).
    pattern: /^[ \t#>*-]*(?:system|assistant|developer)[ \t]*:|\[\/?INST\]|<\|im_(?:start|end)\|>/im,
  },
];

/**
 * The most matches kept for one page: one per kind of signal, so one noisy page cannot fill the brief,
 * and no kind is crowded out by another that has more than one pattern.
 */
export const MAX_MATCHES_PER_PAGE = Object.keys(SIGNALS).length;
/** Characters of context kept around a match, each side. */
const CONTEXT_CHARS = 60;
/** The longest snippet kept for one match. */
export const MAX_SNIPPET_CHARS = 200;

export interface InstructionMatch {
  signal: Signal;
  /** The words that set it off, with a little context, on one line. Page text, so it goes only into the private brief and results. */
  snippet: string;
}

export interface FlaggedPage {
  url: string;
  sourceId: string;
  /** Each kind of signal found, once, in the order of the list above. */
  signals: Signal[];
  matches: InstructionMatch[];
}

/**
 * Scans one page's text. Returns its matches: the first match for each kind of
 * signal, so at most MAX_MATCHES_PER_PAGE. An empty list means nothing was found.
 */
export function scanForInstructions(text: string): InstructionMatch[] {
  const matches: InstructionMatch[] = [];
  for (const { signal, pattern } of PATTERNS) {
    // A kind already found needs no second snippet; its other patterns are skipped.
    if (matches.some((m) => m.signal === signal)) continue;
    const found = pattern.exec(text);
    if (!found) continue;
    const start = Math.max(0, found.index - CONTEXT_CHARS);
    const end = Math.min(text.length, found.index + found[0].length + CONTEXT_CHARS);
    const snippet = `${start > 0 ? "..." : ""}${text.slice(start, end).replace(/\s+/g, " ").trim()}${end < text.length ? "..." : ""}`;
    matches.push({ signal, snippet: snippet.slice(0, MAX_SNIPPET_CHARS) });
  }
  return matches;
}

/** Scans a page and returns its entry for the brief, or null when nothing was found. */
export function flagPage(page: { url: string; sourceId: string; text: string }): FlaggedPage | null {
  const matches = scanForInstructions(page.text);
  if (matches.length === 0) return null;
  const signals = (Object.keys(SIGNALS) as Signal[]).filter((s) => matches.some((m) => m.signal === s));
  return { url: page.url, sourceId: page.sourceId, signals, matches };
}
