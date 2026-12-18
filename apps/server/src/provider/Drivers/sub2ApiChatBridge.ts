// oxlint-disable-next-line effecttsgo/node-builtin-import -- Local loopback HTTP bridge for Codex wire_api="responses" over upstream /v1/chat/completions.
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Local loopback HTTP bridge server lifecycle.
import * as NodeHttp from "node:http";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

export class Sub2ApiChatBridgeError extends Schema.TaggedError<Sub2ApiChatBridgeError>()(
  "Sub2ApiChatBridgeError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

const MAX_REQUEST_BYTES = 64 * 1024 * 1024;

type JsonRecord = Record<string, unknown>;

interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null | Array<JsonRecord>;
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>;
  tool_call_id?: string;
}

export interface TranslatedChatRequest {
  readonly chatBody: JsonRecord;
  readonly customToolNames: ReadonlySet<string>;
  readonly knownToolNames: ReadonlySet<string>;
  readonly stream: boolean;
  readonly model: string;
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function normalizeMessageContent(content: unknown): string | Array<JsonRecord> {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: Array<JsonRecord> = [];
  let hasMedia = false;
  for (const raw of content) {
    if (typeof raw === "string") {
      if (raw) parts.push({ type: "text", text: raw });
      continue;
    }
    if (!isRecord(raw)) continue;
    const type = asString(raw.type);
    if (type === "input_text" || type === "output_text" || type === "text") {
      const text = asString(raw.text);
      if (text) parts.push({ type: "text", text });
    } else if (type === "input_image" || type === "image_url") {
      const imageUrl =
        typeof raw.image_url === "string"
          ? raw.image_url
          : isRecord(raw.image_url)
            ? asString(raw.image_url.url)
            : asString(raw.url);
      if (imageUrl) {
        hasMedia = true;
        parts.push({ type: "image_url", image_url: { url: imageUrl } });
      }
    }
  }
  if (!hasMedia) {
    return parts.map((part) => asString(part.text)).join("\n");
  }
  return parts;
}

function extractTextOnly(content: string | null | Array<JsonRecord>): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part) => part.type === "text" && typeof part.text === "string")
    .map((part) => part.text as string)
    .join("\n");
}

function mergeContents(
  left: string | null | Array<JsonRecord>,
  right: string | Array<JsonRecord>,
): string | Array<JsonRecord> {
  if (typeof left === "string" && typeof right === "string") {
    if (!left) return right;
    if (!right) return left;
    return `${left}\n\n${right}`;
  }
  const leftParts: Array<JsonRecord> =
    typeof left === "string"
      ? left
        ? [{ type: "text", text: left }]
        : []
      : Array.isArray(left)
        ? [...left]
        : [];
  const rightParts: Array<JsonRecord> =
    typeof right === "string" ? (right ? [{ type: "text", text: right }] : []) : right;
  return [...leftParts, ...rightParts];
}

function serializeToolOutput(output: unknown): string {
  if (typeof output === "string") return output;
  if (Array.isArray(output)) {
    const texts = output
      .map((item) => {
        if (typeof item === "string") return item;
        if (isRecord(item) && typeof item.text === "string") return item.text;
        return JSON.stringify(item);
      })
      .filter(Boolean);
    return texts.join("\n");
  }
  if (output === null || output === undefined) return "";
  return JSON.stringify(output);
}

/**
 * Translates an OpenAI Responses API (`POST /v1/responses`) request body emitted by Codex
 * into a standard OpenAI Chat Completions (`POST /v1/chat/completions`) payload.
 */
