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

/** The most characters of one page the model sees. A ceiling on context, and so on cost. */
export const MAX_PAGE_CHARS = 30_000;
/** The most bytes read from one response, before conversion to text. */
const MAX_BODY_BYTES = 3_000_000;
const MAX_REDIRECTS = 3;
const TIMEOUT_MS = 20_000;

export type FetchOutcome =
  | { ok: true; url: string; source: Source; text: string; truncated: boolean }
  | {
      ok: false;
      error: "blocked" | "too_many_redirects" | "http_error" | "not_text" | "unreachable";
      /** A short fixed description for the model and the coverage report. Never page text. */
      detail: string;
    };

export async function fetchPage(
  address: string,
  fetcher: Fetcher = fetch,
  sources: readonly Source[] = SOURCES,
): Promise<FetchOutcome> {
  let current = address;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const check = checkFetch(current, sources);
    if (!check.allowed) {
      return {
        ok: false,
        error: "blocked",
        detail: hop === 0 ? `refused: ${check.reason}` : `redirected off the allowlist (${check.reason})`,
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
    const readable = /html|xml/.test(type) ? toText(raw, check.url) : raw;
    const truncated = readable.length > MAX_PAGE_CHARS;
    return {
      ok: true,
      url: check.url,
      source: check.source,
      text: truncated ? readable.slice(0, MAX_PAGE_CHARS) : readable,
      truncated,
    };
  }
  return { ok: false, error: "too_many_redirects", detail: `more than ${MAX_REDIRECTS} redirects` };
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
      .replace(/<a\b[^>]*?\bhref\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a\s*>/gi, (_m, href: string, label: string) => {
        const target = absolute(href);
        return target ? `${label} [${target}]` : label;
      })
      .replace(/<link\b[^>]*?\bhref\s*=\s*["']([^"']+)["'][^>]*\/?>/gi, (_m, href: string) => ` ${absolute(href)} `)
      .replace(/<\/(p|div|li|h[1-6]|tr|item|entry|title|br|section|article|pubdate|updated|published)\s*>|<br\s*\/?>/gi, "\n")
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
