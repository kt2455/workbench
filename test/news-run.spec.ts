import { describe, expect, it } from "vitest";
import { ITEM_END, MAX_FEED_CHARS, MAX_PAGE_CHARS, type Fetcher } from "../src/news/fetch-page";
import { CONTINUED, lastWeek, parseWindow, placeInWindow, runBrief, splitForExtraction, summarise } from "../src/news/run";
import type { AgentSettings } from "../src/news/settings";
import type { Source } from "../src/news/sources";
import type { AgentTurnRequest, AgentTurnResult, ToolRequest, ToolResult } from "../src/provider";

// Invented sources on reserved example domains. Nothing real is contacted.
const SOURCES: Source[] = [
  { id: "acme-log", name: "Acme changelog", group: "changelog", start: "https://acme.example/changelog", allow: ["https://acme.example/changelog"] },
  { id: "pundit", name: "Pundit notes", group: "commentary", start: "https://pundit.example/feed", allow: ["https://pundit.example/"] },
  { id: "quiet-co", name: "Quiet Co blog", group: "company", start: "https://quiet.example/feed", allow: ["https://quiet.example/"] },
];

const SETTINGS: AgentSettings = {
  loopModel: "loop-model",
  loopPrices: { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.1 },
  extractModel: "extract-model",
  extractPrices: { input: 0.1, output: 0.5, cacheWrite: 0.125, cacheRead: 0.01 },
  runSpendCapUsd: 1.5,
  extractReserveUsd: 0.3,
  maxModelCalls: 10,
  maxOutputTokens: 4000,
};

const WINDOW = { from: "2026-11-27", to: "2026-12-03" };

const ACME = "Changelog\n2026-11-30\nAdded: Acme exports now reach 500 rows.\n2026-10-01\nAdded: Acme dark mode.";
const PUNDIT = "Notes\nAcme says its exports now reach 500 rows. I doubt it matters.";

const web: Fetcher = async (url) => {
  const body = url === "https://acme.example/changelog" ? ACME : url === "https://pundit.example/feed" ? PUNDIT : null;
  if (body === null) throw new Error(`unexpected fetch of ${url}`);
  return new Response(body, { headers: { "content-type": "text/plain" } });
};

const usage = { inputTokens: 3000, outputTokens: 200, cacheWriteTokens: 0, cacheReadTokens: 0 };

/** The loop reads two of the three sources, then finishes. */
function loopModel() {
  const turns: AgentTurnResult[] = [
    {
      ok: true,
      stopReason: "tool_use",
      message: {
        role: "assistant",
        content: [
          { type: "tool_call", id: "a", name: "fetch_page", input: { url: "https://acme.example/changelog" } },
          { type: "tool_call", id: "b", name: "fetch_page", input: { url: "https://pundit.example/feed" } },
        ],
      },
      usage,
    },
    { ok: true, stopReason: "end_turn", message: { role: "assistant", content: [{ type: "text", text: "acme-log: read" }] }, usage },
  ];
  const requests: AgentTurnRequest[] = [];
  return {
    requests,
    caller: async (request: AgentTurnRequest) => {
      requests.push(request);
      const next = turns.shift();
      if (!next) throw new Error("too many loop calls");
      return next;
    },
  };
}

/** The extractor returns canned claims for each page. */
function extractModel(overrides: Record<string, ToolResult> = {}) {
  const requests: ToolRequest[] = [];
  const caller = async (request: ToolRequest): Promise<ToolResult> => {
    requests.push(request);
    for (const [marker, result] of Object.entries(overrides)) if (request.user.includes(marker)) return result;
    if (request.user.includes("Changelog")) {
      return {
        ok: true,
        inputTokens: 2000,
        outputTokens: 300,
        input: {
          claims: [
            { claim: "Acme exports reach 500 rows.", excerpt: "Added: Acme exports now reach 500 rows.", published_date: "2026-11-30", category: "release", other_detail: null },
            { claim: "Acme added dark mode.", excerpt: "Added: Acme dark mode.", published_date: "2026-10-01", category: "release", other_detail: null },
            { claim: "Acme invented this.", excerpt: "Acme never said this anywhere", published_date: null, category: "release", other_detail: null },
          ],
        },
      };
    }
    return {
      ok: true,
      inputTokens: 1000,
      outputTokens: 100,
      input: {
        claims: [{ claim: "Acme says exports reach 500 rows.", excerpt: "Acme says its exports now reach 500 rows.", published_date: null, category: "release", other_detail: null }],
      },
    };
  };
  return { caller, requests };
}