export function responsesRequestToChatRequest(body: JsonRecord): TranslatedChatRequest {
  const model = asString(body.model).trim();
  const stream = body.stream !== false;
  const systemParts: string[] = [];
  const instructions = asString(body.instructions).trim();
  if (instructions) systemParts.push(instructions);

  const rawInput = body.input;
  const items: unknown[] =
    typeof rawInput === "string"
      ? [{ type: "message", role: "user", content: rawInput }]
      : Array.isArray(rawInput)
        ? rawInput
        : [];

  const messages: ChatMessage[] = [];
  let seenNonSystem = false;

  const pushUserContent = (content: string | Array<JsonRecord>) => {
    seenNonSystem = true;
    const prev = messages[messages.length - 1];
    if (prev && prev.role === "user") {
      prev.content = mergeContents(prev.content, content);
      return;
    }
    messages.push({ role: "user", content });
  };

  const pushAssistantToolCall = (call: {
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }) => {
    seenNonSystem = true;
    const prev = messages[messages.length - 1];
    if (prev && prev.role === "assistant") {
      prev.tool_calls = [...(prev.tool_calls ?? []), call];
      return;
    }
    messages.push({ role: "assistant", content: null, tool_calls: [call] });
  };

  for (const raw of items) {
    if (!isRecord(raw)) continue;
    const type = asString(raw.type);
    if (type === "reasoning") continue;

    if (type === "function_call") {
      const name = asString(raw.name);
      const callId = asString(raw.call_id) || asString(raw.id) || `call_${messages.length}`;
      const args =
        typeof raw.arguments === "string" ? raw.arguments : JSON.stringify(raw.arguments ?? {});
      if (name) {
        pushAssistantToolCall({
          id: callId,
          type: "function",
          function: { name, arguments: args },
        });
      }
      continue;
    }

    if (type === "custom_tool_call") {
      const name = asString(raw.name);
      const callId = asString(raw.call_id) || asString(raw.id) || `call_${messages.length}`;
      const inputPayload =
        typeof raw.input === "string" ? raw.input : JSON.stringify(raw.input ?? "");
      if (name) {
        pushAssistantToolCall({
          id: callId,
          type: "function",
          function: { name, arguments: JSON.stringify({ input: inputPayload }) },
        });
      }
      continue;
    }

    if (type === "function_call_output" || type === "custom_tool_call_output") {
      seenNonSystem = true;
      const callId = asString(raw.call_id) || asString(raw.id);
      if (callId) {
        messages.push({
          role: "tool",
          tool_call_id: callId,
          content: serializeToolOutput(raw.output),
        });
      }
      continue;
    }

    if (type === "message" || typeof raw.role === "string") {
      const role = asString(raw.role);
      const content = normalizeMessageContent(raw.content);
      if (role === "system" || role === "developer") {
        const text = extractTextOnly(content).trim();
        if (!text) continue;
        if (!seenNonSystem) {
          systemParts.push(text);
        } else {
          // Strict chat templates (e.g. Gemma) reject mid-conversation system/developer turns.
          pushUserContent(text);
        }
        continue;
      }
      if (role === "assistant") {
        seenNonSystem = true;
        const prev = messages[messages.length - 1];
        if (prev && prev.role === "assistant" && !prev.tool_calls?.length) {
          prev.content = mergeContents(prev.content, content);
        } else {
          messages.push({ role: "assistant", content });
        }
        continue;
      }
      if (role === "user") {
        pushUserContent(content);
      }
    }
  }

  const finalMessages: ChatMessage[] = [];
  if (systemParts.length > 0) {
    finalMessages.push({ role: "system", content: systemParts.join("\n\n") });
  }
  finalMessages.push(...messages);
  if (finalMessages.length === 0) {
    finalMessages.push({ role: "user", content: "" });
  }

  const customToolNames = new Set<string>();
  const knownToolNames = new Set<string>();
  const tools: Array<JsonRecord> = [];
  if (Array.isArray(body.tools)) {
    for (const rawTool of body.tools) {
      if (!isRecord(rawTool)) continue;
      const toolType = asString(rawTool.type);
      if (toolType === "function") {
        const fn = isRecord(rawTool.function) ? rawTool.function : rawTool;
        const name = asString(fn.name);
        if (!name) continue;
        knownToolNames.add(name);
        tools.push({
          type: "function",
          function: {
            name,
            ...(typeof fn.description === "string" ? { description: fn.description } : {}),
            parameters: isRecord(fn.parameters)
              ? fn.parameters
              : { type: "object", properties: {} },
          },
        });
      } else if (toolType === "custom") {
        const name = asString(rawTool.name);
        if (!name) continue;
        knownToolNames.add(name);
        customToolNames.add(name);
        tools.push({
          type: "function",
          function: {
            name,
            ...(typeof rawTool.description === "string"
              ? { description: rawTool.description }
              : {}),
            parameters: {
              type: "object",
              properties: {
                input: {
                  type: "string",
                  description: "Raw text payload for this tool.",
                },
              },
              required: ["input"],
            },
          },
        });
      }
    }
  }

  const chatBody: JsonRecord = {
    model,
    messages: finalMessages,
    stream,
    ...(stream ? { stream_options: { include_usage: true } } : {}),
  };

  if (tools.length > 0) {
    chatBody.tools = tools;
    if (typeof body.tool_choice === "string") {
      chatBody.tool_choice = body.tool_choice;
    } else if (isRecord(body.tool_choice) && body.tool_choice.type === "function") {
      const name = asString(body.tool_choice.name);
      if (name) {
        chatBody.tool_choice = { type: "function", function: { name } };
      }
    }
    if (typeof body.parallel_tool_calls === "boolean") {
      chatBody.parallel_tool_calls = body.parallel_tool_calls;
    }
  }

  if (typeof body.max_output_tokens === "number" && Number.isFinite(body.max_output_tokens)) {
    chatBody.max_tokens = body.max_output_tokens;
  }
  if (typeof body.temperature === "number" && Number.isFinite(body.temperature)) {
    chatBody.temperature = body.temperature;
  }
  if (typeof body.top_p === "number" && Number.isFinite(body.top_p)) {
    chatBody.top_p = body.top_p;
  }

  return { chatBody, customToolNames, knownToolNames, stream, model };
}

function flattenMessagesToolHistory(rawMessages: readonly ChatMessage[]): ChatMessage[] {
  const flattened: ChatMessage[] = [];
  for (const msg of rawMessages) {
    if (msg.role === "tool") {
      const text =
        `[Tool result ${msg.tool_call_id ?? ""}]:\n${extractTextOnly(msg.content)}`.trim();
      const prev = flattened[flattened.length - 1];
      if (prev && prev.role === "user") {
        prev.content = mergeContents(prev.content, text);
      } else {
        flattened.push({ role: "user", content: text });
      }
      continue;
    }
    if (msg.role === "assistant" && msg.tool_calls?.length) {
      const callSummary = msg.tool_calls
        .map((call) => `[Called ${call.function.name}(${call.function.arguments})]`)
        .join("\n");
      const text = mergeContents(msg.content ?? "", callSummary);
      const prev = flattened[flattened.length - 1];
      if (prev && prev.role === "assistant") {
        prev.content = mergeContents(prev.content, text);
      } else {
        flattened.push({ role: "assistant", content: text });
      }
      continue;
    }
    const prev = flattened[flattened.length - 1];
    if (prev && prev.role === msg.role && msg.role !== "system") {
      prev.content = mergeContents(prev.content, msg.content ?? "");
    } else {
      flattened.push({ role: msg.role, content: msg.content ?? "" });
    }
  }
  return flattened;
}

