/**
 * The research agent's loop for the weekly AI news brief (CCA-12, plan step
 * 5.5), with its two hooks (CCA-15).
 *
 * The loop, in one sentence: call the model; if it stopped because it wants
 * to use a tool (`stop_reason` is "tool_use"), run the tools, add their
 * results to the conversation, and call it again; if it stopped because it is
 * done ("end_turn"), finish.
 *
 * Analogy: an intern who keeps going back to the filing room as long as the
 * task needs, and stops when the job is done, not after exactly three trips.
 *
 * What does NOT decide when to stop:
 * - the wording of the model's text ("I think that's everything"). Only
 *   stop_reason does.
 * - the number of calls. `maxModelCalls` and the spend cap are safety nets
 *   for when something goes wrong, not the normal way out. A run that hits
 *   one is reported as stopped early, never as finished.
 *
 * The hooks run in code around every tool call, so the model cannot skip
 * them:
 * - preToolUse: refuses any fetch outside the allowlist (src/news/sources.ts)
 *   and any tool that does not exist.
 * - postToolUse: rewrites dates as YYYY-MM-DD (src/news/dates.ts) before the
 *   model sees the page.
 *
 * After the date hook, every page is also scanned in code for wording aimed
 * at an AI model (src/news/injection.ts, plan step 5.7). A match changes
 * nothing the model sees; it is recorded in `flagged` for the brief, so the
 * warning no longer depends on the model's closing note.
 *
 * Failures follow the rule from CCA-22: retry a transient failure once,
 * locally; if that fixes it, say nothing; if not, tell the model with a fixed
 * description and record it for the brief's coverage-gaps line.
 */

import promptV1 from "../../prompts/news-agent/v1.md";
import type { AgentBlock, AgentMessage, AgentTool, AgentTurnCaller, TurnUsage } from "../provider";
import { normaliseDates } from "./dates";
import { fetchPage, type FetchOutcome, type Fetcher } from "./fetch-page";
import { flagPage, type FlaggedPage } from "./injection";
import type { AgentSettings, ModelPrices } from "./settings";
import { checkFetch, SOURCES, type Source } from "./sources";

export const AGENT_PROMPT = { version: "v1", text: promptV1 } as const;

/** The agent's only tool. Every object closes with `additionalProperties: false`, as strict tool use requires. */
export const FETCH_TOOL: AgentTool = {
  name: "fetch_page",
  description:
    "Fetch one page from an allowlisted source and return its readable text, with links shown as [address]. " +
    "Addresses outside the allowlist are refused.",
  inputSchema: {
    type: "object",
    properties: { url: { type: "string", description: "The full https address to fetch." } },
    required: ["url"],
    additionalProperties: false,
  },
};

/** The most pages one run may open. A safety net, like maxModelCalls. */
export const MAX_FETCHES = 80;
/** Pauses before the one retry of a failed fetch, and of a failed model call. */
const FETCH_RETRY_DELAY_MS = 2_000;
const MODEL_RETRY_DELAY_MS = 10_000;

export type RunOutcome =
  | "finished"
  | "stopped_at_spend_cap"
  | "stopped_at_call_cap"
  | "reply_cut_off"
  | "refused"
  | "provider_unavailable"
  | "stopped_other";

export interface FetchedPage {
  url: string;
  sourceId: string;
  text: string;
  truncated: boolean;
}

export interface FetchFailure {
  url: string;
  sourceId: string | null;
  error: string;
  detail: string;
  /** Where a redirect off the allowlist pointed (scheme, host and path), so a moved source can be fixed. */
  redirectedTo?: string;
  /** Whether it was tried a second time (only failures that can be passing ones are). Missing in runs before CCA-22. */
  retried?: boolean;
}

export interface RunReport {
  outcome: RunOutcome;
  modelCalls: number;
  spentUsd: number;
  /** The model's final note, when it finished. */
  finalNote: string | null;
  /** Pages read, for claim extraction. Each address appears once. */
  pages: FetchedPage[];
  /** Fetches that still failed after the local retry. */
  failures: FetchFailure[];
  /** Fetches the allowlist hook refused. */
  blocked: Array<{ url: string; reason: string }>;
  datesNormalised: number;
  /** Pages the check in code found wording aimed at an AI model on (src/news/injection.ts). Every page read is checked. */
  flagged: FlaggedPage[];
}

export interface RunOptions {
  caller: AgentTurnCaller;
  settings: AgentSettings;
  /** The first and last day the brief covers, YYYY-MM-DD. */
  window: { from: string; to: string };
  fetcher?: Fetcher;
  sources?: readonly Source[];
  /** The most pages this loop may open. Defaults to MAX_FETCHES; a reader gets its share (src/news/coordinator.ts). */
  maxFetches?: number;
  /** Overrides both retry pauses (tests set 0). */
  retryDelayMs?: number;
}

