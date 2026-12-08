/**
 * The agent's one tool: fetch an allowlisted page and return its readable text.
 *
 * The allowlist is checked before the call by the pre-tool-use hook in
 * src/news/agent.ts. Redirects happen inside this function, out of the hook's
 * sight, so each hop is checked again here: an allowlisted page that
 * redirects somewhere else is refused, not followed.
 *
 * The text that comes back is untrusted. It may contain instructions aimed at
 * the model; the prompt and plan step 5.7 deal with that. This file only makes
 * sure it is text, of a bounded size, from an allowed address.
 */

import { checkFetch, SOURCES, type Source } from "./sources";

export type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

/** The most characters of one page the model sees (feeds: MAX_FEED_CHARS). A ceiling on context, and so on cost. */
export const MAX_PAGE_CHARS = 30_000;
/**
 * The ceiling for a feed, after it is trimmed to the window. Higher than for a
 * page because a busy feed (the Cloudflare changelog, for one) holds more than
 * 30,000 characters in a single week. Kyle agreed to the extra cost on 2026-12-08.
 * The research loop sees the whole feed and keeps it in context for its later
 * turns, so loop spend rises too; its spend check counts the added text.
 */
export const MAX_FEED_CHARS = 90_000;
/** The most bytes read from one response, before conversion to text. */
const MAX_BODY_BYTES = 3_000_000;
const MAX_REDIRECTS = 3;
const TIMEOUT_MS = 20_000;

export type FetchOutcome =
  | {
      ok: true;
      url: string;
      source: Source;
      text: string;
      truncated: boolean;
      /** Feed items left out because they are dated well outside the window. */
      itemsOutsideWindow: number;
    }
  | {
      ok: false;
      error: "blocked" | "too_many_redirects" | "http_error" | "not_text" | "unreachable";
      /** A short fixed description for the model and the coverage report. Never page text. */
      detail: string;
      /**
       * For a redirect off the allowlist: where the site tried to send us, as
       * scheme, host and path only (no query), so a moved source can be fixed.
       */
      redirectedTo?: string;
    };

/** The days the brief covers, YYYY-MM-DD, both included. */
export interface FeedWindow {
  from: string;
  to: string;
}

export async function fetchPage(
  address: string,
  fetcher: Fetcher = fetch,
  sources: readonly Source[] = SOURCES,
  window?: FeedWindow,
): Promise<FetchOutcome> {
  let current = address;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const check = checkFetch(current, sources);
    if (!check.allowed) {
      if (hop === 0) return { ok: false, error: "blocked", detail: `refused: ${check.reason}` };
      return {
        ok: false,
        error: "blocked",
        detail: `redirected off the allowlist (${check.reason})`,
        redirectedTo: redirectTarget(current),
      };
    }

    let response: Response;
    try {
      response = await fetcher(check.url, {
        redirect: "manual",
        headers: { accept: "text/html, application/xhtml+xml, application/xml, text/xml, text/plain, text/markdown" },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      return { ok: false, error: "unreachable", detail: "the request failed or timed out" };
    }

    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => {});
      const location = response.headers.get("location");
      if (!location) return { ok: false, error: "http_error", detail: `HTTP ${response.status} with no location` };
      current = new URL(location, check.url).toString();
      continue;
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return { ok: false, error: "http_error", detail: `HTTP ${response.status}` };
    }

    const type = (response.headers.get("content-type") ?? "").toLowerCase();
    if (!/^(text\/|application\/(xhtml\+xml|xml|rss\+xml|atom\+xml))/.test(type)) {
      await response.body?.cancel().catch(() => {});
      return { ok: false, error: "not_text", detail: "not a text page" };
    }

    const raw = await readCapped(response, MAX_BODY_BYTES);
    // Feeds list newest first and often run back months. Dropping the items dated
    // outside the window before the length cap means the cap cuts old news, not
    // the week we want.
    // Only a feed trimmed to the window gets the higher ceiling.
    const isFeed = window !== undefined && /rss|atom|application\/xml|text\/xml/.test(type);
    const trimmed = isFeed ? trimFeed(raw, window) : { markup: raw, dropped: 0 };
    const readable = /html|xml/.test(type) ? toText(trimmed.markup, check.url) : trimmed.markup;
    const limit = isFeed ? MAX_FEED_CHARS : MAX_PAGE_CHARS;
    const truncated = readable.length > limit;
    return {
      ok: true,
      url: check.url,
      source: check.source,
      text: truncated ? readable.slice(0, limit) : readable,
      truncated,
      itemsOutsideWindow: trimmed.dropped,
    };
  }
  return { ok: false, error: "too_many_redirects", detail: `more than ${MAX_REDIRECTS} redirects` };
}