function hasToolHistoryMessages(chatBody: JsonRecord): boolean {
  const rawMessages = Array.isArray(chatBody.messages) ? (chatBody.messages as ChatMessage[]) : [];
  return rawMessages.some((msg) => msg.role === "tool" || Boolean(msg.tool_calls?.length));
}

export function flattenToolHistoryKeepTools(chatBody: JsonRecord): JsonRecord {
  const { stream_options: _streamOptions, ...rest } = chatBody;
  const rawMessages = Array.isArray(rest.messages) ? (rest.messages as ChatMessage[]) : [];
  return { ...rest, messages: flattenMessagesToolHistory(rawMessages) };
}

/**
 * Strips tool definitions and flattens historical tool calls/results into plain text so
 * chat-only models (such as uncensored/E2EE endpoints that reject `tools`) can still answer.
 */
export function stripToolsFromChatRequest(chatBody: JsonRecord): JsonRecord {
  const {
    tools: _tools,
    tool_choice: _toolChoice,
    parallel_tool_calls: _parallel,
    stream_options: _streamOptions,
    ...rest
  } = chatBody;
  const rawMessages = Array.isArray(rest.messages) ? (rest.messages as ChatMessage[]) : [];
  return { ...rest, messages: flattenMessagesToolHistory(rawMessages) };
}

function unwrapCustomToolInput(rawArguments: string): string {
  const trimmed = rawArguments.trim();
  if (!trimmed) return "";
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (isRecord(parsed) && typeof parsed.input === "string") {
      return parsed.input;
    }
  } catch {
    // Fall back to raw text when the model emitted non-JSON arguments.
  }
  return rawArguments;
}

function normalizeUsage(rawUsage: unknown): JsonRecord | undefined {
  if (!isRecord(rawUsage)) return undefined;
  const inputTokens =
    typeof rawUsage.prompt_tokens === "number"
      ? rawUsage.prompt_tokens
      : typeof rawUsage.input_tokens === "number"
        ? rawUsage.input_tokens
        : 0;
  const outputTokens =
    typeof rawUsage.completion_tokens === "number"
      ? rawUsage.completion_tokens
      : typeof rawUsage.output_tokens === "number"
        ? rawUsage.output_tokens
        : 0;
  const totalTokens =
    typeof rawUsage.total_tokens === "number" ? rawUsage.total_tokens : inputTokens + outputTokens;
  const promptDetails = isRecord(rawUsage.prompt_tokens_details)
    ? rawUsage.prompt_tokens_details
    : undefined;
  const completionDetails = isRecord(rawUsage.completion_tokens_details)
    ? rawUsage.completion_tokens_details
    : undefined;
  const cachedTokens =
    typeof promptDetails?.cached_tokens === "number" ? promptDetails.cached_tokens : 0;
  const reasoningTokens =
    typeof completionDetails?.reasoning_tokens === "number"
      ? completionDetails.reasoning_tokens
      : 0;
  return {
    input_tokens: inputTokens,
    input_tokens_details: { cached_tokens: cachedTokens },
    output_tokens: outputTokens,
    output_tokens_details: { reasoning_tokens: reasoningTokens },
    total_tokens: totalTokens,
  };
}

interface ActiveToolCall {
  readonly itemId: string;
  callId: string;
  name: string;
  arguments: string;
  readonly isCustom: boolean;
  outputIndex: number;
  added: boolean;
}

const INLINE_OPEN_TAGS = ["<|tool_call>", "<tool_call>"] as const;

function parseGemmaArgsToJson(rawArgs: string): string | null {
  const trimmed = rawArgs.trim();
  if (!trimmed) return "{}";
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return typeof parsed === "string" ? parsed : JSON.stringify(parsed);
  } catch {
    // Gemma 4 can also emit `<|"|>` string delimiters and unquoted object keys.
    if (!trimmed.includes('<|"|>')) return null;
    const withQuotes = trimmed.replace(/<\|"\|>([\s\S]*?)<\|"\|>/gu, (_m, inner: string) =>
      JSON.stringify(inner),
    );
    const withQuotedKeys = withQuotes.replace(
      /([{,]\s*)([A-Za-z_][A-Za-z0-9_-]*)(\s*:)/gu,
      '$1"$2"$3',
    );
    try {
      const parsed: unknown = JSON.parse(withQuotedKeys);
      return typeof parsed === "string" ? parsed : JSON.stringify(parsed);
    } catch {
      return null;
    }
  }
}