describe("runBrief", () => {
  it("runs the loop, then extracts claims from every page read", async () => {
    const loop = loopModel();
    const extract = extractModel();
    const run = await runBrief({ turnCaller: loop.caller, toolCaller: extract.caller, settings: SETTINGS, window: WINDOW, fetcher: web, sources: SOURCES });

    expect(run.agent).toMatchObject({ outcome: "finished", modelCalls: 2, pagesRead: 2, finalNote: "acme-log: read" });
    expect(extract.requests.map((r) => r.model)).toEqual(["extract-model", "extract-model"]);
    expect(run.claims.map((c) => [c.source_id, c.label, c.window])).toEqual([
      ["acme-log", "announced", "in_window"],
      ["acme-log", "announced", "outside_window"],
      ["pundit", "commentary", "undated"],
    ]);
    expect(run.claims[0].source_url).toBe("https://acme.example/changelog");
    expect(run.rejectedByReason).toEqual({ excerpt_not_in_source: 1 });
    expect(run.sourcesNotRead).toEqual(["quiet-co"]);
    expect(run.extractionGaps).toEqual([]);
  });

  it("keeps each page as extraction saw it, so a run can be checked by hand", async () => {
    const extract = extractModel({ Notes: { ok: false, reason: "no_tool_call", inputTokens: 1000, outputTokens: 50 } });
    const run = await runBrief({ turnCaller: loopModel().caller, toolCaller: extract.caller, settings: SETTINGS, window: WINDOW, fetcher: web, sources: SOURCES });
    expect(run.pages.map((p) => [p.sourceId, p.url, p.truncated, p.parts.length])).toEqual([
      ["acme-log", "https://acme.example/changelog", false, 1],
      ["pundit", "https://pundit.example/feed", false, 1],
    ]);
    const [acme, pundit] = run.pages;
    expect(acme.parts[0]).toMatchObject({ text: ACME, gap: null, claims: 2 });
    expect(acme.parts[0].rejected).toEqual([expect.objectContaining({ reason: "excerpt_not_in_source" })]);
    expect(pundit.parts[0]).toMatchObject({ text: PUNDIT, gap: "no_tool_call", claims: 0, rejected: [] });
    // Each claim points back at its page and part.
    for (const claim of run.claims) expect(run.pages[claim.page].parts[claim.part].text).toContain(claim.excerpt);
  });

  it("adds up the loop and extraction spend", async () => {
    const run = await runBrief({ turnCaller: loopModel().caller, toolCaller: extractModel().caller, settings: SETTINGS, window: WINDOW, fetcher: web, sources: SOURCES });
    // Loop: 2 × (3000 × $2 + 200 × $10) per million = $0.016. Extraction: (3000 × $0.1 + 400 × $0.5) per million = $0.0005.
    expect(run.agent.spentUsd).toBeCloseTo(0.016);
    expect(run.extractSpentUsd).toBeCloseTo(0.0005);
    expect(run.totalSpentUsd).toBeCloseTo(0.0165);
  });

  it("keeps a reserve for extraction out of the loop's cap", async () => {
    const loop = loopModel();
    // A cap equal to the reserve leaves the loop nothing: no loop call is made.
    const run = await runBrief({
      turnCaller: loop.caller,
      toolCaller: extractModel().caller,
      settings: { ...SETTINGS, runSpendCapUsd: 0.3 },
      window: WINDOW,
      fetcher: web,
      sources: SOURCES,
    });
    expect(loop.requests).toHaveLength(0);
    expect(run.agent.outcome).toBe("stopped_at_spend_cap");
    expect(run.sourcesNotRead).toEqual(["acme-log", "pundit", "quiet-co"]);
  });

  it("skips extraction, and lists the page, when it could pass the cap", async () => {
    const extract = extractModel();
    // The loop spends $0.016; one page's worst case is about $0.0054. A cap of $0.018 leaves room for none.
    const run = await runBrief({
      turnCaller: loopModel().caller,
      toolCaller: extract.caller,
      settings: { ...SETTINGS, runSpendCapUsd: 0.018, extractReserveUsd: 0, maxOutputTokens: 100 },
      window: WINDOW,
      fetcher: web,
      sources: SOURCES,
    });
    expect(extract.requests).toHaveLength(0);
    expect(run.extractionGaps.map((g) => g.reason)).toEqual(["skipped_at_spend_cap", "skipped_at_spend_cap"]);
    expect(run.pages.flatMap((p) => p.parts.map((x) => x.gap))).toEqual(["skipped_at_spend_cap", "skipped_at_spend_cap"]);
    expect(run.agent.modelCalls).toBe(2);
    expect(run.totalSpentUsd).toBeLessThanOrEqual(0.018);
  });

  it("lists a page whose extraction failed, and keeps the others", async () => {
    const extract = extractModel({ Notes: { ok: false, reason: "no_tool_call", inputTokens: 1000, outputTokens: 50 } });
    const run = await runBrief({ turnCaller: loopModel().caller, toolCaller: extract.caller, settings: SETTINGS, window: WINDOW, fetcher: web, sources: SOURCES });
    expect(run.extractionGaps).toEqual([{ url: "https://pundit.example/feed", sourceId: "pundit", reason: "no_tool_call" }]);
    expect(run.claims.every((c) => c.source_id === "acme-log")).toBe(true);
  });
});

