/**
 * The MCP server: POST /mcp.
 *
 * MCP (Model Context Protocol) is a standard way for an AI assistant to find
 * and use tools that live somewhere else. This address lets anyone plug the
 * Workbench's rhythm rules into their own assistant, such as Claude Code.
 *
 * It offers two things, as designed in docs/mcp-server-design.md:
 *
 *   - the tool `find_rhythm_tells`, which runs the rhythm rules (src/rules.ts)
 *     on a draft and returns what they found;
 *   - the resource `tells://catalog`, fixed reference text describing the
 *     kinds of tell, for the assistant to read and judge the rest itself.
 *
 * No AI model is called anywhere on this path, so it costs nothing to run.
 * That is why it is open to anyone with no sign-in and no bot check. To keep
 * it that way, this file must never import the provider (src/provider.ts),
 * the budget (src/budget.ts) or the Tells Checker endpoint (src/check.ts).
 * test/mcp.spec.ts fails if it does, directly or through another file.
 *
 * The protocol itself (message format, versions, the two eras of clients) is
 * handled by the official MCP library, `@modelcontextprotocol/server`. It
 * serves the 2026-07-28 version of MCP and also answers older 2025 clients.
 *
 * Guardrails, in order:
 *
 *   1. The guest list (src/cors.ts), in src/index.ts, as for every address.
 *   2. The door limit: requests to /mcp per visitor per minute (MCP_LIMITER).
 *   3. A size cap on the whole request, read by the library.
 *   4. Inside the tool: the tool limit (MCP_TOOL_LIMITER), then the checks on
 *      the draft itself: plain text, not empty, within MAX_DRAFT_CHARS.
 *
 * Failures inside the tool come back as structured errors (see `toolError`),
 * so the visitor's assistant can tell "fix your input" from "try again in a
 * minute". A draft with no findings is not an error: it is a valid answer
 * that says the three patterns were checked and none was found.
 *
 * Privacy (hard rule 2): the draft arrives in the request body and is never
 * logged. Each tool call writes one line of fixed words and numbers
 * (`logMcpTool` in src/log.ts).
 */

import {
  createMcpHandler,
  fromJsonSchema,
  McpServer,
  type CallToolResult,
  type jsonSchemaValidator,
} from "@modelcontextprotocol/server";
import { corsHeaders, type OriginCheck } from "./cors";
import { RATE_LIMIT_WINDOW_SECONDS, rateLimitStatus, readMaxDraftChars } from "./guardrails";
import { BASE_HEADERS, json } from "./http";
import { countFindings, logMcpTool, logRefused, type McpToolResult } from "./log";
import { EXPLANATIONS, runRules } from "./rules";
import { RULE_TYPES } from "./tells";

/** How this server introduces itself to clients. */
const SERVER_INFO = { name: "kyletebo-workbench", version: "1.0.0" };

export const TOOL_NAME = "find_rhythm_tells";
export const CATALOG_URI = "tells://catalog";

/**
 * Room in a request for everything that is not the draft: the protocol's own
 * fields around it. Generous, since they are small.
 */
const ENVELOPE_BYTES = 8192;
/** The most bytes one character of the draft can take up inside JSON. */
const MAX_BYTES_PER_CHAR = 6;

/**
 * The tool's description. The visitor's assistant reads this to decide when
 * to use the tool, so it is a prompt written for a model we do not control.
 * Agreed in docs/mcp-server-design.md (step 4.3). The limit comes from the
 * MAX_DRAFT_CHARS setting, so the description cannot go stale.
 */
export const toolDescription = (maxDraftChars: number) => [
  "Scans English prose for three fixed rhythm patterns that often make writing read as AI-generated: " +
    "staccato (three or more sentences of five words or fewer in a row, within one paragraph), " +
    "contrast_turn (\"It isn't X. It's Y.\") and signpost (phrases such as \"It turns out\" or \"The key is\" " +
    "that announce a point instead of making it). Pattern matching only: no AI model reads the text, " +
    "so results are instant and identical every time.",
  `Input: \`text\`, the draft as plain text, up to ${maxDraftChars.toLocaleString("en-US")} characters. ` +
    "Line breaks separate paragraphs.",
  "Returns: a JSON list of findings, each with `type`, `quote` (the exact passage), `start` and `end` " +
    "(character positions), `why` and `fix`. An empty list means none of these three patterns was found. " +
    "It does not mean the text reads as human-written, because other kinds of tell are not checked.",
  'Example: "We shipped it. Nobody noticed. Then the emails started." returns one staccato finding ' +
    "quoting all three sentences.",
  "Use it when the user asks you to review prose they wrote, such as a post or an email, before they " +
    "publish it. Do not use it to decide whether someone else's text was written by AI, on code, or on " +
    "non-English text. Do not use it to look for kinds of tell other than these three. For those, read " +
    "the `tells://catalog` resource and judge the text yourself.",
].join("\n\n");

