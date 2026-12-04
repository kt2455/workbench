import { env, exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MCP_TOOL_RESULTS } from "../src/log";
import {
  CATALOG_POINTER,
  CATALOG_URI,
  catalogText,
  RULE_EXAMPLES,
  runTool,
  toolDescription,
  TOOL_NAME,
} from "../src/mcp";
import { EXPLANATIONS, runRules } from "../src/rules";
import { RULE_TYPES } from "../src/tells";
import { fakeNetwork, newVisitor, ORIGIN } from "./helpers";

const MCP_URL = "https://api.kyletebo.com/mcp";
const MODERN = "2026-07-28";
const LEGACY = "2025-06-18";

/** The envelope every 2026-07-28 request carries, in place of the old handshake. */
const envelope = {
  "io.modelcontextprotocol/protocolVersion": MODERN,
  "io.modelcontextprotocol/clientCapabilities": {},
  "io.modelcontextprotocol/clientInfo": { name: "test-client", version: "1.0.0" },
};

let ids = 0;

/** A request from a current (2026-07-28) MCP client, which sends no Origin header. */
function modern(method: string, params: Record<string, unknown> = {}, options: { visitor?: string; name?: string; headers?: Record<string, string> } = {}): Request {
  ids += 1;
  return new Request(MCP_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "cf-connecting-ip": options.visitor ?? newVisitor(),
      "mcp-protocol-version": MODERN,
      "mcp-method": method,
      ...(options.name === undefined ? {} : { "mcp-name": options.name }),
      ...options.headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: ids, method, params: { ...params, _meta: envelope } }),
  });
}

/** A request from an older (2025) MCP client. */
function legacy(method: string, params: Record<string, unknown>, visitor: string, withVersionHeader = true): Request {
  ids += 1;
  return new Request(MCP_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "cf-connecting-ip": visitor,
      ...(withVersionHeader ? { "mcp-protocol-version": LEGACY } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: ids, method, params }),
  });
}

const callTool = (args: unknown, visitor?: string) =>
  modern("tools/call", { name: TOOL_NAME, arguments: args }, { visitor, name: TOOL_NAME });

/** Reads a JSON-RPC reply, whether it came as plain JSON or as a one-message stream. */
async function rpc(response: Response): Promise<{ result?: any; error?: any }> {
  const text = await response.text();
  if ((response.headers.get("content-type") ?? "").startsWith("text/event-stream")) {
    const data = text.split("\n").find((line) => line.startsWith("data: "));
    return JSON.parse(data!.slice("data: ".length));
  }
  return JSON.parse(text);
}

async function toolResult(args: unknown) {
  const response = await exports.default.fetch(callTool(args));
  expect(response.status).toBe(200);
  return (await rpc(response)).result;
}

/** A stand-in rate limiter. */
const limiter = (behaviour: "within" | "over" | "broken") =>
  ({
    limit: async () => {
      if (behaviour === "broken") throw new Error("limiter offline");
      return { success: behaviour === "within" };
    },
  }) as unknown as RateLimit;

const toolRequest = () => new Request(MCP_URL, { method: "POST", headers: { "cf-connecting-ip": newVisitor() } });

afterEach(() => vi.restoreAllMocks());

