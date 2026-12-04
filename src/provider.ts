/**
 * The wall socket: the one place in this Worker that talks to a model provider.
 *
 * Everything else asks for a model by a name from the settings and gets back
 * plain text and token counts. Nothing outside this file imports a provider's
 * library, calls a provider's address or knows which company is behind it.
 * Moving to OpenRouter or Cloudflare AI Gateway means rewriting this file and
 * changing one secret, and nothing else.
 *
 * Version 1 uses the Anthropic API.
 */

import Anthropic from "@anthropic-ai/sdk";

export interface ModelRequest {
  /** The model's name, read from the settings by the caller. */
  model: string;
  /** The standing instructions. */
  system: string;
  /** The material to work on. */
  user: string;
  /** A hard ceiling on the size of the reply, which is also a ceiling on cost. */
  maxOutputTokens: number;
  /** When given, the reply must be JSON of this shape. */
  jsonSchema?: Record<string, unknown>;
}

export type ModelResult =
  | { ok: true; text: string; inputTokens: number; outputTokens: number }
  /** `refused`: the provider declined the request. `truncated`: the reply hit the
   * ceiling. Both are still charged for, so they carry token counts. */
  | { ok: false; reason: "refused" | "truncated"; inputTokens: number; outputTokens: number }
  /** Anything else, such as an outage or a timeout. Nothing is charged. */
  | { ok: false; reason: "unavailable" };

export type ModelCaller = (request: ModelRequest) => Promise<ModelResult>;

/** A visitor is waiting, so give up after this long and fall back. */
const TIMEOUT_MS = 25_000;

export async function callModel(apiKey: string, request: ModelRequest): Promise<ModelResult> {
  try {
    const client = new Anthropic({
      apiKey,
      timeout: TIMEOUT_MS,
      // No automatic second attempt: a retry is a second charge, and the caller
      // has a cheaper fallback.
      maxRetries: 0,
      // The library must never write to the log. A provider's error can repeat
      // the request back, and the request contains the visitor's draft.
      logLevel: "off",
    });

    const response = await client.messages.create({
      model: request.model,
      max_tokens: request.maxOutputTokens,
      system: request.system,
      messages: [{ role: "user", content: request.user }],
      output_config: {
        effort: "medium",
        ...(request.jsonSchema ? { format: { type: "json_schema", schema: request.jsonSchema } } : {}),
      },
    });

    const inputTokens = response.usage.input_tokens;
    const outputTokens = response.usage.output_tokens;
    if (response.stop_reason === "refusal") return { ok: false, reason: "refused", inputTokens, outputTokens };
    if (response.stop_reason === "max_tokens") return { ok: false, reason: "truncated", inputTokens, outputTokens };

    let text = "";
    for (const block of response.content) {
      if (block.type === "text") text += block.text;
    }
    return { ok: true, text, inputTokens, outputTokens };
  } catch {
    // The error is discarded on purpose. See the privacy rules in CLAUDE.md.
    return { ok: false, reason: "unavailable" };
  }
}

/**
 * A request that must come back as one call to one named tool.
 *
 * The tool is never run. Its input schema is a form, and forcing the model to
 * "call" it is how we get the form filled in: the reply is the tool's input,
 * already shaped by the schema. Analogy: instead of asking someone to write a
 * letter and then picking facts out of it, you hand them a form with boxes.
 */
export interface ToolRequest {
  /** The model's name, read from the settings by the caller. */
  model: string;
  /** The standing instructions. */
  system: string;
  /** The material to work on. */
  user: string;
  /** A hard ceiling on the size of the reply, which is also a ceiling on cost. */
  maxOutputTokens: number;
  /** How long to wait for the reply. Defaults to the same limit as callModel. */
  timeoutMs?: number;
  tool: {
    name: string;
    description: string;
    /** A JSON schema. Every object in it needs `additionalProperties: false`. */
    inputSchema: Record<string, unknown>;
  };
}

export type ToolResult =
  /** `input` is the tool's input exactly as the model wrote it. The caller still checks it. */
  | { ok: true; input: unknown; inputTokens: number; outputTokens: number }
  /** `refused` and `truncated` as for ModelResult. `no_tool_call`: the reply did not use the tool. */
  | { ok: false; reason: "refused" | "truncated" | "no_tool_call"; inputTokens: number; outputTokens: number }
  | { ok: false; reason: "unavailable" };

export type ToolCaller = (request: ToolRequest) => Promise<ToolResult>;

/**
 * Asks the model to fill in one tool's input, and nothing else.
 *
 * Two settings do the work:
 * - `tool_choice: { type: "tool", name }` forces the reply to be a call to that
 *   tool, so the model cannot answer in prose instead.
 * - `strict: true` makes the provider check the call against the schema, so
 *   required fields are present and enum fields hold a listed value.
 *
 * Not every model accepts a forced tool call. The caller picks a model that
 * does; if it does not, the provider refuses the request and this returns
 * `unavailable`, so nothing is invented.
 */
export async function callTool(apiKey: string, request: ToolRequest): Promise<ToolResult> {
  try {
    const client = new Anthropic({ apiKey, timeout: request.timeoutMs ?? TIMEOUT_MS, maxRetries: 0, logLevel: "off" });

    const response = await client.messages.create({
      model: request.model,
      max_tokens: request.maxOutputTokens,
      system: request.system,
      messages: [{ role: "user", content: request.user }],
      tools: [
        {
          name: request.tool.name,
          description: request.tool.description,
          input_schema: request.tool.inputSchema as Anthropic.Tool.InputSchema,
          strict: true,
        },
      ],
      tool_choice: { type: "tool", name: request.tool.name, disable_parallel_tool_use: true },
    });

    const inputTokens = response.usage.input_tokens;
    const outputTokens = response.usage.output_tokens;
    if (response.stop_reason === "refusal") return { ok: false, reason: "refused", inputTokens, outputTokens };
    if (response.stop_reason === "max_tokens") return { ok: false, reason: "truncated", inputTokens, outputTokens };

    for (const block of response.content) {
      if (block.type === "tool_use" && block.name === request.tool.name) {
        return { ok: true, input: block.input, inputTokens, outputTokens };
      }
    }
    return { ok: false, reason: "no_tool_call", inputTokens, outputTokens };
  } catch {
    // The error is discarded on purpose. See the privacy rules in CLAUDE.md.
    return { ok: false, reason: "unavailable" };
  }
}