function parseInlineToolCall(
  inner: string,
  kind: "gemma" | "xml",
  knownToolNames: ReadonlySet<string>,
): { readonly name: string; readonly arguments: string } | null {
  if (kind === "gemma") {
    const match = /^\s*call:([A-Za-z0-9_.:-]+):([\s\S]*)$/u.exec(inner);
    if (!match) return null;
    const name = match[1]!.trim();
    if (knownToolNames.size > 0 && !knownToolNames.has(name)) return null;
    const argsJson = parseGemmaArgsToJson(match[2]!);
    if (argsJson === null) return null;
    return { name, arguments: argsJson };
  }
  const trimmed = inner.trim();
  if (!trimmed) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!isRecord(parsed)) return null;
    const name = asString(parsed.name).trim();
    if (!name) return null;
    if (knownToolNames.size > 0 && !knownToolNames.has(name)) return null;
    const rawArgs = parsed.arguments;
    const argsJson =
      typeof rawArgs === "string" ? rawArgs : JSON.stringify(rawArgs === undefined ? {} : rawArgs);
    return { name, arguments: argsJson };
  } catch {
    return null;
  }
}

function trailingTagPrefixLength(text: string): number {
  const maxCheck = Math.min(text.length, 11);
  for (let len = maxCheck; len >= 1; len--) {
    const suffix = text.slice(text.length - len);
    if (INLINE_OPEN_TAGS.some((tag) => tag.startsWith(suffix))) {
      return len;
    }
  }
  return 0;
}

/**
 * Stateful translator from Chat Completions chunks (streaming or non-streaming) into
 * OpenAI Responses SSE events expected by Codex.
 */
export class ChatToResponsesStreamTranslator {
  private readonly responseId: string;
  private readonly createdAt: number;
  private model: string;
  private readonly customToolNames: ReadonlySet<string>;
  private readonly knownToolNames: ReadonlySet<string>;
  private readonly emit: (eventType: string, payload: JsonRecord) => void;

  private sequenceNumber = 0;
  private nextOutputIndex = 0;
  private nextInlineToolCallIndex = 10_000;
  private contentBuffer = "";
  private started = false;
  private finished = false;
  private completedOutputs: Array<JsonRecord> = [];
  private usage: JsonRecord | undefined;

  private reasoning:
    | { itemId: string; outputIndex: number; text: string; closed: boolean }
    | undefined;
  private message:
    | { itemId: string; outputIndex: number; text: string; closed: boolean }
    | undefined;
  private readonly toolCalls = new Map<number, ActiveToolCall>();

  constructor(options: {
    readonly model: string;
    readonly customToolNames: ReadonlySet<string>;
    readonly knownToolNames?: ReadonlySet<string>;
    readonly emit: (eventType: string, payload: JsonRecord) => void;
    readonly createdAt?: number;
  }) {
    this.responseId = `resp_${NodeCrypto.randomBytes(12).toString("hex")}`;
    // oxlint-disable-next-line effecttsgo/global-date -- Synchronous SSE translator invoked inside Node HTTP callback outside Effect.
    this.createdAt = options.createdAt ?? Math.floor(Date.now() / 1000);
    this.model = options.model;
    this.customToolNames = options.customToolNames;
    this.knownToolNames = options.knownToolNames ?? new Set();
    this.emit = options.emit;
  }

  private send(eventType: string, fields: JsonRecord) {
    this.emit(eventType, {
      type: eventType,
      sequence_number: this.sequenceNumber++,
      ...fields,
    });
  }

  private ensureStarted() {
    if (this.started) return;
    this.started = true;
    const baseResponse = {
      id: this.responseId,
      object: "response",
      created_at: this.createdAt,
      status: "in_progress",
      model: this.model,
      output: [],
    };
    this.send("response.created", { response: baseResponse });
    this.send("response.in_progress", { response: baseResponse });
  }

  private closeReasoning() {
    if (!this.reasoning || this.reasoning.closed) return;
    this.reasoning.closed = true;
    const { itemId, outputIndex, text } = this.reasoning;
    this.send("response.reasoning_summary_text.done", {
      item_id: itemId,
      output_index: outputIndex,
      summary_index: 0,
      text,
    });
    this.send("response.reasoning_summary_part.done", {
      item_id: itemId,
      output_index: outputIndex,
      summary_index: 0,
      part: { type: "summary_text", text },
    });
    const item: JsonRecord = {
      id: itemId,
      type: "reasoning",
      status: "completed",
      summary: [{ type: "summary_text", text }],
    };
    this.completedOutputs.push(item);
    this.send("response.output_item.done", { output_index: outputIndex, item });
  }

  private closeMessage() {
    if (!this.message || this.message.closed) return;
    this.message.closed = true;
    const { itemId, outputIndex, text } = this.message;
    this.send("response.output_text.done", {
      item_id: itemId,
      output_index: outputIndex,
      content_index: 0,
      text,
    });
    this.send("response.content_part.done", {
      item_id: itemId,
      output_index: outputIndex,
      content_index: 0,
      part: { type: "output_text", text, annotations: [] },
    });
    const item: JsonRecord = {
      id: itemId,
      type: "message",
      status: "completed",
      role: "assistant",
      content: [{ type: "output_text", text, annotations: [] }],
    };
    this.completedOutputs.push(item);
    this.send("response.output_item.done", { output_index: outputIndex, item });
  }

