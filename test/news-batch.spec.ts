import { afterEach, describe, expect, it, vi } from "vitest";
import { batchId, batchToolCaller, collectIntoBatches, type ToolRequest, type ToolResult } from "../src/provider";

afterEach(() => vi.restoreAllMocks());

const request = (id?: string): ToolRequest => ({
  id,
  model: "model-from-settings",
  system: "instructions",
  user: "<source>\npage\n</source>",
  maxOutputTokens: 8000,
  tool: { name: "record_claims", description: "d", inputSchema: { type: "object", additionalProperties: false } },
});

const answer = (n: number): ToolResult => ({ ok: true, input: { n }, inputTokens: n, outputTokens: 1 });

describe("batchId", () => {
  it("keeps a good id and cleans up anything the service would refuse", () => {
    expect(batchId("extract-p3-1", "x")).toBe("extract-p3-1");
    expect(batchId("a b/c", "x")).toBe("a-b-c");
    expect(batchId("", "call-1")).toBe("call-1");
    expect(batchId(undefined, "call-1")).toBe("call-1");
    expect(batchId("z".repeat(100), "x")).toHaveLength(56);
  });
});

describe("collectIntoBatches", () => {
  it("puts calls made in the same moment into one batch, and later calls into the next", async () => {
    const sent: string[][] = [];
    const caller = collectIntoBatches(async (entries) => {
      sent.push(entries.map((e) => e.id));
      return new Map(entries.map((e, i) => [e.id, answer(i)]));
    });
    const first = await Promise.all([caller(request("a")), caller(request("b"))]);
    const second = await caller(request("c"));
    expect(sent).toEqual([["a", "b"], ["c"]]);
    expect(first).toEqual([answer(0), answer(1)]);
    expect(second).toEqual(answer(0));
  });

  it("matches answers by id, whatever order they come back in", async () => {
    const caller = collectIntoBatches(async () => new Map([["b", answer(2)], ["a", answer(1)]]));
    expect(await Promise.all([caller(request("a")), caller(request("b"))])).toEqual([answer(1), answer(2)]);
  });

  it("gives a repeated id a number, so ids stay unique within a batch", async () => {
    const sent: string[][] = [];
    const caller = collectIntoBatches(async (entries) => {
      sent.push(entries.map((e) => e.id));
      return new Map();
    });
    await Promise.all([caller(request("a")), caller(request("a")), caller(request())]);
    expect(sent[0]).toHaveLength(3);
    expect(new Set(sent[0]).size).toBe(3);
  });

  it("reports unavailable for a call with no answer, or when the whole batch fails", async () => {
    const some = collectIntoBatches(async () => new Map([["a", answer(1)]]));
    expect(await Promise.all([some(request("a")), some(request("b"))])).toEqual([answer(1), { ok: false, reason: "unavailable" }]);
    const broken = collectIntoBatches(async () => {
      throw new Error("provider said something that must not be logged");
    });
    expect(await broken(request("a"))).toEqual({ ok: false, reason: "unavailable" });
  });
});