/** Scheme, host and path of a redirect target, without the query, capped in length. */
function redirectTarget(address: string): string {
  try {
    const url = new URL(address);
    return `${url.protocol}//${url.host}${url.pathname}`.slice(0, 200);
  } catch {
    return "(not an address)";
  }
}

const DAY_MS = 86_400_000;

/**
 * Removes RSS items and Atom entries dated outside the window, with one day of
 * margin on each side because feeds use UTC and sites use local time. An item
 * with no date, or a date that cannot be read, is kept: when unsure, keep it.
 */
export function trimFeed(markup: string, window: FeedWindow): { markup: string; dropped: number } {
  const start = Date.parse(`${window.from}T00:00:00Z`) - DAY_MS;
  const end = Date.parse(`${window.to}T00:00:00Z`) + 2 * DAY_MS;
  if (!Number.isFinite(start) || !Number.isFinite(end)) return { markup, dropped: 0 };

  let dropped = 0;
  const result = markup.replace(/<(item|entry)\b[\s\S]*?<\/\1\s*>/gi, (block) => {
    const time = itemTime(block);
    if (time === null || (time >= start && time < end)) return block;
    dropped += 1;
    return "";
  });
  return { markup: result, dropped };
}

/** The item's own date: published first, then pubDate or dc:date, then updated. */
function itemTime(block: string): number | null {
  for (const tag of ["published", "pubDate", "dc:date", "updated"]) {
    const match = new RegExp(`<${tag}\\b[^>]*>\\s*(?:<!\\[CDATA\\[)?([^<\\]]+)`, "i").exec(block);
    if (match) {
      const time = Date.parse(match[1].trim());
      return Number.isFinite(time) ? time : null;
    }
  }
  return null;
}

/** Reads at most `limit` bytes of a body, so a huge page cannot fill memory. */
async function readCapped(response: Response, limit: number): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (size < limit) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.byteLength;
  }
  await reader.cancel().catch(() => {});
  const all = new Uint8Array(Math.min(size, limit));
  let offset = 0;
  for (const chunk of chunks) {
    const part = chunk.subarray(0, Math.min(chunk.byteLength, all.length - offset));
    all.set(part, offset);
    offset += part.byteLength;
    if (offset >= all.length) break;
  }
  return new TextDecoder().decode(all);
}

/** The line toText puts after every closing </item> or </entry> tag. */
export const ITEM_END = "[end of item]";

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", "#39": "'" };

function decode(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+\d*);/gi, (m, name: string) => {
    if (name[0] === "#") {
      const code = name[1].toLowerCase() === "x" ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[name.toLowerCase()] ?? m;
  });
}

/**
 * Turns HTML or a feed into plain text the model can read, keeping link
 * addresses (made absolute) so the agent can open an article from a feed.
 */
export function toText(markup: string, base: string): string {
  const absolute = (href: string) => {
    try {
      return new URL(decode(href), base).toString();
    } catch {
      return "";
    }
  };
  const strip = (s: string) =>
    s
      .replace(/<(script|style|noscript|svg|template|iframe)\b[\s\S]*?<\/\1\s*>/gi, " ")
      .replace(/<!--[\s\S]*?-->/g, " ")
      // Keep machine-readable dates (GitHub shows "3 days ago" and puts the date in an attribute).
      .replace(/<(time|relative-time)\b[^>]*?\sdatetime\s*=\s*["']([^"']+)["'][^>]*>/gi, (_m, _tag: string, when: string) => ` ${when.slice(0, 40)} `)
      .replace(/<a\b[^>]*?\bhref\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a\s*>/gi, (_m, href: string, label: string) => {
        const target = absolute(href);
        return target ? `${label} [${target}]` : label;
      })
      .replace(/<link\b[^>]*?\bhref\s*=\s*["']([^"']+)["'][^>]*\/?>/gi, (_m, href: string) => ` ${absolute(href)} `)
      // A marked line after each feed item, so a long feed can be split between
      // items. A blank line is not enough: posts have blank lines inside them.
      .replace(/<\/(item|entry)\s*>/gi, `\n\n${ITEM_END}\n\n`)
      .replace(/<\/(p|div|li|h[1-6]|tr|title|br|section|article|pubdate|updated|published)\s*>|<br\s*\/?>/gi, "\n")
      .replace(/<[^>]+>/g, " ");

  // Feeds often carry HTML inside CDATA or as escaped text: strip, decode, strip again.
  const unwrapped = markup.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");
  const text = decode(strip(decode(strip(unwrapped))));
  return text
    .split("\n")
    .map((line) => line.replace(/[ \t\f\v\r]+/g, " ").trim())
    .filter((line, i, lines) => line !== "" || (i > 0 && lines[i - 1] !== ""))
    .join("\n")
    .trim();
}