  private appendReasoning(delta: string) {
    if (!delta) return;
    this.ensureStarted();
    if (!this.reasoning) {
      const itemId = `rs_${NodeCrypto.randomBytes(10).toString("hex")}`;
      const outputIndex = this.nextOutputIndex++;
      this.reasoning = { itemId, outputIndex, text: "", closed: false };
      this.send("response.output_item.added", {
        output_index: outputIndex,
        item: { id: itemId, type: "reasoning", status: "in_progress", summary: [] },
      });
      this.send("response.reasoning_summary_part.added", {
        item_id: itemId,
        output_index: outputIndex,
        summary_index: 0,
        part: { type: "summary_text", text: "" },
      });
    }
    this.reasoning.text += delta;
    this.send("response.reasoning_summary_text.delta", {
      item_id: this.reasoning.itemId,
      output_index: this.reasoning.outputIndex,
      summary_index: 0,
      delta,
    });
  }

  private appendRawText(delta: string) {
    if (!delta) return;
    this.ensureStarted();
    this.closeReasoning();
    if (!this.message || this.message.closed) {
      const itemId = `msg_${NodeCrypto.randomBytes(10).toString("hex")}`;
      const outputIndex = this.nextOutputIndex++;
      this.message = { itemId, outputIndex, text: "", closed: false };
      this.send("response.output_item.added", {
        output_index: outputIndex,
        item: {
          id: itemId,
          type: "message",
          status: "in_progress",
          role: "assistant",
          content: [],
        },
      });
      this.send("response.content_part.added", {
        item_id: itemId,
        output_index: outputIndex,
        content_index: 0,
        part: { type: "output_text", text: "", annotations: [] },
      });
    }
    this.message.text += delta;
    this.send("response.output_text.delta", {
      item_id: this.message.itemId,
      output_index: this.message.outputIndex,
      content_index: 0,
      delta,
    });
  }

  private drainContentBuffer(flushAll: boolean) {
    while (this.contentBuffer.length > 0) {
      const gemmaIdx = this.contentBuffer.indexOf("<|tool_call>");
      const xmlIdx = this.contentBuffer.indexOf("<tool_call>");
      let openIdx = -1;
      let kind: "gemma" | "xml" = "gemma";
      let openTag = "";
      if (gemmaIdx >= 0 && (xmlIdx < 0 || gemmaIdx <= xmlIdx)) {
        openIdx = gemmaIdx;
        kind = "gemma";
        openTag = "<|tool_call>";
      } else if (xmlIdx >= 0) {
        openIdx = xmlIdx;
        kind = "xml";
        openTag = "<tool_call>";
      }

      if (openIdx < 0) {
        const hold = flushAll ? 0 : trailingTagPrefixLength(this.contentBuffer);
        const safe = this.contentBuffer.slice(0, this.contentBuffer.length - hold);
        if (safe) this.appendRawText(safe);
        this.contentBuffer =
          hold > 0 ? this.contentBuffer.slice(this.contentBuffer.length - hold) : "";
        return;
      }

      if (openIdx > 0) {
        this.appendRawText(this.contentBuffer.slice(0, openIdx));
        this.contentBuffer = this.contentBuffer.slice(openIdx);
      }

      const afterOpen = openTag.length;
      let closeIdx = -1;
      let closeTag = "";
      if (kind === "gemma") {
        const primaryClose = this.contentBuffer.indexOf("<tool_call|>", afterOpen);
        const altClose = this.contentBuffer.indexOf("<|/tool_call>", afterOpen);
        if (primaryClose >= 0 && (altClose < 0 || primaryClose <= altClose)) {
          closeIdx = primaryClose;
          closeTag = "<tool_call|>";
        } else if (altClose >= 0) {
          closeIdx = altClose;
          closeTag = "<|/tool_call>";
        }
      } else {
        closeIdx = this.contentBuffer.indexOf("</tool_call>", afterOpen);
        closeTag = "</tool_call>";
      }

      if (closeIdx < 0) {
        if (flushAll) {
          this.appendRawText(this.contentBuffer);
          this.contentBuffer = "";
        }
        return;
      }

      const inner = this.contentBuffer.slice(afterOpen, closeIdx);
      const rawBlock = this.contentBuffer.slice(0, closeIdx + closeTag.length);
      this.contentBuffer = this.contentBuffer.slice(closeIdx + closeTag.length);

      const parsedCall = parseInlineToolCall(inner, kind, this.knownToolNames);
      if (parsedCall) {
        const index = this.nextInlineToolCallIndex++;
        this.appendToolCall(
          {
            index,
            id: `call_${NodeCrypto.randomBytes(8).toString("hex")}`,
            function: { name: parsedCall.name, arguments: parsedCall.arguments },
          },
          index,
        );
      } else {
        this.appendRawText(rawBlock);
      }
    }
  }

  private appendText(delta: string) {
    if (!delta) return;
    this.contentBuffer += delta;
    this.drainContentBuffer(false);
  }