describe("POST /mcp: what the server offers", () => {
  it("answers server/discover with the tool and resource capabilities", async () => {
    const response = await exports.default.fetch(modern("server/discover"));
    expect(response.status).toBe(200);
    const { result } = await rpc(response);
    expect(result.supportedVersions).toContain(MODERN);
    expect(result.capabilities.tools).toBeDefined();
    expect(result.capabilities.resources).toBeDefined();
  });

  it("lists exactly one tool, with the agreed description, a size-capped schema and read-only hints", async () => {
    const { result } = await rpc(await exports.default.fetch(modern("tools/list")));
    expect(result.tools).toHaveLength(1);
    const [tool] = result.tools;
    expect(tool.name).toBe(TOOL_NAME);
    expect(tool.description).toBe(toolDescription(Number(env.MAX_DRAFT_CHARS)));
    expect(tool.description).toContain("up to 8,000 characters");
    expect(tool.inputSchema.required).toEqual(["text"]);
    expect(tool.inputSchema.properties.text.maxLength).toBe(Number(env.MAX_DRAFT_CHARS));
    expect(tool.inputSchema.additionalProperties).toBe(false);
    expect(tool.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    expect(tool.outputSchema.required).toEqual(["patternsChecked", "findings"]);
  });

  it("lists the catalog as a resource", async () => {
    const { result } = await rpc(await exports.default.fetch(modern("resources/list")));
    expect(result.resources.map((r: { uri: string }) => r.uri)).toEqual([CATALOG_URI]);
  });

  it("describes the tool and the catalog so each names the other", () => {
    expect(toolDescription(8000)).toContain(CATALOG_URI);
    expect(catalogText()).toContain(TOOL_NAME);
  });
});

describe("find_rhythm_tells: a successful check", () => {
  it("returns the design's example as one staccato finding, plus the catalog pointer", async () => {
    const result = await toolResult({ text: RULE_EXAMPLES.staccato });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent.findings).toEqual([
      {
        type: "staccato",
        quote: RULE_EXAMPLES.staccato,
        start: 0,
        end: RULE_EXAMPLES.staccato.length,
        why: EXPLANATIONS.staccato.why,
        fix: EXPLANATIONS.staccato.fix,
      },
    ]);
    expect(result.content.map((block: { text: string }) => block.text)).toEqual([
      JSON.stringify(result.structuredContent),
      CATALOG_POINTER,
    ]);
  });

  it("treats no findings as a valid answer, not an error, and says what was checked", async () => {
    const result = await toolResult({ text: "The quarterly report took longer than planned because the data arrived late." });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({ patternsChecked: [...RULE_TYPES], findings: [] });
    expect(result.content.at(-1).text).toBe(CATALOG_POINTER);
  });

  it("accepts a draft exactly at the limit", async () => {
    const result = await toolResult({ text: "a".repeat(Number(env.MAX_DRAFT_CHARS)) });
    expect(result.isError).toBeFalsy();
  });

  it("serves an older 2025 client too, after its handshake", async () => {
    const visitor = newVisitor();
    const init = await rpc(
      await exports.default.fetch(
        legacy("initialize", { protocolVersion: LEGACY, capabilities: {}, clientInfo: { name: "old-client", version: "1" } }, visitor, false),
      ),
    );
    expect(init.result.serverInfo.name).toBe("kyletebo-workbench");
    const call = await rpc(
      await exports.default.fetch(legacy("tools/call", { name: TOOL_NAME, arguments: { text: RULE_EXAMPLES.signpost } }, visitor)),
    );
    expect(call.result.isError).toBeFalsy();
    expect(call.result.structuredContent.findings[0].type).toBe("signpost");
  });
});

describe("find_rhythm_tells: structured errors", () => {
  it("refuses a draft over the cap as a validation error that retrying will not fix", async () => {
    const limit = Number(env.MAX_DRAFT_CHARS);
    const result = await toolResult({ text: "b".repeat(limit + 1) });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({
      error: "text_too_long",
      errorCategory: "validation",
      isRetryable: false,
      message: `The draft is ${limit + 1} characters and the limit is ${limit}. Shorten it, or check it in parts.`,
    });
    // The text block carries the same fields, for the model to read.
    expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent);
  });

  it.each([
    ["an empty draft", { text: "" }],
    ["a draft of spaces and line breaks", { text: "  \n\n " }],
    ["a number", { text: 42 }],
    ["a list", { text: ["a draft"] }],
    ["a missing text", {}],
    ["an extra field", { text: "A draft.", style: "strict" }],
    ["no arguments at all", undefined],
  ])("refuses %s as a validation error", async (_label, args) => {
    const result = await toolResult(args);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ error: "invalid_input", errorCategory: "validation", isRetryable: false });
  });

  it("reports the tool limit as a transient error worth retrying after a wait", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const result = await runTool({ text: "A draft." }, toolRequest(), { MCP_TOOL_LIMITER: limiter("over") }, 8000);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: "rate_limited",
      errorCategory: "transient",
      isRetryable: true,
      retryAfterSeconds: 60,
    });
    expect(JSON.parse(log.mock.calls[0][0])).toMatchObject({ event: "mcp_tool", result: "rate_limited" });
  });

  it("fails closed when the tool limiter breaks, reported as a transient outage", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const result = await runTool({ text: RULE_EXAMPLES.staccato }, toolRequest(), { MCP_TOOL_LIMITER: limiter("broken") }, 8000);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ error: "service_unavailable", errorCategory: "transient", isRetryable: true });
    expect(result.structuredContent).not.toHaveProperty("findings");
  });

  it("stops a visitor after 10 tool runs a minute, through the real limiter", async () => {
    const visitor = newVisitor();
    const results = [];
    for (let i = 0; i < 11; i += 1) {
      results.push((await rpc(await exports.default.fetch(callTool({ text: "A draft." }, visitor)))).result);
    }
    expect(results.slice(0, 10).every((r) => !r.isError)).toBe(true);
    expect(results[10].structuredContent.error).toBe("rate_limited");
  });
});