export const CATALOG_DESCRIPTION =
  "A reference list of the five kinds of writing tell the Workbench recognises. Each entry gives what " +
  "the tell is, an invented example and a suggested fix, and marks whether `find_rhythm_tells` detects " +
  "it automatically (three do) or it needs your judgement (two do). It is fixed reference text and does " +
  "not analyse anything. Read it when you need to judge the other kinds yourself, or to explain what a " +
  "finding's `type` means.";

/**
 * The input schema the tool advertises. Clients can check a draft against it
 * before sending. The server checks again itself, inside the tool, so that a
 * bad input gets a structured error rather than the library's generic one.
 */
const INPUT_SCHEMA = (maxDraftChars: number) => ({
  type: "object",
  properties: {
    text: {
      type: "string",
      minLength: 1,
      maxLength: maxDraftChars,
      description: "The draft to scan, as plain text. Line breaks separate paragraphs.",
    },
  },
  required: ["text"],
  additionalProperties: false,
});

/** The shape of a successful answer, advertised so clients know what to expect. */
const OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    patternsChecked: { type: "array", items: { type: "string", enum: [...RULE_TYPES] } },
    findings: {
      type: "array",
      items: {
        type: "object",
        properties: {
          type: { type: "string", enum: [...RULE_TYPES] },
          quote: { type: "string" },
          start: { type: "integer" },
          end: { type: "integer" },
          why: { type: "string" },
          fix: { type: "string" },
        },
        required: ["type", "quote", "start", "end", "why", "fix"],
        additionalProperties: false,
      },
    },
  },
  required: ["patternsChecked", "findings"],
  additionalProperties: false,
};

/**
 * Hands the arguments to the tool unchanged. The library would otherwise
 * check them against INPUT_SCHEMA and answer a bad input with a generic
 * message. The tool's own checks (`readDraft`) cover the same ground and
 * answer with a structured error instead.
 */
const passThrough: jsonSchemaValidator = {
  getValidator: () => (input: unknown) => ({ valid: true, data: input as never, errorMessage: undefined }),
};

/** Fixed text added to every successful tool answer, so assistants that do not browse resources still learn of the catalog. */
export const CATALOG_POINTER =
  "For kinds of tell these rules do not check, read the tells://catalog resource and judge the text yourself.";

// ---------------------------------------------------------------------------
// Structured errors
// ---------------------------------------------------------------------------

/**
 * The kinds of failure, in the vocabulary agents use to decide what to do
 * next. `validation`: the input is wrong, so retrying the same call will fail
 * the same way. `transient`: nothing is wrong with the input, so the same call
 * may work if tried again later.
 */
type ErrorCategory = "validation" | "transient";

interface ToolErrorBody {
  error: Exclude<McpToolResult, "ok">;
  errorCategory: ErrorCategory;
  isRetryable: boolean;
  /** Plain, fixed wording for the assistant to act on or pass on. Never built from the draft. */
  message: string;
  retryAfterSeconds?: number;
}

/**
 * A failure inside the tool, reported as a tool result with `isError: true`
 * rather than a protocol error. That way the assistant sees it and can react:
 * fix the input, wait and retry, or tell the user. The same fields go in
 * `structuredContent` (for code) and in the text (for the model).
 */
function toolError(body: ToolErrorBody): CallToolResult {
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify(body) }],
    structuredContent: { ...body },
  };
}

