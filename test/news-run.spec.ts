import { describe, expect, it } from "vitest";
import { ITEM_END, MAX_FEED_CHARS, MAX_PAGE_CHARS, type Fetcher } from "../src/news/fetch-page";
import { CONTINUED, DEFAULT_INTERESTS, lastWeek, parseWindow, placeInWindow, runBrief, splitForExtraction, summarise } from "../src/news/run";
import type { AgentSettings } from "../src/news/settings";
import type { Source } from "../src/news/sources";
import { collectIntoBatches, type AgentTurnRequest, type AgentTurnResult, type ModelRequest, type ModelResult, type ToolCaller, type ToolRequest, type ToolResult } from "../src/provider";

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
  verifyModel: "verify-model",
  verifyPrices: { input: 0.1, output: 0.5, cacheWrite: 0.125, cacheRead: 0.01 },
  runSpendCapUsd: 1.5,
  extractReserveUsd: 0.3,
  verifyReserveUsd: 0,
  draftModel: "draft-model",
  draftPrices: { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.1 },
  draftReserveUsd: 0,
  maxModelCalls: 10,
  maxOutputTokens: 4000,
  // One call at a time, at the normal price. The batch tests below switch this on.
  splitByGroup: false,
  minReaderShareUsd: 0,
  useBatches: false,
  batchPriceFactor: 0.5,
  batchPollSeconds: 30,
  batchMaxWaitMinutes: 60,
  batchStopAfterMinutes: 120,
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

const isRetry = (r: ToolRequest) => r.user.includes("<previous_attempt>") || r.user.includes("Your previous reply could not be used");

/** Every claim in a verifier request is supported, unless `verdict` says otherwise. */
function supportAll(request: ToolRequest, verdict?: (line: string, id: number) => Record<string, unknown> | undefined): ToolResult {
  const block = request.user.slice(request.user.lastIndexOf("<claims>"));
  const lines = block.split("\n").filter((l) => /^\d+\. /.test(l));
  return {
    ok: true,
    inputTokens: 800,
    outputTokens: 100,
    input: {
      verdicts: lines.map((line, i) =>
        verdict?.(line, i + 1) ?? { claim_id: i + 1, verdict: "supported", reason: "The page says so.", detected_pattern: null },
      ),
    },
  };
}

/**
 * The stand-in for every forced tool call: the extractor returns canned claims
 * for each page, a retry returns nothing unless overridden (the model leaves
 * out what it cannot fix), and the verifier supports everything unless told
 * otherwise. Requests are kept apart by kind.
 */
