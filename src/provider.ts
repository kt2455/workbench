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
  /** How long to wait for the reply. Defaults to 25 seconds, because a visitor is waiting. */
  timeoutMs?: number;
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
      timeout: request.timeoutMs ?? TIMEOUT_MS,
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

/*
 * Agent turns: one step of a conversation in which the model may call tools.
 *
 * The rest of the code sees these plain shapes, never the provider's own. The
 * provider's exact reply is also kept on each assistant message
 * (`providerContent`) and sent back unchanged on the next turn: some models
 * check that their earlier reasoning comes back exactly as they wrote it, and
 * an unchanged history is also what lets the prompt cache work.
 */

export type AgentBlock =
  | { type: "text"; text: string }
  | { type: "tool_call"; id: string; name: string; input: unknown }
  | { type: "tool_result"; callId: string; content: string; isError: boolean };

export interface AgentMessage {
  role: "user" | "assistant";
  content: AgentBlock[];
  /** The provider's reply exactly as received. Only this file reads it. */
  providerContent?: unknown;
}

export interface AgentTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface AgentTurnRequest {
  model: string;
  system: string;
  messages: AgentMessage[];
  tools: AgentTool[];
  maxOutputTokens: number;
  timeoutMs?: number;
}

/**
 * Why the model stopped. The loop keeps going only on `tool_use`.
 * `pause_turn` means the provider paused a long turn and it should be resumed.
 */
export type StopReason = "tool_use" | "end_turn" | "max_tokens" | "refusal" | "pause_turn" | "other";

export interface TurnUsage {
  inputTokens: number;
  outputTokens: number;
  cacheWriteTokens: number;
  cacheReadTokens: number;
}

export type AgentTurnResult =
  | { ok: true; stopReason: StopReason; message: AgentMessage; usage: TurnUsage }
  | { ok: false; reason: "unavailable" };

export type AgentTurnCaller = (request: AgentTurnRequest) => Promise<AgentTurnResult>;

function toProviderMessage(message: AgentMessage): Anthropic.MessageParam {
  if (message.role === "assistant" && message.providerContent !== undefined) {
    return { role: "assistant", content: message.providerContent as Anthropic.ContentBlockParam[] };
  }
  const content: Anthropic.ContentBlockParam[] = message.content.map((block) => {
    switch (block.type) {
      case "text":
        return { type: "text", text: block.text };
      case "tool_call":
        return { type: "tool_use", id: block.id, name: block.name, input: block.input };
      case "tool_result":
        return { type: "tool_result", tool_use_id: block.callId, content: block.content, is_error: block.isError };
    }
  });
  return { role: message.role, content };
}

const STOP_REASONS: readonly StopReason[] = ["tool_use", "end_turn", "max_tokens", "refusal", "pause_turn"];

export async function callAgentTurn(apiKey: string, request: AgentTurnRequest): Promise<AgentTurnResult> {
  try {
    const client = new Anthropic({ apiKey, timeout: request.timeoutMs ?? 300_000, maxRetries: 0, logLevel: "off" });

    const response = await client.messages.create({
      model: request.model,
      max_tokens: request.maxOutputTokens,
      system: request.system,
      messages: request.messages.map(toProviderMessage),
      tools: request.tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        input_schema: tool.inputSchema as Anthropic.Tool.InputSchema,
        strict: true,
      })),
      tool_choice: { type: "auto" },
      // Caches everything up to the newest message, so each turn re-reads the
      // earlier ones at a tenth of the price instead of paying for them again.
      cache_control: { type: "ephemeral" },
    });

    const content: AgentBlock[] = [];
    for (const block of response.content) {
      if (block.type === "text") content.push({ type: "text", text: block.text });
      if (block.type === "tool_use") content.push({ type: "tool_call", id: block.id, name: block.name, input: block.input });
    }
    const stop = response.stop_reason as string | null;
    return {
      ok: true,
      stopReason: STOP_REASONS.includes(stop as StopReason) ? (stop as StopReason) : "other",
      message: { role: "assistant", content, providerContent: response.content },
      usage: {
        inputTokens: response.usage.input_tokens,
        outputTokens: response.usage.output_tokens,
        cacheWriteTokens: response.usage.cache_creation_input_tokens ?? 0,
        cacheReadTokens: response.usage.cache_read_input_tokens ?? 0,
      },
    };
  } catch {
    // The error is discarded on purpose. See the privacy rules in CLAUDE.md.
    return { ok: false, reason: "unavailable" };
  }
}