/** The table from the plan (CCA-14): every way the tool can refuse, with its category and retry advice. */
const ERRORS = {
  invalid_input: (): ToolErrorBody => ({
    error: "invalid_input",
    errorCategory: "validation",
    isRetryable: false,
    message: "Send one argument, `text`: the draft as a non-empty string of plain text.",
  }),
  text_too_long: (characters: number, limit: number): ToolErrorBody => ({
    error: "text_too_long",
    errorCategory: "validation",
    isRetryable: false,
    message: `The draft is ${characters} characters and the limit is ${limit}. Shorten it, or check it in parts.`,
  }),
  rate_limited: (): ToolErrorBody => ({
    error: "rate_limited",
    errorCategory: "transient",
    isRetryable: true,
    message: `Too many checks from this connection in the last minute. Wait ${RATE_LIMIT_WINDOW_SECONDS} seconds, then try again.`,
    retryAfterSeconds: RATE_LIMIT_WINDOW_SECONDS,
  }),
  service_unavailable: (): ToolErrorBody => ({
    error: "service_unavailable",
    errorCategory: "transient",
    isRetryable: true,
    message: "The checker is unavailable right now. Try again in a few minutes.",
    retryAfterSeconds: RATE_LIMIT_WINDOW_SECONDS,
  }),
};

// ---------------------------------------------------------------------------
// The tool and the resource
// ---------------------------------------------------------------------------

/** What the tool was given: a usable draft, or the reason it is not one. */
type DraftRead = { ok: true; text: string } | { ok: false; error: ToolErrorBody; characters: number | null };

function readDraft(args: unknown, maxDraftChars: number): DraftRead {
  if (typeof args !== "object" || args === null || Array.isArray(args)) {
    return { ok: false, error: ERRORS.invalid_input(), characters: null };
  }
  const keys = Object.keys(args);
  const text = (args as Record<string, unknown>).text;
  if (typeof text !== "string" || keys.length !== 1) {
    return { ok: false, error: ERRORS.invalid_input(), characters: null };
  }
  if (text.trim() === "") return { ok: false, error: ERRORS.invalid_input(), characters: text.length };
  if (text.length > maxDraftChars) {
    return { ok: false, error: ERRORS.text_too_long(text.length, maxDraftChars), characters: text.length };
  }
  return { ok: true, text };
}

/** Runs the tool once. Exported for tests. */
export async function runTool(
  args: unknown,
  request: Request,
  env: Pick<Env, "MCP_TOOL_LIMITER">,
  maxDraftChars: number,
): Promise<CallToolResult> {
  const started = Date.now();
  const finish = (result: CallToolResult, log: { result: McpToolResult; characters: number | null; findings?: ReturnType<typeof countFindings> }) => {
    logMcpTool({ ...log, findings: log.findings ?? null, durationMs: Date.now() - started });
    return result;
  };

  // The tool limit, first. A broken limiter refuses the call (fails closed).
  const limit = await rateLimitStatus(request, env.MCP_TOOL_LIMITER);
  if (limit === "over") return finish(toolError(ERRORS.rate_limited()), { result: "rate_limited", characters: null });
  if (limit === "broken") {
    return finish(toolError(ERRORS.service_unavailable()), { result: "service_unavailable", characters: null });
  }

  const draft = readDraft(args, maxDraftChars);
  if (!draft.ok) return finish(toolError(draft.error), { result: draft.error.error, characters: draft.characters });

  const found = runRules(draft.text);
  // Only fixed words from our own code, plus slices of the visitor's own
  // draft in `quote`. Nothing here reads as an instruction to the assistant.
  const answer = {
    patternsChecked: [...RULE_TYPES],
    findings: found.map(({ type, quote, start, end, why, fix }) => ({ type, quote, start, end, why, fix })),
  };
  return finish(
    {
      content: [
        { type: "text", text: JSON.stringify(answer) },
        { type: "text", text: CATALOG_POINTER },
      ],
      structuredContent: answer,
    },
    { result: "ok", characters: draft.text.length, findings: countFindings(found) },
  );
}

/** The kinds of tell the rules cannot find, for the visitor's assistant to judge. All examples invented. */
const JUDGEMENT_KINDS = [
  {
    type: "engagement_hook",
    what: "A closing question or invitation aimed at getting replies.",
    example: '"What would you have done? Tell me below."',
    fix: "End on your last real point.",
  },
  {
    type: "neat_story",
    what: "An anecdote whose details and punchline are too convenient.",
    example: "A stranger on a train says exactly the line the post needed, then gets off at the next stop.",
    fix: "Keep the details that really happened, including the untidy ones, or cut the story.",
  },
] as const;

/** Invented examples for the three rule kinds. Each fires its own rule (test/mcp.spec.ts checks). */
export const RULE_EXAMPLES: Record<(typeof RULE_TYPES)[number], string> = {
  staccato: "We shipped it. Nobody noticed. Then the emails started.",
  contrast_turn: "The problem wasn't the budget. It was the deadline.",
  signpost: "It turns out the old version was faster.",
};