describe("long feeds", () => {
  const item = (i: number) =>
    `<item><title>Pundit note ${i}</title><pubDate>Mon, 30 Nov 2026 10:00:00 GMT</pubDate><description>${"z".repeat(1500)}</description></item>`;
  const feed = `<rss><channel>${Array.from({ length: 50 }, (_, i) => item(i)).join("")}</channel></rss>`;
  const feedWeb: Fetcher = async (url) => {
    if (url === "https://acme.example/changelog") return new Response(ACME, { headers: { "content-type": "text/plain" } });
    if (url === "https://pundit.example/feed") return new Response(feed, { headers: { "content-type": "application/rss+xml" } });
    throw new Error(`unexpected fetch of ${url}`);
  };

  it("gives a feed more room than a page, and extracts it in page-sized parts", async () => {
    const extract = extractModel();
    const run = await runBrief({ turnCaller: loopModel().caller, toolCaller: extract.caller, settings: SETTINGS, window: WINDOW, fetcher: feedWeb, sources: SOURCES });
    const punditCalls = extract.requests.filter((r) => r.user.includes("Pundit note"));
    // About 77,000 characters of feed: more than one page, less than the feed ceiling.
    expect(punditCalls.length).toBe(3);
    for (const r of punditCalls) expect(r.user.length).toBeLessThan(MAX_PAGE_CHARS + 5000);
    // Every item reached extraction once, whole: its title, date and text in the same part.
    for (let i = 0; i < 50; i += 1) {
      const whole = `Pundit note ${i}\n2026-11-30\n${"z".repeat(1500)}`;
      expect(punditCalls.filter((r) => r.user.includes(whole)).length, `item ${i}`).toBe(1);
    }
    expect(run.extractionGaps).toEqual([]);
  });

  it("checks the spend cap before each part, not once per page", async () => {
    // Each feed part reports a costly call: 20,000 tokens in and 8,000 out, about $0.006.
    const extract = extractModel({ "Pundit note": { ok: true, inputTokens: 20_000, outputTokens: 8000, input: { claims: [] } } });
    // The long feed makes the loop stop at its cap after one call ($0.008). After the
    // Acme page and one feed part, the next part's worst case (about $0.006) would
    // pass $0.019, so the other two parts are skipped.
    const run = await runBrief({
      turnCaller: loopModel().caller,
      toolCaller: extract.caller,
      settings: { ...SETTINGS, runSpendCapUsd: 0.019, extractReserveUsd: 0, maxOutputTokens: 100 },
      window: WINDOW,
      fetcher: feedWeb,
      sources: SOURCES,
    });
    expect(extract.requests).toHaveLength(2);
    expect(run.extractionGaps).toEqual([
      { url: "https://pundit.example/feed", sourceId: "pundit", reason: "skipped_at_spend_cap" },
      { url: "https://pundit.example/feed", sourceId: "pundit", reason: "skipped_at_spend_cap" },
    ]);
    expect(run.agent.spentUsd).toBeCloseTo(0.008);
    expect(run.totalSpentUsd).toBeLessThanOrEqual(0.019);
  });

  const SEP = `\n\n${ITEM_END}\n\n`;

  it("cuts just after an item where it can, and carries nothing over then", () => {
    const item = (i: number) => `Title ${i}\n2026-12-01\n${"b".repeat(200)}`;
    const text = Array.from({ length: 10 }, (_, i) => item(i)).join(SEP);
    const parts = splitForExtraction(text, 700);
    for (const part of parts) {
      expect(part.length).toBeLessThanOrEqual(700);
      expect(part.startsWith("Title ")).toBe(true);
      expect(part).not.toContain(CONTINUED);
    }
    expect(parts.join("\n\n")).toBe(text);
  });

  it("finds an item end that sits right at the limit, at every limit", () => {
    const item = (i: number) => `Title ${i}\n2026-12-01\n${"b".repeat(200)}`;
    const text = Array.from({ length: 10 }, (_, i) => item(i)).join(SEP);
    for (let limit = 300; limit < 1200; limit += 1) {
      for (const part of splitForExtraction(text, limit)) {
        expect(part.startsWith("Title "), `limit ${limit}`).toBe(true);
        expect(part, `limit ${limit}`).not.toContain(CONTINUED);
      }
    }
  });

  /** A part without the lines carried over from the item it continues. */
  const own = (part: string) => {
    const at = part.indexOf(`\n${CONTINUED}\n`);
    return at < 0 ? part : part.slice(at + CONTINUED.length + 2);
  };

  it("splits at line breaks and loses nothing", () => {
    expect(splitForExtraction("short")).toEqual(["short"]);
    expect(splitForExtraction("")).toEqual([""]);
    const lines = Array.from({ length: 30 }, (_, i) => `line ${i} ${"q".repeat(90)}`);
    const parts = splitForExtraction(lines.join("\n"), 1000);
    for (const part of parts) expect(part.length).toBeLessThanOrEqual(1000);
    expect(parts.map(own).join("\n")).toBe(lines.join("\n"));
  });

  it("carries a long item's title and date into the parts that continue it", () => {
    const post = `A long post\nhttps://pundit.example/long\n2026-12-02\n${Array.from({ length: 40 }, (_, i) => `paragraph ${i} ${"p".repeat(80)}`).join("\n")}`;
    const parts = splitForExtraction(`Short item\n2026-12-01\nhello${SEP}${post}`, 1000);
    expect(parts.length).toBeGreaterThan(2);
    for (const part of parts.slice(2)) {
      expect(part.startsWith(`A long post\n2026-12-02\n${CONTINUED}\n`)).toBe(true);
    }
  });

  it("still carries the header when the cut falls at a blank line inside an item (run 6)", () => {
    // Release notes and posts have blank lines between paragraphs. Run 6 cut
    // at those, took them for item ends, and carried nothing: 82 undated claims.
    const release = `tag:example,2008:Repository/1/v2.0\n2026-12-03\n\nv2.0\n\n${Array.from({ length: 40 }, (_, i) => `Fixed thing ${i} ${"f".repeat(80)}`).join("\n\n")}`;
    const parts = splitForExtraction(`${release}${SEP}Next item\n2026-12-01\nshort`, 1000);
    expect(parts.length).toBeGreaterThan(2);
    const continuing = parts.slice(1).filter((p) => p.includes("Fixed thing"));
    expect(continuing.length).toBeGreaterThan(0);
    for (const part of continuing) {
      expect(part.startsWith(`tag:example,2008:Repository/1/v2.0\n2026-12-03\n${CONTINUED}\n`), part.slice(0, 80)).toBe(true);
    }
  });

  it("finds the date line even when it is not among the first three lines", () => {
    // Laid out like a Substack item: title, description lines, then the date.
    const item = `Field notes on agents\nA short summary\nof the post\nby its author\nhttps://pundit.example/p/notes\n2026-12-06\n${Array.from({ length: 40 }, (_, i) => `para ${i} ${"r".repeat(80)}`).join("\n")}`;
    const parts = splitForExtraction(item, 1000);
    expect(parts.length).toBeGreaterThan(1);
    for (const part of parts.slice(1)) expect(part.startsWith(`Field notes on agents\n2026-12-06\n${CONTINUED}\n`)).toBe(true);
  });

  it("hard-splits a single line longer than the limit, and still finishes", () => {
    const parts = splitForExtraction("x".repeat(2500), 1000);
    for (const part of parts) expect(part.length).toBeLessThanOrEqual(1000);
    expect(parts.map(own).join("")).toBe("x".repeat(2500));
    // Small limits still finish despite the carried lines.
    for (const limit of [200, 120, 100, 40]) {
      const text = `Title\n2026-12-01\n${"y\n".repeat(400)}`;
      const small = splitForExtraction(text, limit);
      for (const part of small) expect(part.length, `limit ${limit}`).toBeLessThanOrEqual(limit);
      const squash = (t: string) => t.replace(/\n+/g, "\n").replace(/\n$/, "");
      expect(squash(small.map(own).join("\n")), `limit ${limit}`).toBe(squash(text));
    }
  });

  it("has a feed ceiling above the page ceiling", () => {
    expect(MAX_FEED_CHARS).toBeGreaterThan(MAX_PAGE_CHARS);
  });
});