function extractModel(
  overrides: Record<string, ToolResult> = {},
  more: { retry?: (r: ToolRequest) => ToolResult | undefined; verify?: (r: ToolRequest) => ToolResult } = {},
) {
  const requests: ToolRequest[] = [];
  const retries: ToolRequest[] = [];
  const verifies: ToolRequest[] = [];
  const caller = async (request: ToolRequest): Promise<ToolResult> => {
    if (request.tool.name === "record_verdicts") {
      verifies.push(request);
      return more.verify ? more.verify(request) : supportAll(request);
    }
    if (isRetry(request)) {
      retries.push(request);
      const custom = more.retry?.(request);
      if (custom) return custom;
      for (const [marker, result] of Object.entries(overrides)) if (request.user.includes(marker)) return result;
      return { ok: true, inputTokens: 500, outputTokens: 50, input: { claims: [] } };
    }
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
  return { caller, requests, retries, verifies };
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
    // The made-up excerpt went back once; the stand-in left it out, as a model should when the page lacks it.
    expect(extract.retries).toHaveLength(1);
    expect(run.rejectedByReason).toEqual({ dropped_on_retry: 1 });
    expect(run.sourcesNotRead).toEqual(["quiet-co"]);
    expect(run.extractionGaps).toEqual([]);
    // Only the in-window claim is verified; the others carry no verdict.
    expect(extract.verifies.map((r) => r.model)).toEqual(["verify-model"]);
    expect(run.claims.map((c) => c.verification?.verdict ?? null)).toEqual(["supported", null, null]);
    expect(run.verdicts).toEqual({ supported: 1, overstated: 0, wrong_date: 0, not_supported: 0, unverified: 0 });
    expect(run.forKyle).toEqual({ rejected: [], unverified: [] });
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
    // Loop: 2 × (3000 × $2 + 200 × $10) per million = $0.016. Extraction: (3500 × $0.1 + 450 × $0.5) per million
    // = $0.000575, with the Acme retry. Verifier: one call, (800 × $0.1 + 100 × $0.5) per million = $0.00013.
    expect(run.agent.spentUsd).toBeCloseTo(0.016);
    expect(run.extractSpentUsd).toBeCloseTo(0.000575, 6);
    expect(run.verifySpentUsd).toBeCloseTo(0.00013, 6);
    expect(run.totalSpentUsd).toBeCloseTo(0.016705, 6);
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

describe("extractor retries (CCA-19)", () => {
  const run = (extract: ReturnType<typeof extractModel>, settings: Partial<AgentSettings> = {}) =>
    runBrief({ turnCaller: loopModel().caller, toolCaller: extract.caller, settings: { ...SETTINGS, ...settings }, window: WINDOW, fetcher: web, sources: SOURCES });
  const fixed = { claim: "Acme dark mode arrived.", excerpt: "Added: Acme dark mode.", published_date: "2026-11-30", category: "release", other_detail: null };

  it("sends a fixable failure back once, with the page, the failed output and the exact error", async () => {
    const extract = extractModel();
    await run(extract);
    expect(extract.retries).toHaveLength(1);
    const [retry] = extract.retries;
    expect(retry.user.startsWith(`<source>\n${ACME}\n</source>`)).toBe(true);
    expect(retry.user).toContain("<previous_attempt>\n1. Problem: the excerpt does not appear word for word in the source.");
    expect(retry.user).toContain('"excerpt":"Acme never said this anywhere"');
    expect(retry.user).toContain("If the source does not support a claim, leave that claim out.");
    // Only the failed claim goes back, not the ones that passed.
    expect(retry.user).not.toContain("Acme exports reach 500 rows.");
    expect(retry.system).toBe(extract.requests[0].system);
  });

  it("keeps a claim the retry fixed, and logs both tries", async () => {
    const extract = extractModel({}, { retry: () => ({ ok: true, inputTokens: 500, outputTokens: 50, input: { claims: [fixed] } }) });
    const result = await run(extract);
    expect(result.claims.map((c) => c.claim)).toContain("Acme dark mode arrived.");
    expect(result.rejectedByReason).toEqual({});
    expect(result.extractionRetries).toMatchObject({ calls: 1, claimsSentBack: 1, claimsFixed: 1, claimsStillRejected: 0, claimsDropped: 0 });
    expect(result.pages[0].parts[0]).toMatchObject({ retry: "claims", claims: 3 });
    expect(result.pages[0].parts[0].rejected).toEqual([expect.objectContaining({ reason: "excerpt_not_in_source" })]);
  });

  it("does not add a fixed claim twice", async () => {
    const again = { claim: "Acme exports reach 500 rows.", excerpt: "Added: Acme exports now reach 500 rows.", published_date: "2026-11-30", category: "release", other_detail: null };
    const extract = extractModel({}, { retry: () => ({ ok: true, inputTokens: 500, outputTokens: 50, input: { claims: [again] } }) });
    const result = await run(extract);
    expect(result.claims.filter((c) => c.claim === again.claim)).toHaveLength(1);
    expect(result.extractionRetries).toMatchObject({ claimsFixed: 0, claimsDropped: 1 });
  });

  it("marks what the retry still got wrong, and does not try a third time", async () => {
    const bad = { ...fixed, excerpt: "still not on the page at all" };
    const extract = extractModel({}, { retry: () => ({ ok: true, inputTokens: 500, outputTokens: 50, input: { claims: [bad] } }) });
    const result = await run(extract);
    expect(extract.retries).toHaveLength(1);
    expect(result.rejectedByReason).toEqual({ excerpt_not_in_source: 1 });
    expect(result.pages[0].parts[0].rejected.map((r) => [r.reason, r.retried ?? false])).toEqual([
      ["excerpt_not_in_source", false],
      ["excerpt_not_in_source", true],
    ]);
    expect(result.extractionRetries).toMatchObject({ claimsStillRejected: 1, claimsDropped: 0 });
  });

  it("keeps the first try's rejections when the retry call fails", async () => {
    const extract = extractModel({}, { retry: () => ({ ok: false, reason: "truncated", inputTokens: 500, outputTokens: 8000 }) });
    const result = await run(extract);
    expect(result.rejectedByReason).toEqual({ excerpt_not_in_source: 1 });
    expect(result.extractionRetries).toMatchObject({ calls: 1, claimsStillRejected: 1 });
    expect(result.pages[0].parts[0]).toMatchObject({ retry: "claims", retryGap: "truncated" });
    expect(result.extractionGaps).toEqual([]);
  });

  it("keeps only as many retried claims as were sent back, and counts the rest", async () => {
    const extra = { ...fixed, claim: "Acme also did something new.", excerpt: "Added: Acme exports now reach 500 rows." };
    const extract = extractModel({}, { retry: () => ({ ok: true, inputTokens: 500, outputTokens: 50, input: { claims: [fixed, extra] } }) });
    const result = await run(extract);
    expect(result.claims.map((c) => c.claim)).not.toContain(extra.claim);
    expect(result.extractionRetries).toMatchObject({ claimsFixed: 1, extraClaimsIgnored: 1 });
  });

  it("does not retry a page that simply had too many claims", async () => {
    const many = Array.from({ length: 41 }, (_, i) => ({ ...fixed, claim: `Acme claim ${i}.` }));
    const extract = extractModel({ Changelog: { ok: true, inputTokens: 2000, outputTokens: 300, input: { claims: many } } });
    const result = await run(extract);
    expect(result.rejectedByReason).toEqual({ over_limit: 1 });
    expect(extract.retries.filter((r) => r.user.includes("Changelog"))).toHaveLength(0);
  });

  it("retries a whole reply that did not use the form, once", async () => {
    let first = true;
    const extract = extractModel(
      {},
      {
        retry: (r) => (r.user.includes("Notes") ? { ok: true, inputTokens: 500, outputTokens: 50, input: { claims: [] } } : undefined),
      },
    );
    const caller = extract.caller;
    const wrapped = async (r: ToolRequest): Promise<ToolResult> => {
      if (r.tool.name === "record_claims" && r.user.includes("Notes") && first) {
        first = false;
        extract.requests.push(r);
        return { ok: false, reason: "no_tool_call", inputTokens: 1000, outputTokens: 50 };
      }
      return caller(r);
    };
    const result = await runBrief({ turnCaller: loopModel().caller, toolCaller: wrapped, settings: SETTINGS, window: WINDOW, fetcher: web, sources: SOURCES });
    const punditRetry = extract.retries.find((r) => r.user.includes("Notes"));
    expect(punditRetry?.user).toContain("Your previous reply could not be used");
    expect(result.extractionGaps).toEqual([]);
    expect(result.pages[1].parts[0]).toMatchObject({ retry: "call", gap: null });
    expect(result.extractionRetries).toMatchObject({ wholeReplies: 1, wholeRepliesFixed: 1 });
  });

  it("does not retry a reply cut off at its length limit, or a refusal", async () => {
    for (const failure of [
      { ok: false, reason: "truncated", inputTokens: 1000, outputTokens: 8000 },
      { ok: false, reason: "refused", inputTokens: 1000, outputTokens: 5 },
    ] as ToolResult[]) {
      const extract = extractModel({ Notes: failure });
      const result = await run(extract);
      expect(extract.retries.filter((r) => r.user.includes("Notes"))).toHaveLength(0);
      expect(result.extractionGaps.map((g) => g.sourceId)).toEqual(["pundit"]);
    }
  });

  it("skips a retry that could pass extraction's share of the cap", async () => {
    // The loop spends $0.016. A page's worst case is about $0.006, so the Acme page fits under $0.022.
    // It then costs $0.0035, and a retry's worst case (about $0.0045) would pass the cap: no retry.
    const claims = [
      { claim: "Acme exports reach 500 rows.", excerpt: "Added: Acme exports now reach 500 rows.", published_date: "2026-11-30", category: "release", other_detail: null },
      { claim: "Acme invented this.", excerpt: "Acme never said this anywhere", published_date: null, category: "release", other_detail: null },
    ];
    const extract = extractModel({ Changelog: { ok: true, inputTokens: 20_000, outputTokens: 3000, input: { claims } } });
    const result = await run(extract, { runSpendCapUsd: 0.022, extractReserveUsd: 0, maxOutputTokens: 100 });
    expect(extract.requests).toHaveLength(1);
    expect(extract.retries).toHaveLength(0);
    expect(result.pages[0].parts[0].retry).toBeNull();
    // The first try's rejection stands.
    expect(result.rejectedByReason).toEqual({ excerpt_not_in_source: 1 });
    expect(result.totalSpentUsd).toBeLessThanOrEqual(0.022);
  });
});

describe("the verifier (CCA-19)", () => {
  const run = (extract: ReturnType<typeof extractModel>, settings: Partial<AgentSettings> = {}) =>
    runBrief({ turnCaller: loopModel().caller, toolCaller: extract.caller, settings: { ...SETTINGS, ...settings }, window: WINDOW, fetcher: web, sources: SOURCES });
  const twoInWindow: ToolResult = {
    ok: true,
    inputTokens: 2000,
    outputTokens: 300,
    input: {
      claims: [
        { claim: "Acme exports reach 500 rows.", excerpt: "Added: Acme exports now reach 500 rows.", published_date: "2026-11-30", category: "release", other_detail: null },
        { claim: "Acme added dark mode this week.", excerpt: "Added: Acme dark mode.", published_date: "2026-11-30", category: "release", other_detail: null },
      ],
    },
  };

  it("checks all of a part's in-window claims in one call, against that part", async () => {
    const extract = extractModel({ Changelog: twoInWindow });
    await run(extract);
    expect(extract.verifies).toHaveLength(1);
    expect(extract.verifies[0].user).toContain(`<source>\n${ACME}\n</source>`);
    expect(extract.verifies[0].user).toContain("1. Acme exports reach 500 rows.");
    expect(extract.verifies[0].user).toContain("2. Acme added dark mode this week.");
    // Claims outside the window and undated claims are not sent.
    expect(extract.verifies[0].user).not.toContain("Acme says exports");
  });

  it("sends a rejected claim to Kyle with its reason and pattern, and never asks again", async () => {
    const extract = extractModel(
      { Changelog: twoInWindow },
      {
        verify: (r) =>
          supportAll(r, (_line, id) =>
            id === 2 ? { claim_id: 2, verdict: "wrong_date", reason: "The page dates dark mode 2026-10-01.", detected_pattern: "wrong_date" } : undefined,
          ),
      },
    );
    const result = await run(extract);
    expect(extract.verifies).toHaveLength(1);
    expect(result.claims[1].verification).toEqual({ verdict: "wrong_date", reason: "The page dates dark mode 2026-10-01.", detected_pattern: "wrong_date" });
    expect(result.forKyle).toEqual({ rejected: [1], unverified: [] });
    expect(result.verdicts).toMatchObject({ supported: 1, wrong_date: 1 });
    expect(result.rejectedByPattern).toEqual({ wrong_date: 1 });
  });

  it("retries an outage once, then marks the claims unverified", async () => {
    let outages = 1;
    const once = extractModel({ Changelog: twoInWindow }, { verify: (r) => (outages-- > 0 ? { ok: false, reason: "unavailable" } : supportAll(r)) });
    const recovered = await run(once);
    expect(once.verifies).toHaveLength(2);
    expect(recovered.verdicts).toMatchObject({ supported: 2, unverified: 0 });

    const down = extractModel({ Changelog: twoInWindow }, { verify: () => ({ ok: false, reason: "unavailable" }) });
    const result = await run(down);
    expect(down.verifies).toHaveLength(2);
    expect(result.forKyle).toEqual({ rejected: [], unverified: [0, 1] });
    expect(result.pages[0].parts[0].verifyGap).toBe("unavailable");
  });

  it("does not retry any other verifier failure", async () => {
    const extract = extractModel({ Changelog: twoInWindow }, { verify: () => ({ ok: true, inputTokens: 800, outputTokens: 10, input: {} }) });
    const result = await run(extract);
    expect(extract.verifies).toHaveLength(1);
    expect(result.pages[0].parts[0].verifyGap).toBe("malformed");
    expect(result.verdicts.unverified).toBe(2);
  });

  it("counts verdicts it could not use", async () => {
    const extract = extractModel(
      { Changelog: twoInWindow },
      { verify: (r) => { const res = supportAll(r); if (res.ok) (res.input as { verdicts: unknown[] }).verdicts.push({ claim_id: 9, verdict: "supported", reason: "x", detected_pattern: null }); return res; } },
    );
    const result = await run(extract);
    expect(result.verifierProblems).toBe(1);
    expect(result.verdicts.supported).toBe(2);
  });

  it("marks claims unverified, never supported, when the check could pass the cap", async () => {
    // Both pages fit under $0.0224 (worst case about $0.006 each after the loop's $0.016), but the
    // feed then costs $0.004, which leaves less than a verifier call's worst case (about $0.0034).
    const extract = extractModel({ Changelog: twoInWindow, Notes: { ok: true, inputTokens: 30_000, outputTokens: 2000, input: { claims: [] } } });
    const result = await run(extract, { runSpendCapUsd: 0.0224, extractReserveUsd: 0, maxOutputTokens: 100 });
    expect(extract.requests).toHaveLength(2);
    expect(extract.verifies).toHaveLength(0);
    expect(result.forKyle.unverified).toEqual([0, 1]);
    expect(result.pages[0].parts[0].verifyGap).toBe("skipped_at_spend_cap");
    expect(result.claims[0].verification?.reason).toContain("spend cap");
    expect(result.totalSpentUsd).toBeLessThanOrEqual(0.0224);
  });

  it("keeps the verifier's reserve out of the loop and extraction", async () => {
    const loop = loopModel();
    // Cap $0.8 = extraction $0.3 + verifier $0.5: the loop gets nothing.
    const result = await runBrief({
      turnCaller: loop.caller,
      toolCaller: extractModel().caller,
      settings: { ...SETTINGS, runSpendCapUsd: 0.8, verifyReserveUsd: 0.5 },
      window: WINDOW,
      fetcher: web,
      sources: SOURCES,
    });
    expect(loop.requests).toHaveLength(0);
    expect(result.agent.outcome).toBe("stopped_at_spend_cap");

    // With the loop's spend fixed, a verifier reserve that leaves extraction too little skips extraction.
    const extract = extractModel();
    const skipped = await runBrief({
      turnCaller: loopModel().caller,
      toolCaller: extract.caller,
      settings: { ...SETTINGS, runSpendCapUsd: 0.518, extractReserveUsd: 0, verifyReserveUsd: 0.5, maxOutputTokens: 100 },
      window: WINDOW,
      fetcher: web,
      sources: SOURCES,
    });
    expect(extract.requests).toHaveLength(0);
    expect(skipped.extractionGaps.map((g) => g.reason)).toEqual(["skipped_at_spend_cap", "skipped_at_spend_cap"]);
  });
});

describe("the front page (drafter)", () => {
  const twoInWindow: ToolResult = {
    ok: true,
    inputTokens: 2000,
    outputTokens: 300,
    input: {
      claims: [
        { claim: "Acme exports reach 500 rows.", excerpt: "Added: Acme exports now reach 500 rows.", published_date: "2026-11-30", category: "release", other_detail: null },
        { claim: "Acme added dark mode this week.", excerpt: "Added: Acme dark mode.", published_date: "2026-11-30", category: "release", other_detail: null },
        { claim: "Acme dark mode is old news.", excerpt: "Added: Acme dark mode.", published_date: "2026-10-01", category: "release", other_detail: null },
      ],
    },
  };
  const rejectSecond = (r: ToolRequest) =>
    supportAll(r, (_line, id) =>
      id === 2 ? { claim_id: 2, verdict: "overstated", reason: "The page gives no date for dark mode.", detected_pattern: "other" } : undefined,
    );
  function drafter(reply: ModelResult) {
    const requests: ModelRequest[] = [];
    return {
      requests,
      caller: async (request: ModelRequest): Promise<ModelResult> => {
        requests.push(request);
        return reply;
      },
    };
  }
  const page = (value: unknown): ModelResult => ({ ok: true, text: JSON.stringify(value), inputTokens: 5000, outputTokens: 1000 });
  const run = (extract: ReturnType<typeof extractModel>, draft?: ReturnType<typeof drafter>, settings: Partial<AgentSettings> = {}, interests?: string) =>
    runBrief({
      turnCaller: loopModel().caller,
      toolCaller: extract.caller,
      modelCaller: draft?.caller,
      interests,
      settings: { ...SETTINGS, ...settings },
      window: WINDOW,
      fetcher: web,
      sources: SOURCES,
    });

  it("shows the drafter only supported claims from this week, and the caught ones apart", async () => {
    const draft = drafter(page({ top_stories: [], marketing_vs_reality: [], worth_a_skim: [], disagreements: [] }));
    await run(extractModel({ Changelog: twoInWindow }, { verify: rejectSecond }), draft, {}, "Acme news.");
    expect(draft.requests).toHaveLength(1);
    const { user, model } = draft.requests[0];
    expect(model).toBe("draft-model");
    expect(user).toContain("<interests>\nAcme news.\n</interests>");
    const claimsBlock = user.slice(user.indexOf("<claims>"), user.indexOf("</claims>"));
    expect(claimsBlock).toContain("1 | 2026-11-30 | announced | Acme changelog | Acme exports reach 500 rows.");
    // Rejected, outside the window and undated claims are not among the checked claims.
    expect(claimsBlock).not.toMatch(/this week|old news|Acme says/);
    expect(user.slice(user.indexOf("<caught>"))).toContain("1 | overstated (other) | Acme changelog | claimed: Acme added dark mode this week.");
  });

  it("keeps the checked front page, cited by position in the claim list", async () => {
    const draft = drafter(
      page({
        top_stories: [{ headline: "Acme exports grow", what_happened: "Exports grew.", so_what: "Bigger exports.", writing_prompt: "Why exports?", interest: "Acme", claim_ids: [1, 7] }],
        marketing_vs_reality: [{ caught_id: 1, why_it_matters: "Dates matter." }],
        worth_a_skim: [],
        disagreements: [],
      }),
    );
    const result = await run(extractModel({ Changelog: twoInWindow }, { verify: rejectSecond }), draft);
    expect(result.draft).toEqual({
      topStories: [{ headline: "Acme exports grow", whatHappened: "Exports grew.", soWhat: "Bigger exports.", writingPrompt: "Why exports?", interest: "Acme", claims: [0] }],
      marketingVsReality: [{ claim: 1, whyItMatters: "Dates matter." }],
      worthASkim: [],
      disagreements: [],
    });
    expect(result.draftChecks).toEqual({ badCitations: 1, itemsDropped: 0, claimsLeftOut: 0 });
    expect(result.draftGap).toBeNull();
    // 5000 × $2 + 1000 × $10 per million = $0.02.
    expect(result.draftSpentUsd).toBeCloseTo(0.02, 6);
    expect(summarise(result)).toContain("Front page: 1 top stories, 1 marketing vs. reality, 0 to skim, 0 disagreements; citations dropped 1, items dropped 0");
  });

  it("uses a general reader when no interests are given", async () => {
    const draft = drafter(page({ top_stories: [], marketing_vs_reality: [], worth_a_skim: [], disagreements: [] }));
    await run(extractModel({ Changelog: twoInWindow }), draft, {}, "  ");
    expect(draft.requests[0].user).toContain(`<interests>\n${DEFAULT_INTERESTS}\n</interests>`);
  });

  it("writes no front page without a caller, or when nothing was checked", async () => {
    expect((await run(extractModel({ Changelog: twoInWindow }))).draftGap).toBe("no_caller");
    const draft = drafter(page({}));
    const none = await run(extractModel({ Changelog: twoInWindow }, { verify: () => ({ ok: false, reason: "unavailable" }) }), draft);
    expect(draft.requests).toHaveLength(0);
    expect(none.draftGap).toBe("no_checked_claims");
    expect(none.draft).toBeNull();
  });

  it("records a failed front page and keeps the rest of the run", async () => {
    const result = await run(extractModel({ Changelog: twoInWindow }), drafter({ ok: false, reason: "truncated", inputTokens: 5000, outputTokens: 12_000 }));
    expect(result.draft).toBeNull();
    expect(result.draftGap).toBe("truncated");
    expect(result.claims.length).toBeGreaterThan(0);
    expect(result.draftSpentUsd).toBeCloseTo(0.13, 6);
  });

  it("skips the front page when its worst case could pass the cap", async () => {
    // The loop spends $0.016 and the rest well under a cent each; the front page's worst case is about $0.125.
    const draft = drafter(page({}));
    const result = await run(extractModel({ Changelog: twoInWindow }), draft, { runSpendCapUsd: 0.1, extractReserveUsd: 0, maxOutputTokens: 100 });
    expect(draft.requests).toHaveLength(0);
    expect(result.draftGap).toBe("skipped_at_spend_cap");
    expect(result.verdicts.supported).toBeGreaterThan(0);
    expect(result.totalSpentUsd).toBeLessThanOrEqual(0.1);
  });

  it("keeps the drafter's reserve out of the loop, extraction and verifier", async () => {
    const loop = loopModel();
    const result = await runBrief({
      turnCaller: loop.caller,
      toolCaller: extractModel().caller,
      settings: { ...SETTINGS, runSpendCapUsd: 0.8, draftReserveUsd: 0.5 },
      window: WINDOW,
      fetcher: web,
      sources: SOURCES,
    });
    expect(loop.requests).toHaveLength(0);
    expect(result.agent.outcome).toBe("stopped_at_spend_cap");

    // A reserve that leaves the verifier too little: claims are unverified, never supported.
    // The feed costs $0.004, which leaves less than a verifier call's worst case (about $0.0034) under $0.0225.
    const extract = extractModel({ Changelog: twoInWindow, Notes: { ok: true, inputTokens: 30_000, outputTokens: 2000, input: { claims: [] } } });
    const checked = await run(extract, undefined, { runSpendCapUsd: 0.5225, extractReserveUsd: 0, draftReserveUsd: 0.5, maxOutputTokens: 100 });
    expect(extract.verifies).toHaveLength(0);
    expect(checked.verdicts.unverified).toBe(2);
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
    // First tries only: each part's made-up claim fails its check and is sent back once, separately.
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
    expect(text).toContain("Claims set aside: dropped_on_retry 1");
    expect(text).toContain("Verifier: 1 supported, 0 overstated, 0 wrong date, 0 not supported, 0 unverified; unusable verdicts 0");
    expect(text).toContain("For Kyle: 0 rejected, 0 unverified");
    expect(text).not.toMatch(/Acme|500 rows|acme-log: read|The page says so/);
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

describe("batches (CCA-20)", () => {
  const BATCHED = { ...SETTINGS, useBatches: true };

  /**
   * Wraps the stand-in in the real batch collector. Each batch is recorded by
   * its ids, and answered in reverse order, as the service may do.
   */
  function batched(inner: ToolCaller, drop: (id: string) => boolean = () => false) {
    const batches: string[][] = [];
    const caller = collectIntoBatches(async (entries) => {
      batches.push(entries.map((e) => e.id));
      const out = new Map<string, ToolResult>();
      for (const e of [...entries].reverse()) if (!drop(e.id)) out.set(e.id, await inner(e.request));
      return out;
    });
    return { caller, batches };
  }
  const run = (toolCaller: ToolCaller, settings: Partial<AgentSettings> = {}) =>
    runBrief({ turnCaller: loopModel().caller, toolCaller, settings: { ...BATCHED, ...settings }, window: WINDOW, fetcher: web, sources: SOURCES });

  it("sends every first extraction call in one batch, then the retries, then the checks", async () => {
    const b = batched(extractModel().caller);
    const result = await run(b.caller);
    expect(b.batches).toEqual([["extract-p0-0", "extract-p1-0"], ["retry-p0-0"], ["verify-p0-0"]]);
    // The same claims, in page order, as without batches, although the answers came back reversed.
    expect(result.claims.map((c) => [c.source_id, c.window])).toEqual([
      ["acme-log", "in_window"],
      ["acme-log", "outside_window"],
      ["pundit", "undated"],
    ]);
    expect(result.claims[0].verification?.verdict).toBe("supported");
  });

  it("charges batched calls at the batch price, and the loop at the normal one", async () => {
    const result = await run(batched(extractModel().caller).caller);
    // Half of the unbatched figures in "adds up the loop and extraction spend".
    expect(result.agent.spentUsd).toBeCloseTo(0.016);
    expect(result.extractSpentUsd).toBeCloseTo(0.000575 / 2, 5);
    expect(result.verifySpentUsd).toBeCloseTo(0.00013 / 2, 5);
  });

  it("sends a call the batch did not answer once more, in the next batch", async () => {
    let dropped = false;
    const b = batched(extractModel().caller, (id) => {
      if (id !== "extract-p1-0" || dropped) return false;
      dropped = true;
      return true;
    });
    const result = await run(b.caller);
    expect(b.batches[1]).toEqual(expect.arrayContaining(["resend-p1-0", "retry-p0-0"]));
    expect(result.extractionRetries.resent).toBe(1);
    expect(result.extractionGaps).toEqual([]);
    expect(result.claims.some((c) => c.source_id === "pundit")).toBe(true);
  });

  it("records a gap when the second try gets no answer either", async () => {
    const result = await run(batched(extractModel().caller, (id) => id.endsWith("p1-0")).caller);
    expect(result.extractionGaps).toEqual([{ url: "https://pundit.example/feed", sourceId: "pundit", reason: "unavailable" }]);
    expect(result.extractionRetries.resent).toBe(1);
  });

  it("counts a possibly charged call at its worst case, and does not send it again", async () => {
    const inner = extractModel();
    const caller = collectIntoBatches(async (entries) => {
      const out = new Map<string, ToolResult>();
      for (const e of entries) {
        out.set(e.id, e.id === "extract-p1-0" ? { ok: false, reason: "unavailable", maybeCharged: true } : await inner.caller(e.request));
      }
      return out;
    });
    const result = await run(caller);
    expect(result.extractionRetries.resent).toBe(0);
    expect(result.extractionGaps).toEqual([{ url: "https://pundit.example/feed", sourceId: "pundit", reason: "unavailable" }]);
    // Far more than the answered calls cost: the unseen call counts at its worst case (about $0.003 at half price).
    expect(result.extractSpentUsd).toBeGreaterThan(0.0025);
  });

  it("does not ask the verifier twice when its first answer may have been charged", async () => {
    const inner = extractModel();
    const ids: string[] = [];
    const caller = collectIntoBatches(async (entries) => {
      const out = new Map<string, ToolResult>();
      for (const e of entries) {
        ids.push(e.id);
        out.set(e.id, e.id.startsWith("verify-") ? { ok: false, reason: "unavailable", maybeCharged: true } : await inner.caller(e.request));
      }
      return out;
    });
    const result = await run(caller);
    expect(ids.filter((id) => id.includes("verify"))).toEqual(["verify-p0-0"]);
    expect(result.claims[0].verification?.verdict).toBe("unverified");
    // Counted at its worst case at half price, far above a real verifier call's $0.000065.
    expect(result.verifySpentUsd).toBeGreaterThan(0.001);
  });

  it("books each call's worst case, so calls out at once cannot pass the cap together, then tries what was skipped again", async () => {
    // The loop spends $0.016. One batched page's worst case is about $0.003, so $0.0205 leaves room for one at a
    // time, not two at once. Once the first page's real cost (far lower) is in, the second fits in a later round.
    const inner = extractModel();
    const b = batched(inner.caller);
    const result = await run(b.caller, { runSpendCapUsd: 0.0205, extractReserveUsd: 0, maxOutputTokens: 100 });
    expect(b.batches.slice(0, 3)).toEqual([["extract-p0-0"], ["retry-p0-0"], ["extract-p1-0"]]);
    expect(result.pages.map((p) => p.parts[0].gap)).toEqual([null, null]);
    expect(result.extractionGaps).toEqual([]);
    expect(result.totalSpentUsd).toBeLessThanOrEqual(0.0205);
  });

  it("checks claims in a later round when two checks did not fit at once", async () => {
    // The pundit page gets a dated, in-window claim, so there are two parts to check.
    const inner = extractModel({
      Notes: {
        ok: true,
        inputTokens: 1000,
        outputTokens: 100,
        input: {
          claims: [{ claim: "Acme says exports reach 500 rows.", excerpt: "Acme says its exports now reach 500 rows.", published_date: "2026-11-30", category: "release", other_detail: null }],
        },
      },
    });
    const b = batched(inner.caller);
    // After the loop ($0.016) and extraction, $0.0195 leaves about $0.0032: room for one batched check's
    // worst case (about $0.0018), not two at once.
    const result = await run(b.caller, { runSpendCapUsd: 0.0195, extractReserveUsd: 0, maxOutputTokens: 100 });
    const verifyBatches = b.batches.filter((batch) => batch.some((id) => id.startsWith("verify-")));
    expect(verifyBatches).toEqual([["verify-p0-0"], ["verify-p1-0"]]);
    expect(result.pages.map((p) => p.parts[0].verifyGap)).toEqual([null, null]);
    expect(result.claims.filter((c) => c.window === "in_window").map((c) => c.verification?.verdict)).toEqual(["supported", "supported"]);
    expect(result.totalSpentUsd).toBeLessThanOrEqual(0.0195);
  });

  it("stops trying again when a round gets nothing done", async () => {
    // $0.018 leaves the extractor $0.002, less than one page's worst case: every round skips both, so only one round runs.
    const inner = extractModel();
    const result = await run(batched(inner.caller).caller, { runSpendCapUsd: 0.018, extractReserveUsd: 0, maxOutputTokens: 100 });
    expect(inner.requests).toHaveLength(0);
    expect(result.extractionGaps.map((g) => g.reason)).toEqual(["skipped_at_spend_cap", "skipped_at_spend_cap"]);
  });
});