  private appendToolCall(rawCall: JsonRecord, fallbackIndex: number) {
    this.ensureStarted();
    this.closeReasoning();
    this.closeMessage();
    const index = typeof rawCall.index === "number" ? rawCall.index : fallbackIndex;
    const fn = isRecord(rawCall.function) ? rawCall.function : undefined;
    const nameDelta = asString(fn?.name);
    const argsDelta = asString(fn?.arguments);
    const callIdDelta = asString(rawCall.id);

    let entry = this.toolCalls.get(index);
    if (!entry) {
      const name = nameDelta;
      const isCustom = this.customToolNames.has(name);
      entry = {
        itemId: `${isCustom ? "ctc" : "fc"}_${NodeCrypto.randomBytes(10).toString("hex")}`,
        callId: callIdDelta || `call_${NodeCrypto.randomBytes(8).toString("hex")}`,
        name,
        arguments: "",
        isCustom,
        outputIndex: -1,
        added: false,
      };
      this.toolCalls.set(index, entry);
    } else {
      if (callIdDelta) entry.callId = callIdDelta;
      if (nameDelta) entry.name += nameDelta;
    }

    if (!entry.added && !entry.isCustom && entry.name) {
      entry.outputIndex = this.nextOutputIndex++;
      entry.added = true;
      this.send("response.output_item.added", {
        output_index: entry.outputIndex,
        item: {
          id: entry.itemId,
          type: "function_call",
          status: "in_progress",
          call_id: entry.callId,
          name: entry.name,
          arguments: "",
        },
      });
    }

    if (argsDelta) {
      entry.arguments += argsDelta;
      if (entry.added && !entry.isCustom) {
        this.send("response.function_call_arguments.delta", {
          item_id: entry.itemId,
          output_index: entry.outputIndex,
          delta: argsDelta,
        });
      }
    }
  }

  public pushChunk(chunk: JsonRecord) {
    if (this.finished) return;
    if (typeof chunk.model === "string" && chunk.model.trim()) {
      this.model = chunk.model.trim();
    }
    const normalizedUsage = normalizeUsage(chunk.usage);
    if (normalizedUsage) this.usage = normalizedUsage;

    const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
    const first = choices[0];
    if (!isRecord(first)) return;

    const delta = isRecord(first.delta)
      ? first.delta
      : isRecord(first.message)
        ? first.message
        : undefined;
    if (!delta) return;

    const reasoningDelta =
      asString(delta.reasoning_content) || asString(delta.reasoning) || asString(delta.thinking);
    if (reasoningDelta) this.appendReasoning(reasoningDelta);

    const contentDelta = asString(delta.content);
    if (contentDelta) this.appendText(contentDelta);

    if (Array.isArray(delta.tool_calls)) {
      this.drainContentBuffer(true);
      for (const [idx, rawCall] of delta.tool_calls.entries()) {
        if (isRecord(rawCall)) this.appendToolCall(rawCall, idx);
      }
    }
  }

  public finish(): JsonRecord {
    if (this.finished) {
      return {
        id: this.responseId,
        object: "response",
        created_at: this.createdAt,
        status: "completed",
        model: this.model,
        output: this.completedOutputs,
        ...(this.usage ? { usage: this.usage } : {}),
      };
    }
    this.drainContentBuffer(true);
    this.finished = true;
    this.ensureStarted();
    this.closeReasoning();
    this.closeMessage();

    const orderedCalls = [...this.toolCalls.entries()].sort((a, b) => a[0] - b[0]);
    for (const [, call] of orderedCalls) {
      const isCustom = call.isCustom || this.customToolNames.has(call.name);
      if (isCustom) {
        const outputIndex = this.nextOutputIndex++;
        const input = unwrapCustomToolInput(call.arguments);
        this.send("response.output_item.added", {
          output_index: outputIndex,
          item: {
            id: call.itemId,
            type: "custom_tool_call",
            status: "in_progress",
            call_id: call.callId,
            name: call.name,
            input: "",
          },
        });
        if (input) {
          this.send("response.custom_tool_call_input.delta", {
            item_id: call.itemId,
            output_index: outputIndex,
            delta: input,
          });
        }
        this.send("response.custom_tool_call_input.done", {
          item_id: call.itemId,
          output_index: outputIndex,
          input,
        });
        const item: JsonRecord = {
          id: call.itemId,
          type: "custom_tool_call",
          status: "completed",
          call_id: call.callId,
          name: call.name,
          input,
        };
        this.completedOutputs.push(item);
        this.send("response.output_item.done", { output_index: outputIndex, item });
      } else {
        if (!call.added) {
          call.outputIndex = this.nextOutputIndex++;
          call.added = true;
          this.send("response.output_item.added", {
            output_index: call.outputIndex,
            item: {
              id: call.itemId,
              type: "function_call",
              status: "in_progress",
              call_id: call.callId,
              name: call.name,
              arguments: "",
            },
          });
          if (call.arguments) {
            this.send("response.function_call_arguments.delta", {
              item_id: call.itemId,
              output_index: call.outputIndex,
              delta: call.arguments,
            });
          }
        }
        this.send("response.function_call_arguments.done", {
          item_id: call.itemId,
          output_index: call.outputIndex,
          arguments: call.arguments,
        });
        const item: JsonRecord = {
          id: call.itemId,
          type: "function_call",
          status: "completed",
          call_id: call.callId,
          name: call.name,
          arguments: call.arguments,
        };
        this.completedOutputs.push(item);
        this.send("response.output_item.done", { output_index: call.outputIndex, item });
      }
    }

    const finalResponse: JsonRecord = {
      id: this.responseId,
      object: "response",
      created_at: this.createdAt,
      status: "completed",
      model: this.model,
      output: this.completedOutputs,
      ...(this.usage ? { usage: this.usage } : {}),
    };
    this.send("response.completed", { response: finalResponse });
    return finalResponse;
  }
}

function constantTimeBearerMatch(header: string | undefined, expectedToken: string): boolean {
  if (!header?.startsWith("Bearer ")) return false;
  const received = Buffer.from(header.slice("Bearer ".length));
  const expected = Buffer.from(expectedToken);
  if (received.length !== expected.length) return false;
  return NodeCrypto.timingSafeEqual(received, expected);
}