describe("summarise", () => {
  it("gives numbers only: no claim text, page text or agent note", async () => {
    const run = await runBrief({ turnCaller: loopModel().caller, toolCaller: extractModel().caller, settings: SETTINGS, window: WINDOW, fetcher: web, sources: SOURCES });
    const text = summarise(run);
    expect(text).toContain("Claims: 1 in the window, 1 undated, 1 outside it");
    expect(text).toContain("Sources not read: quiet-co");
    expect(text).toContain("excerpt_not_in_source 1");
    expect(text).not.toMatch(/Acme|500 rows|acme-log: read/);
  });
});

describe("dates", () => {
  it("covers the seven full days before today", () => {
    expect(lastWeek(new Date("2026-12-04T15:00:00Z"))).toEqual({ from: "2026-11-27", to: "2026-12-03" });
    expect(lastWeek(new Date("2026-03-02T00:30:00Z"))).toEqual({ from: "2026-02-23", to: "2026-03-01" });
  });

  it("reads the window settings: both blank, or two real dates in order", () => {
    const today = new Date("2026-12-04T15:00:00Z");
    expect(parseWindow("", "", today)).toEqual({ ok: true, window: { from: "2026-11-27", to: "2026-12-03" } });
    expect(parseWindow("2026-11-01", "2026-11-07", today)).toEqual({ ok: true, window: { from: "2026-11-01", to: "2026-11-07" } });
    expect(parseWindow("2026-11-07", "2026-11-07", today)).toMatchObject({ ok: true });
    for (const [from, to] of [["2026-11-07", "2026-11-01"], ["2026-11-01", ""], ["", "2026-11-01"], ["Nov 1", "2026-11-07"], ["2026-02-30", "2026-03-01"]]) {
      expect(parseWindow(from, to, today), `${from} to ${to}`).toEqual({ ok: false });
    }
  });

  it("places a claim inside, outside or undated", () => {
    expect(placeInWindow("2026-11-27", WINDOW)).toBe("in_window");
    expect(placeInWindow("2026-12-03", WINDOW)).toBe("in_window");
    expect(placeInWindow("2026-12-04", WINDOW)).toBe("outside_window");
    expect(placeInWindow(null, WINDOW)).toBe("undated");
  });
});