/** What one turn cost, in US dollars. */
export function turnCostUsd(usage: TurnUsage, prices: ModelPrices): number {
  return (
    (usage.inputTokens * prices.input +
      usage.cacheWriteTokens * prices.cacheWrite +
      usage.cacheReadTokens * prices.cacheRead +
      usage.outputTokens * prices.output) /
    1_000_000
  );
}

/** Rough tokens in a piece of text, erring high. */
const roughTokens = (chars: number) => Math.ceil(chars / 3);

/** Builds the task. The window and the sources come from code, not from any page. */
export function taskMessage(window: { from: string; to: string }, sources: readonly Source[]): string {
  const list = sources.map((s) => `- ${s.id} (${s.group}): ${s.name}. Start at ${[s.start, ...(s.alsoStart ?? [])].join(" and ")}`).join("\n");
  return `The window is ${window.from} to ${window.to}, both days included.\n\nSources:\n${list}`;
}

type PreToolDecision = { allow: true; url: string; source: Source } | { allow: false; message: string; reason: string };

/** The pre-tool-use hook. Exported so it can be tested on its own. */
export function preToolUse(
  call: Extract<AgentBlock, { type: "tool_call" }>,
  state: { fetches: number; maxFetches?: number },
  sources: readonly Source[] = SOURCES,
): PreToolDecision {
  if (call.name !== FETCH_TOOL.name) {
    return { allow: false, reason: "unknown_tool", message: `There is no tool called ${call.name}.` };
  }
  if (state.fetches >= (state.maxFetches ?? MAX_FETCHES)) {
    return { allow: false, reason: "fetch_cap", message: "The page limit for this run is reached. Write your final note now." };
  }
  const url = typeof call.input === "object" && call.input !== null ? (call.input as { url?: unknown }).url : undefined;
  const check = checkFetch(url, sources);
  if (!check.allowed) {
    return {
      allow: false,
      reason: check.reason,
      message: `Refused: that address is not on the source allowlist (${check.reason}). Do not retry it.`,
    };
  }
  return { allow: true, url: check.url, source: check.source };
}

/** The post-tool-use hook: dates become YYYY-MM-DD before the model reads the page. */
export function postToolUse(text: string): { text: string; changed: number } {
  return normaliseDates(text);
}

/** Failures worth one more try: the network, timeouts, rate limits and server errors. */
function isTransient(outcome: Extract<FetchOutcome, { ok: false }>): boolean {
  return outcome.error === "unreachable" || /HTTP (429|5\d\d)/.test(outcome.detail);
}