describe("tells://catalog", () => {
  it("returns the five kinds, as fixed markdown", async () => {
    const response = await exports.default.fetch(modern("resources/read", { uri: CATALOG_URI }, { name: CATALOG_URI }));
    const { result } = await rpc(response);
    expect(result.contents).toEqual([{ uri: CATALOG_URI, mimeType: "text/markdown", text: catalogText() }]);
    for (const kind of [...RULE_TYPES, "engagement_hook", "neat_story"]) expect(catalogText()).toContain(`## ${kind}`);
    // Switched-off kinds stay out until they come back in the prompt.
    for (const kind of ["stock_phrase", "tidy_closer", "balanced_list", "other"]) {
      expect(catalogText()).not.toContain(`## ${kind}`);
    }
  });

  it("uses the rules' own fixes, so the two cannot drift", () => {
    for (const type of RULE_TYPES) expect(catalogText()).toContain(`- Fix: ${EXPLANATIONS[type].fix}`);
  });

  it("has invented examples that each fire their own rule", () => {
    for (const type of RULE_TYPES) {
      expect(runRules(RULE_EXAMPLES[type]).map((finding) => finding.type)).toEqual([type]);
    }
  });
});

describe("POST /mcp: the door", () => {
  it("refuses another website", async () => {
    const request = modern("tools/list", {}, { headers: { origin: "https://evil.example" } });
    const response = await exports.default.fetch(request);
    expect(response.status).toBe(403);
  });

  it("accepts the allowed website, with its CORS header", async () => {
    const response = await exports.default.fetch(modern("tools/list", {}, { headers: { origin: ORIGIN } }));
    expect(response.status).toBe(200);
    expect(response.headers.get("access-control-allow-origin")).toBe(ORIGIN);
  });

  it("only takes POST", async () => {
    for (const method of ["GET", "DELETE", "PUT"]) {
      const response = await exports.default.fetch(new Request(MCP_URL, { method }));
      expect(response.status).toBe(405);
    }
  });

  it("carries the Workbench's standard headers on MCP replies", async () => {
    const response = await exports.default.fetch(modern("tools/list"));
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("strict-transport-security")).toBe("max-age=15552000");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("vary")).toBe("Origin");
  });

  it("stops a visitor after 60 requests a minute, before the library reads anything", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const visitor = newVisitor();
    const statuses = [];
    for (let i = 0; i < 61; i += 1) {
      statuses.push((await exports.default.fetch(modern("tools/list", {}, { visitor }))).status);
    }
    expect(statuses.slice(0, 60).every((status) => status === 200)).toBe(true);
    expect(statuses[60]).toBe(429);
  });

  it("fails closed when the door limiter breaks", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const { mcpEndpoint } = await import("../src/mcp");
    const response = await mcpEndpoint(modern("tools/list"), { ...env, MCP_LIMITER: limiter("broken") } as Env, { kind: "none" });
    expect(response.status).toBe(429);
  });

  it("fails closed when the draft length setting is broken: the safety net answers, the tool never runs", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: string) => void lines.push(line));
    vi.spyOn(console, "error").mockImplementation((line: string) => void lines.push(line));
    const { withErrorHandling } = await import("../src/http");
    const { mcpEndpoint } = await import("../src/mcp");
    const broken = { ...env, MAX_DRAFT_CHARS: "lots" } as Env;
    const handler = withErrorHandling((request, workerEnv) => mcpEndpoint(request, workerEnv, { kind: "none" }));
    const response = await handler(callTool({ text: RULE_EXAMPLES.staccato }), broken);
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "internal_error" });
    expect(lines.map((line) => JSON.parse(line).event)).toEqual(["unhandled_error"]);
  });

  it("refuses a request far larger than any draft, before it reaches the tool", async () => {
    const response = await exports.default.fetch(callTool({ text: "c".repeat(Number(env.MAX_DRAFT_CHARS) * 7) }));
    expect(response.status).toBe(413);
  });
});