async function readRequestBody(req: NodeHttp.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > MAX_REQUEST_BYTES) {
      throw new Error("Request body too large.");
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function writeJsonError(
  res: NodeHttp.ServerResponse,
  statusCode: number,
  message: string,
  code = "bridge_error",
) {
  if (res.headersSent) {
    res.end();
    return;
  }
  const body = JSON.stringify({
    error: { message, type: "api_error", param: "", code },
  });
  res.writeHead(statusCode, { "Content-Type": "application/json; charset=utf-8" });
  res.end(body);
}

async function postChatCompletions(input: {
  readonly upstreamBaseUrl: string;
  readonly apiKey: string;
  readonly body: JsonRecord;
  readonly signal: AbortSignal;
}) {
  // oxlint-disable-next-line effecttsgo/global-fetch -- Imperative Node HTTP proxy streams raw SSE frames outside Effect.
  return globalThis.fetch(`${input.upstreamBaseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${input.apiKey}`,
      "Content-Type": "application/json",
      Accept:
        input.body.stream === false ? "application/json" : "text/event-stream, application/json",
    },
    body: JSON.stringify(input.body),
    signal: input.signal,
  });
}

async function handleResponsesRequest(
  req: NodeHttp.IncomingMessage,
  res: NodeHttp.ServerResponse,
  upstreamBaseUrl: string,
  upstreamApiKey: string,
) {
  let rawBody: string;
  try {
    rawBody = await readRequestBody(req);
  } catch (error) {
    writeJsonError(
      res,
      413,
      error instanceof Error ? error.message : "Could not read request body.",
    );
    return;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    writeJsonError(res, 400, "Invalid JSON payload.", "invalid_json");
    return;
  }
  if (!isRecord(parsed)) {
    writeJsonError(res, 400, "Expected JSON object payload.", "invalid_request");
    return;
  }

  const translated = responsesRequestToChatRequest(parsed);
  const controller = new AbortController();
  const onClose = () => controller.abort();
  req.on("close", onClose);

  try {
    let upstreamRes = await postChatCompletions({
      upstreamBaseUrl,
      apiKey: upstreamApiKey,
      body: translated.chatBody,
      signal: controller.signal,
    });

    if ((upstreamRes.status === 400 || upstreamRes.status === 422) && !controller.signal.aborted) {
      const firstErrorText = await upstreamRes.text();
      if (translated.chatBody.stream_options && /stream_options/i.test(firstErrorText)) {
        const { stream_options: _ignored, ...withoutStreamOptions } = translated.chatBody;
        upstreamRes = await postChatCompletions({
          upstreamBaseUrl,
          apiKey: upstreamApiKey,
          body: withoutStreamOptions,
          signal: controller.signal,
        });
      } else if (translated.chatBody.tools) {
        if (hasToolHistoryMessages(translated.chatBody)) {
          // Some gateways accept `tools` on turn 1 but reject `role: "tool"` history on turn 2;
          // flatten tool history into text while keeping `tools` before dropping tools entirely.
          upstreamRes = await postChatCompletions({
            upstreamBaseUrl,
            apiKey: upstreamApiKey,
            body: flattenToolHistoryKeepTools(translated.chatBody),
            signal: controller.signal,
          });
        }
        if (
          (upstreamRes.status === 400 || upstreamRes.status === 422) &&
          !controller.signal.aborted
        ) {
          // Retry once without tools so chat-only / uncensored / E2EE models that reject
          // function calling can still answer instead of failing with request_rejected.
          upstreamRes = await postChatCompletions({
            upstreamBaseUrl,
            apiKey: upstreamApiKey,
            body: stripToolsFromChatRequest(translated.chatBody),
            signal: controller.signal,
          });
        }
      } else {
        res.writeHead(upstreamRes.status, {
          "Content-Type":
            upstreamRes.headers.get("content-type") ?? "application/json; charset=utf-8",
        });
        res.end(firstErrorText);
        return;
      }
    }

    if (!upstreamRes.ok) {
      const errorBody = await upstreamRes.text();
      res.writeHead(upstreamRes.status, {
        "Content-Type":
          upstreamRes.headers.get("content-type") ?? "application/json; charset=utf-8",
      });
      res.end(errorBody);
      return;
    }

    const contentType = (upstreamRes.headers.get("content-type") ?? "").toLowerCase();
    const isSse = translated.stream && contentType.includes("text/event-stream");

    if (!translated.stream) {
      const jsonText = await upstreamRes.text();
      let payload: unknown;
      try {
        payload = JSON.parse(jsonText);
      } catch {
        writeJsonError(res, 502, "Upstream returned invalid JSON.", "bad_gateway");
        return;
      }
      const translator = new ChatToResponsesStreamTranslator({
        model: translated.model,
        customToolNames: translated.customToolNames,
        knownToolNames: translated.knownToolNames,
        emit: () => {},
      });
      if (isRecord(payload)) translator.pushChunk(payload);
      const completed = translator.finish();
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(completed));
      return;
    }

    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    });

    const translator = new ChatToResponsesStreamTranslator({
      model: translated.model,
      customToolNames: translated.customToolNames,
      knownToolNames: translated.knownToolNames,
      emit: (eventType, payload) => {
        if (!res.writableEnded) {
          res.write(`event: ${eventType}\ndata: ${JSON.stringify(payload)}\n\n`);
        }
      },
    });

    if (!isSse) {
      const jsonText = await upstreamRes.text();
      try {
        const payload: unknown = JSON.parse(jsonText);
        if (isRecord(payload)) translator.pushChunk(payload);
      } catch {
        // Ignore malformed fallback body and finish cleanly.
      }
      translator.finish();
      res.end();
      return;
    }

    const bodyStream = upstreamRes.body;
    if (!bodyStream) {
      translator.finish();
      res.end();
      return;
    }

    const decoder = new TextDecoder();
    let buffer = "";
    const reader = bodyStream.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? "";
        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line.startsWith("data:")) continue;
          const data = line.slice("data:".length).trim();
          if (!data || data === "[DONE]") continue;
          try {
            const parsedChunk: unknown = JSON.parse(data);
            if (isRecord(parsedChunk)) translator.pushChunk(parsedChunk);
          } catch {
            // Skip malformed SSE data frames.
          }
        }
      }
      if (buffer.trim().startsWith("data:")) {
        const data = buffer.trim().slice("data:".length).trim();
        if (data && data !== "[DONE]") {
          try {
            const parsedChunk: unknown = JSON.parse(data);
            if (isRecord(parsedChunk)) translator.pushChunk(parsedChunk);
          } catch {}
        }
      }
    } finally {
      reader.releaseLock();
    }

    translator.finish();
    if (!res.writableEnded) res.end();
  } catch (error) {
    if (controller.signal.aborted || res.writableEnded) {
      if (!res.writableEnded) res.end();
      return;
    }
    writeJsonError(
      res,
      502,
      error instanceof Error ? error.message : "Failed to reach upstream Chat Completions API.",
      "upstream_error",
    );
  } finally {
    req.off("close", onClose);
  }
}