export async function runAgent(options: RunOptions): Promise<RunReport> {
  const { caller, settings, window } = options;
  const sources = options.sources ?? SOURCES;
  const fetcher = options.fetcher ?? fetch;
  const retryDelayMs = options.retryDelayMs ?? FETCH_RETRY_DELAY_MS;
  const modelRetryDelayMs = options.retryDelayMs ?? MODEL_RETRY_DELAY_MS;

  const report: RunReport = {
    outcome: "stopped_other",
    modelCalls: 0,
    spentUsd: 0,
    finalNote: null,
    pages: [],
    failures: [],
    blocked: [],
    datesNormalised: 0,
    flagged: [],
  };
  const messages: AgentMessage[] = [{ role: "user", content: [{ type: "text", text: taskMessage(window, sources) }] }];
  const byUrl = new Map<string, FetchedPage>();
  const state = { fetches: 0, maxFetches: options.maxFetches ?? MAX_FETCHES };
  const task = messages[0].content[0];
  let lastPromptTokens = roughTokens(AGENT_PROMPT.text.length + (task.type === "text" ? task.text.length : 0) + 2000);
  /** Addresses already fetched or being fetched, so two calls in one turn never fetch the same page twice. */
  const claimed = new Set<string>();
  let addedChars = 0;
  /** Prompt tokens expected to come from the cache on the next call: none until a call has read from it. */
  let cachedTokens = 0;

  async function runTool(call: Extract<AgentBlock, { type: "tool_call" }>): Promise<AgentBlock> {
    const decision = preToolUse(call, state, sources);
    if (!decision.allow) {
      if (decision.reason !== "unknown_tool" && decision.reason !== "fetch_cap") {
        const url = (call.input as { url?: unknown } | null)?.url;
        report.blocked.push({ url: typeof url === "string" ? url.slice(0, 300) : "", reason: decision.reason });
      }
      return { type: "tool_result", callId: call.id, content: decision.message, isError: true };
    }

    if (claimed.has(decision.url) || byUrl.has(decision.url)) {
      return { type: "tool_result", callId: call.id, content: "Already fetched in this run; see the earlier result.", isError: false };
    }

    claimed.add(decision.url);
    state.fetches += 1;
    let outcome = await fetchPage(decision.url, fetcher, sources, window);
    let retried = false;
    if (!outcome.ok && isTransient(outcome)) {
      retried = true;
      // One more try after a short pause. If it works, that is not news.
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
      outcome = await fetchPage(decision.url, fetcher, sources, window);
    }
    if (!outcome.ok) {
      report.failures.push({
        url: decision.url,
        sourceId: decision.source.id,
        error: outcome.error,
        detail: outcome.detail,
        ...(outcome.redirectedTo ? { redirectedTo: outcome.redirectedTo } : {}),
        retried,
      });
      return {
        type: "tool_result",
        callId: call.id,
        content: `Fetch failed${retried ? " after a retry" : ""}: ${outcome.detail}.`,
        isError: true,
      };
    }

    const cleaned = postToolUse(outcome.text);
    report.datesNormalised += cleaned.changed;
    const page: FetchedPage = { url: outcome.url, sourceId: outcome.source.id, text: cleaned.text, truncated: outcome.truncated };
    byUrl.set(decision.url, page);
    byUrl.set(outcome.url, page);
    report.pages.push(page);
    // Scanned exactly as the model will see it. Recorded only; the model's view does not change.
    const flag = flagPage(page);
    if (flag) report.flagged.push(flag);
    const dropped =
      outcome.itemsOutsideWindow > 0
        ? `\n[${outcome.itemsOutsideWindow} feed ${outcome.itemsOutsideWindow === 1 ? "item" : "items"} dated outside the window ${outcome.itemsOutsideWindow === 1 ? "was" : "were"} left out before you saw this.]`
        : "";
    const note = `${dropped}${outcome.truncated ? "\n[The page was cut off here because it is long.]" : ""}`;
    return { type: "tool_result", callId: call.id, content: `${cleaned.text}${note}`, isError: false };
  }

  for (;;) {
    // Safety nets, checked before each paid call. Neither is the normal way out.
    if (report.modelCalls >= settings.maxModelCalls) {
      report.outcome = "stopped_at_call_cap";
      break;
    }
    // The part of the prompt the provider reported as cached on the last call
    // is priced as a cache read, but only once the cache has shown it works (the
    // last call read from it). Everything else (the last reply, the new tool
    // results, or the whole prompt when the cache is not in use) is priced at
    // the dearer of plain input and a cache write. Kyle chose this on 2026-12-08:
    // pricing it all at full price stopped run 3 after two calls. If the cache
    // misses when it was expected to hit, a run can pass its cap by the
    // difference; the provider's monthly cap still holds.
    const promptPrice = Math.max(settings.loopPrices.input, settings.loopPrices.cacheWrite);
    const freshTokens = Math.max(0, lastPromptTokens - cachedTokens) + roughTokens(addedChars);
    const worstNext =
      (cachedTokens * settings.loopPrices.cacheRead +
        freshTokens * promptPrice +
        settings.maxOutputTokens * settings.loopPrices.output) /
      1_000_000;
    if (report.spentUsd + worstNext > settings.runSpendCapUsd) {
      report.outcome = "stopped_at_spend_cap";
      break;
    }

    const request = {
      model: settings.loopModel,
      system: AGENT_PROMPT.text,
      messages,
      tools: [FETCH_TOOL],
      maxOutputTokens: settings.maxOutputTokens,
    };
    let turn = await caller(request);
    if (!turn.ok) {
      // An outage or overload may pass: one more try after a pause, as for
      // fetches. The retry is not counted in modelCalls: a failed call costs
      // nothing, and only one retry is ever made per turn.
      await new Promise((resolve) => setTimeout(resolve, modelRetryDelayMs));
      turn = await caller(request);
    }
    if (!turn.ok) {
      report.outcome = "provider_unavailable";
      break;
    }

    report.modelCalls += 1;
    report.spentUsd += turnCostUsd(turn.usage, settings.loopPrices);
    lastPromptTokens = turn.usage.inputTokens + turn.usage.cacheReadTokens + turn.usage.cacheWriteTokens + turn.usage.outputTokens;
    cachedTokens = turn.usage.cacheReadTokens > 0 ? turn.usage.cacheReadTokens + turn.usage.cacheWriteTokens : 0;
    addedChars = 0;
    messages.push(turn.message);

    if (turn.stopReason === "tool_use") {
      const calls = turn.message.content.filter((b): b is Extract<AgentBlock, { type: "tool_call" }> => b.type === "tool_call");
      if (calls.length === 0) break; // "tool_use" with no tool call: stop rather than guess
      // Run them together, and return every result in one message.
      const results = await Promise.all(calls.map(runTool));
      for (const result of results) if (result.type === "tool_result") addedChars += result.content.length;
      messages.push({ role: "user", content: results });
      continue;
    }
    if (turn.stopReason === "pause_turn") continue;

    if (turn.stopReason === "end_turn") {
      report.outcome = "finished";
      report.finalNote = turn.message.content
        .filter((b): b is Extract<AgentBlock, { type: "text" }> => b.type === "text")
        .map((b) => b.text)
        .join("\n")
        .trim();
    } else if (turn.stopReason === "max_tokens") {
      report.outcome = "reply_cut_off";
    } else if (turn.stopReason === "refusal") {
      report.outcome = "refused";
    }
    break;
  }

  report.spentUsd = Math.round(report.spentUsd * 1_000_000) / 1_000_000;
  return report;
}