describe("POST /mcp: no route to the model", () => {
  it("never calls out, even with the model switched on", async () => {
    const { spy } = fakeNetwork();
    vi.spyOn(console, "log").mockImplementation(() => {});
    const { mcpEndpoint } = await import("../src/mcp");
    const switchedOn = { ...env, MODEL_ENABLED: "true" } as Env;
    const response = await mcpEndpoint(callTool({ text: RULE_EXAMPLES.contrast_turn }), switchedOn, { kind: "none" });
    expect((await rpc(response)).result.structuredContent.findings[0].type).toBe("contrast_turn");
    expect(spy).not.toHaveBeenCalled();
  });

  it("does not import the provider, the budget or the paid checker, directly or through another file", () => {
    const sources = import.meta.glob("../src/*.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
    const forbidden = ["../src/provider.ts", "../src/budget.ts", "../src/check.ts", "../src/prompt.ts", "../src/merge.ts"];
    const seen = new Set<string>();
    const visit = (file: string) => {
      if (seen.has(file)) return;
      seen.add(file);
      const source = sources[file];
      expect(source, `${file} should exist`).toBeTypeOf("string");
      expect(source).not.toMatch(/@anthropic-ai|api\.anthropic\.com/);
      for (const match of source.matchAll(/from\s+"\.\/([\w-]+)"/g)) visit(`../src/${match[1]}.ts`);
    };
    visit("../src/mcp.ts");
    expect(seen.size).toBeGreaterThan(3);
    for (const file of forbidden) expect(seen.has(file), `mcp.ts reaches ${file}`).toBe(false);
  });
});

describe("POST /mcp: privacy", () => {
  it("never writes the draft to the log, on success or on refusal", async () => {
    const marker = "Zephyrine-marker-sentence";
    const lines: string[] = [];
    const capture = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
    vi.spyOn(console, "log").mockImplementation(capture);
    vi.spyOn(console, "error").mockImplementation(capture);
    vi.spyOn(console, "warn").mockImplementation(capture);

    await toolResult({ text: `${marker}. Short one. Short two. Short three.` });
    await toolResult({ text: marker.repeat(Number(env.MAX_DRAFT_CHARS)).slice(0, Number(env.MAX_DRAFT_CHARS) + 1) });
    await toolResult({ text: marker, extra: marker });

    expect(lines.join("\n")).not.toContain(marker);
    const toolLines = lines.map((line) => JSON.parse(line)).filter((line) => line.event === "mcp_tool");
    expect(toolLines.map((line) => line.result)).toEqual(["ok", "text_too_long", "invalid_input"]);
    for (const line of toolLines) {
      expect(Object.keys(line).sort()).toEqual(["at", "characters", "durationMs", "event", "findings", "result", "tool"]);
      expect(MCP_TOOL_RESULTS).toContain(line.result);
      // Lengths are rounded, so they describe a size, not a draft.
      if (line.characters !== null) expect(line.characters % 100).toBe(0);
    }
  });
});