async function handleModelsRequest(
  req: NodeHttp.IncomingMessage,
  res: NodeHttp.ServerResponse,
  upstreamBaseUrl: string,
  upstreamApiKey: string,
) {
  const controller = new AbortController();
  const onClose = () => controller.abort();
  req.on("close", onClose);
  try {
    // oxlint-disable-next-line effecttsgo/global-fetch -- Imperative Node HTTP proxy forwards raw model list outside Effect.
    const upstreamRes = await globalThis.fetch(`${upstreamBaseUrl}/v1/models`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${upstreamApiKey}`,
        Accept: "application/json",
      },
      signal: controller.signal,
    });
    const text = await upstreamRes.text();
    res.writeHead(upstreamRes.status, {
      "Content-Type": upstreamRes.headers.get("content-type") ?? "application/json; charset=utf-8",
    });
    res.end(text);
  } catch (error) {
    if (!controller.signal.aborted && !res.writableEnded) {
      writeJsonError(
        res,
        502,
        error instanceof Error ? error.message : "Failed to list upstream models.",
        "upstream_error",
      );
    }
  } finally {
    req.off("close", onClose);
  }
}

export interface Sub2ApiChatBridge {
  readonly baseUrl: string;
  readonly localToken: string;
}

/**
 * Starts a scoped loopback HTTP bridge translating Codex `/v1/responses` calls to an
 * upstream `/v1/chat/completions` gateway. Automatically closes when the scope ends.
 */
export const startSub2ApiChatBridge = Effect.fn("Sub2Api.startChatBridge")(function* (input: {
  readonly upstreamUrl: string;
  readonly apiKey: string;
}): Effect.fn.Return<Sub2ApiChatBridge, Sub2ApiChatBridgeError, Scope.Scope> {
  const localToken = NodeCrypto.randomBytes(32).toString("hex");
  const upstreamBaseUrl = input.upstreamUrl.replace(/\/+$/u, "");

  const server = yield* Effect.acquireRelease(
    Effect.callback<NodeHttp.Server, Sub2ApiChatBridgeError>((resume) => {
      const httpServer = NodeHttp.createServer((req, res) => {
        if (!constantTimeBearerMatch(req.headers.authorization, localToken)) {
          writeJsonError(res, 401, "Unauthorized bridge request.", "unauthorized");
          return;
        }
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        if (
          req.method === "POST" &&
          (url.pathname === "/v1/responses" || url.pathname === "/responses")
        ) {
          void handleResponsesRequest(req, res, upstreamBaseUrl, input.apiKey);
          return;
        }
        if (req.method === "GET" && (url.pathname === "/v1/models" || url.pathname === "/models")) {
          void handleModelsRequest(req, res, upstreamBaseUrl, input.apiKey);
          return;
        }
        writeJsonError(
          res,
          404,
          `Unsupported bridge path: ${req.method} ${url.pathname}`,
          "not_found",
        );
      });
      httpServer.once("error", (error) => {
        resume(
          Effect.fail(
            new Sub2ApiChatBridgeError({
              message: error.message,
              cause: error,
            }),
          ),
        );
      });
      httpServer.listen(0, "127.0.0.1", () => {
        resume(Effect.succeed(httpServer));
      });
    }),
    (httpServer) =>
      Effect.callback<void>((resume) => {
        httpServer.close(() => resume(Effect.void));
        httpServer.closeAllConnections?.();
      }),
  );

  const address = server.address();
  if (!address || typeof address === "string") {
    return yield* new Sub2ApiChatBridgeError({
      message: "Could not determine Sub2API chat bridge address.",
    });
  }
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    localToken,
  };
});
