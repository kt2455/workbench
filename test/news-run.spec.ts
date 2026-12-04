import { describe, expect, it } from "vitest";
import type { Fetcher } from "../src/news/fetch-page";
import { lastWeek, parseWindow, placeInWindow, runBrief, summarise } from "../src/news/run";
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