describe("batchToolCaller (the wall socket's batch service)", () => {
  const BATCHES = "https://api.anthropic.com/v1/messages/batches";
  const RESULTS = "https://api.anthropic.com/v1/messages/batches/msgbatch_1/results";
  const batch = (status: string) => ({
    id: "msgbatch_1",
    type: "message_batch",
    processing_status: status,
    request_counts: { processing: 0, succeeded: 0, errored: 0, canceled: 0, expired: 0 },
    results_url: status === "ended" ? RESULTS : null,
    created_at: "2026-12-09T00:00:00Z",
    expires_at: "2026-12-10T00:00:00Z",
    ended_at: null,
    archived_at: null,
    cancel_initiated_at: null,
  });
  const message = (input: unknown) => ({
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: "m",
    content: [{ type: "tool_use", id: "toolu_1", name: "record_claims", input }],
    stop_reason: "tool_use",
    stop_sequence: null,
    usage: { input_tokens: 1200, output_tokens: 300 },
  });

  /** A stand-in for the batch service: `statuses` are what successive status checks return. */
  function fakeService(statuses: string[], lines: unknown[]) {
    const calls: Array<{ method: string; url: string; body: string }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const req = new Request(input as RequestInfo, init);
      const body = await req.text();
      calls.push({ method: req.method, url: req.url, body });
      const json = (value: unknown) => new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
      if (req.method === "POST" && req.url === BATCHES) return json(batch("in_progress"));
      if (req.method === "POST" && req.url === `${BATCHES}/msgbatch_1/cancel`) return json(batch("canceling"));
      if (req.method === "GET" && req.url === `${BATCHES}/msgbatch_1`) return json(batch(statuses.shift() ?? "in_progress"));
      if (req.method === "GET" && req.url === RESULTS) {
        return new Response(lines.map((l) => JSON.stringify(l)).join("\n"), { headers: { "content-type": "application/binary" } });
      }
      throw new Error(`unexpected call to ${req.method} ${req.url}`);
    });
    return calls;
  }

  /** A clock that moves forward by each wait, so tests take no real time. */
  function clock() {
    let t = 0;
    return { now: () => t, sleep: async (ms: number) => void (t += ms) };
  }

  it("sends one batch of forced tool calls, waits for it to end, and matches answers by id", async () => {
    const calls = fakeService(
      ["in_progress", "ended", "ended"],
      [
        { custom_id: "b", result: { type: "succeeded", message: message({ claims: [2] }) } },
        { custom_id: "a", result: { type: "errored", error: { type: "error", error: { type: "api_error", message: "x" } } } },
      ],
    );
    const { caller, stats } = batchToolCaller("placeholder-not-a-real-key", { pollMs: 1000, maxWaitMs: 60_000, stopAfterMs: 120_000, ...clock() });
    const [a, b] = await Promise.all([caller(request("a")), caller(request("b"))]);

    expect(a).toEqual({ ok: false, reason: "unavailable" });
    expect(b).toEqual({ ok: true, input: { claims: [2] }, inputTokens: 1200, outputTokens: 300 });
    const created = JSON.parse(calls.find((c) => c.method === "POST" && c.url === BATCHES)!.body) as Record<string, any>;
    expect(created.requests.map((r: { custom_id: string }) => r.custom_id)).toEqual(["a", "b"]);
    expect(created.requests[0].params).toMatchObject({
      model: "model-from-settings",
      tool_choice: { type: "tool", name: "record_claims", disable_parallel_tool_use: true },
      messages: [{ role: "user", content: request().user }],
    });
    expect(created.requests[0].params.tools[0]).toMatchObject({ name: "record_claims", strict: true });
    // The errored request was not charged: the batch ended and every answer was read.
    expect(stats).toEqual({ batches: 1, requests: 2, answered: 1, notAnswered: 1, maybeCharged: 0, waitedMs: 2000 });
  });

  it("cancels a batch that runs past its wait, and keeps what finished", async () => {
    const calls = fakeService(
      ["in_progress", "in_progress", "in_progress", "canceling", "ended", "ended"],
      [{ custom_id: "a", result: { type: "succeeded", message: message({ claims: [1] }) } }, { custom_id: "b", result: { type: "canceled" } }],
    );
    const { caller, stats } = batchToolCaller("k", { pollMs: 1000, maxWaitMs: 3000, stopAfterMs: 120_000, ...clock() });
    const [a, b] = await Promise.all([caller(request("a")), caller(request("b"))]);
    expect(calls.some((c) => c.url.endsWith("/cancel"))).toBe(true);
    expect(a).toMatchObject({ ok: true });
    expect(b).toEqual({ ok: false, reason: "unavailable" });
    expect(stats.notAnswered).toBe(1);
  });

  it("marks answers it could not collect as possibly charged, when a cancelled batch never ends", async () => {
    fakeService(Array(30).fill("canceling"), []);
    const { caller, stats } = batchToolCaller("k", { pollMs: 1000, maxWaitMs: 3000, stopAfterMs: 120_000, ...clock() });
    expect(await caller(request("a"))).toEqual({ ok: false, reason: "unavailable", maybeCharged: true });
    expect(stats).toMatchObject({ notAnswered: 1, maybeCharged: 1 });
  });

  it("sends the batch only once, even when the reply to it is lost", async () => {
    let creates = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      creates += 1;
      throw new Error("connection reset");
    });
    const { caller } = batchToolCaller("k", { pollMs: 1000, maxWaitMs: 60_000, stopAfterMs: 120_000, ...clock() });
    // No reply at all: the batch may exist, so the answer may have been charged.
    expect(await caller(request("a"))).toEqual({ ok: false, reason: "unavailable", maybeCharged: true });
    expect(creates).toBe(1);
  });

  it("knows no batch was made when the service refuses it", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "x" } }), {
        status: 400,
        headers: { "content-type": "application/json" },
      }),
    );
    const { caller, stats } = batchToolCaller("k", { pollMs: 1000, maxWaitMs: 60_000, stopAfterMs: 120_000, ...clock() });
    expect(await caller(request("a"))).toEqual({ ok: false, reason: "unavailable" });
    expect(stats.maybeCharged).toBe(0);
  });

  it("treats a server or gateway error on sending as a batch that may exist", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ type: "error", error: { type: "api_error", message: "x" } }), {
        status: 504,
        headers: { "content-type": "application/json" },
      }),
    );
    const { caller } = batchToolCaller("k", { pollMs: 1000, maxWaitMs: 60_000, stopAfterMs: 120_000, ...clock() });
    expect(await caller(request("a"))).toEqual({ ok: false, reason: "unavailable", maybeCharged: true });
  });

  it("cancels a running batch at the stop time, before its own wait is up", async () => {
    const calls = fakeService(["in_progress", "in_progress", "in_progress", "ended", "ended"], []);
    const { caller } = batchToolCaller("k", { pollMs: 1000, maxWaitMs: 60_000, stopAfterMs: 2000, ...clock() });
    await caller(request("a"));
    expect(calls.some((c) => c.url.endsWith("/cancel"))).toBe(true);
  });

  it("sends nothing once its time from the start of the run is used up", async () => {
    const calls = fakeService(["ended", "ended"], []);
    const { caller, stats } = batchToolCaller("k", { pollMs: 1000, maxWaitMs: 60_000, stopAfterMs: 1000, ...clock() });
    await caller(request("a"));
    const before = calls.length;
    expect(await caller(request("b"))).toEqual({ ok: false, reason: "unavailable" });
    expect(calls).toHaveLength(before);
    expect(stats).toMatchObject({ batches: 1, requests: 2, notAnswered: 2 });
  });

});