const RULE_WHAT: Record<(typeof RULE_TYPES)[number], string> = {
  staccato: "A run of very short sentences used for effect.",
  contrast_turn: "Setting up one idea only to knock it down for another.",
  signpost: "A phrase that announces a point instead of making it.",
};

/**
 * The catalog's text. The fixes for the rule kinds come from the same place
 * as the rules' own findings (`EXPLANATIONS` in src/rules.ts), so the two
 * cannot drift apart.
 */
export function catalogText(): string {
  const entries = [
    ...RULE_TYPES.map((type) => ({
      type,
      foundBy: `Detected automatically by ${TOOL_NAME}.`,
      what: RULE_WHAT[type],
      example: `"${RULE_EXAMPLES[type]}"`,
      fix: EXPLANATIONS[type].fix,
    })),
    ...JUDGEMENT_KINDS.map((kind) => ({ ...kind, foundBy: "Needs your judgement: no rule detects it." })),
  ];
  return [
    "# Catalog of writing tells",
    "",
    "Reference text from the Workbench at kyletebo.com. Every example is invented.",
    "",
    ...entries.flatMap((entry) => [
      `## ${entry.type}`,
      "",
      `- What it is: ${entry.what}`,
      `- Found by: ${entry.foundBy}`,
      `- Example: ${entry.example}`,
      `- Fix: ${entry.fix}`,
      "",
    ]),
  ].join("\n");
}

/** Builds a fresh server for one request. The library calls this once per request. */
function buildServer(request: Request, env: Env, maxDraftChars: number): McpServer {
  const server = new McpServer(SERVER_INFO);

  server.registerTool(
    TOOL_NAME,
    {
      title: "Find rhythm tells",
      description: toolDescription(maxDraftChars),
      inputSchema: fromJsonSchema(INPUT_SCHEMA(maxDraftChars), passThrough),
      outputSchema: fromJsonSchema(OUTPUT_SCHEMA),
      // Hints for the client: the tool only reads what it is given, changes
      // nothing, gives the same answer every time and reaches nothing outside.
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (args: unknown) => runTool(args, request, env, maxDraftChars),
  );

  server.registerResource(
    "catalog",
    CATALOG_URI,
    { title: "Catalog of writing tells", description: CATALOG_DESCRIPTION, mimeType: "text/markdown" },
    async (uri: URL) => ({ contents: [{ uri: uri.href, mimeType: "text/markdown", text: catalogText() }] }),
  );

  return server;
}

/** POST /mcp. */
export async function mcpEndpoint(request: Request, env: Env, origin: OriginCheck): Promise<Response> {
  // The door limit, before the library reads anything. Fails closed.
  if ((await rateLimitStatus(request, env.MCP_LIMITER)) !== "within") {
    logRefused("rate_limit", 429, "mcp");
    return json({ error: "rate_limited", retryAfterSeconds: RATE_LIMIT_WINDOW_SECONDS }, 429, origin, {
      "retry-after": String(RATE_LIMIT_WINDOW_SECONDS),
    });
  }

  // A broken setting means nothing is accepted: the safety net answers.
  const maxDraftChars = readMaxDraftChars(env.MAX_DRAFT_CHARS);
  if (maxDraftChars === null) throw new Error("MAX_DRAFT_CHARS is not set to a usable number");

  const handler = createMcpHandler(() => buildServer(request, env, maxDraftChars), {
    // The whole request, read with a cap. A draft just over the limit still
    // fits, so it reaches the tool and gets the structured error.
    maxRequestBodySize: maxDraftChars * MAX_BYTES_PER_CHAR + ENVELOPE_BYTES,
    // The library reports rejected requests here. Its error messages can
    // describe the request, so they are dropped, never logged (hard rule 2).
    onerror: () => {},
  });
  const reply = await handler.fetch(request);

  // Add the headers every Workbench reply carries.
  const headers = new Headers(reply.headers);
  for (const [name, value] of Object.entries({ ...BASE_HEADERS, ...corsHeaders(origin) })) headers.set(name, value);
  // A streamed answer must not be changed in transit by a proxy.
  if ((headers.get("content-type") ?? "").startsWith("text/event-stream")) {
    headers.set("cache-control", "no-store, no-transform");
  }
  return new Response(reply.body, { status: reply.status, statusText: reply.statusText, headers });
}
