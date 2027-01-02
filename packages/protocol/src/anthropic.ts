import {
  CortexError,
  type CanonicalContentPart,
  type CanonicalEvent,
  type CanonicalMessage,
  type CanonicalRequest,
  type ToolCall,
  type ToolSpec,
} from "@cortex/contracts";
import { normalizeEffortInput } from "./effort-map.ts";
import { deriveSessionHint } from "./session-hint.ts";

function ensureMsgId(id: string): string {
  return id.startsWith("msg_") ? id : `msg_${id}`;
}

function safeJsonParseObject(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function extractToolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return (content as Array<Record<string, unknown>>)
      .map((b) => {
        if (typeof b === "string") return b;
        if (b && typeof b === "object" && typeof b.text === "string") return b.text;
        return JSON.stringify(b);
      })
      .join("\n");
  }
  if (content == null) return "";
  return JSON.stringify(content);
}

function convertAnthropicImage(part: Record<string, unknown>): CanonicalContentPart | null {
  const src = part.source;
  if (!src || typeof src !== "object" || Array.isArray(src)) return null;
  const s = src as Record<string, unknown>;
  if (s.type === "base64" && typeof s.data === "string") {
    const mediaType = typeof s.media_type === "string" ? s.media_type : "image/png";
    return { type: "image_url", imageUrl: `data:${mediaType};base64,${s.data}` };
  }
  if (s.type === "url" && typeof s.url === "string") {
    return { type: "image_url", imageUrl: s.url };
  }
  return null;
}

function mapAnthropicToolChoice(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const tc = raw as Record<string, unknown>;
  if (tc.type === "auto") return "auto";
  if (tc.type === "any") return "required";
  if (tc.type === "none") return "none";
  if (tc.type === "tool" && typeof tc.name === "string" && tc.name) {
    return { type: "function", function: { name: tc.name } };
  }
  return undefined;
}

export function decodeAnthropicMessagesRequest(
  body: Record<string, unknown>,
  meta?: { cwd?: string; clientKeyId?: string; sessionHint?: string },
): CanonicalRequest {
  const model = typeof body.model === "string" ? body.model.trim() : "";
  if (!model) throw new CortexError("invalid_request", "缺少必填字段 model", { details: { param: "model" } });

  if (
    body.max_tokens !== undefined &&
    (typeof body.max_tokens !== "number" || !Number.isInteger(body.max_tokens) || body.max_tokens <= 0)
  ) {
    throw new CortexError("invalid_request", "max_tokens 必须为正整数", {
      details: { param: "max_tokens" },
    });
  }

  const systemText =
    typeof body.system === "string"
      ? body.system
      : Array.isArray(body.system)
        ? (body.system as Array<{ text?: string }>)
            .map((b) => (b && typeof b.text === "string" ? b.text : ""))
            .filter(Boolean)
            .join("\n")
        : undefined;

  const messages: CanonicalMessage[] = [];
  if (systemText && systemText.trim()) {
    messages.push({ role: "system", content: systemText });
  }

  const rawMsgs = Array.isArray(body.messages) ? body.messages : [];
  for (const rm of rawMsgs) {
    if (!rm || typeof rm !== "object") continue;
    const m = rm as Record<string, unknown>;
    const role = (m.role === "assistant" ? "assistant" : "user") as CanonicalMessage["role"];

    if (typeof m.content === "string") {
      messages.push({ role, content: m.content });
      continue;
    }
    if (!Array.isArray(m.content)) {
      messages.push({ role, content: "" });
      continue;
    }

    const blocks = m.content as Array<Record<string, unknown>>;
    if (role === "assistant") {
      let text = "";
      let reasoning = "";
      const toolCalls: ToolCall[] = [];
      for (const b of blocks) {
        if (!b || typeof b !== "object") continue;
        if (b.type === "thinking" && typeof b.thinking === "string") {
          reasoning += b.thinking;
        } else if (b.type === "text" || (typeof b.text === "string" && !b.type)) {
          text += String(b.text ?? "");
        } else if (b.type === "tool_use") {
          toolCalls.push({
            id: typeof b.id === "string" && b.id ? b.id : `toolu_${toolCalls.length + 1}`,
            name: String(b.name ?? ""),
            arguments: JSON.stringify(b.input ?? {}),
          });
        }
      }
      messages.push({
        role: "assistant",
        content: text,
        ...(reasoning ? { reasoningContent: reasoning } : {}),
        ...(toolCalls.length > 0 ? { toolCalls } : {}),
      });
    } else {
      const toolResults: CanonicalMessage[] = [];
      const parts: CanonicalContentPart[] = [];
      let hasNonText = false;
      for (const b of blocks) {
        if (!b || typeof b !== "object") continue;
        if (b.type === "tool_result") {
          toolResults.push({
            role: "tool",
            toolCallId: String(b.tool_use_id ?? ""),
            content: extractToolResultText(b.content),
          });
        } else if (b.type === "image") {
          const img = convertAnthropicImage(b);
          if (img) {
            hasNonText = true;
            parts.push(img);
          }
        } else if (b.type === "text" || typeof b.text === "string") {
          parts.push({ type: "text", text: String(b.text ?? "") });
        }
      }
      for (const tr of toolResults) messages.push(tr);
      if (parts.length > 0 || toolResults.length === 0) {
        if (hasNonText) {
          messages.push({ role: "user", content: parts });
        } else {
          messages.push({ role: "user", content: parts.map((p) => p.text ?? "").join("") });
        }
      }
    }
  }

  const tools: ToolSpec[] | undefined = Array.isArray(body.tools)
    ? (body.tools as Array<Record<string, unknown>>)
        .filter((t) => t && typeof t === "object" && typeof t.name === "string" && t.name)
        .map((t) => ({
          name: String(t.name),
          ...(typeof t.description === "string" ? { description: t.description } : {}),
          ...(t.input_schema && typeof t.input_schema === "object"
            ? { parameters: t.input_schema as Record<string, unknown> }
            : {}),
        }))
    : undefined;

  const thinking = body.thinking as { type?: string; budget_tokens?: number } | undefined;
  const outputConfig =
    body.output_config && typeof body.output_config === "object"
      ? (body.output_config as { effort?: unknown })
      : undefined;
  const rawEffort =
    thinking?.type === "disabled"
      ? "off"
      : outputConfig?.effort ??
        (thinking?.type === "adaptive" ? "high" : thinking?.budget_tokens);
  const eff = normalizeEffortInput(rawEffort);

  return {
    protocol: "anthropic_messages",
    model,
    messages,
    systemText: undefined,
    tools: tools && tools.length > 0 ? tools : undefined,
    toolChoice: mapAnthropicToolChoice(body.tool_choice),
    stream: body.stream === true,
    maxTokens: typeof body.max_tokens === "number" ? body.max_tokens : undefined,
    temperature:
      typeof body.temperature === "number" && Number.isFinite(body.temperature)
        ? body.temperature
        : undefined,
    topP:
      typeof body.top_p === "number" && Number.isFinite(body.top_p) ? body.top_p : undefined,
    effort: eff.effort,
    thinkingDisabled: eff.thinkingDisabled,
    cwd: meta?.cwd,
    clientKeyId: meta?.clientKeyId,
    callerSessionHint: deriveSessionHint(messages, meta?.sessionHint, meta?.cwd),
  };
}

function mapStopReason(
  finishReason: "stop" | "tool_calls" | "length",
  hasToolCalls: boolean,
): "end_turn" | "tool_use" | "max_tokens" {
  if (finishReason === "length") return "max_tokens";
  if (hasToolCalls || finishReason === "tool_calls") return "tool_use";
  return "end_turn";
}

function buildAnthropicUsage(
  promptTokens: number,
  outputTokens: number,
  cachedTokens: number | undefined,
): Record<string, unknown> {
  const totalPrompt = Math.max(0, promptTokens);
  const safeCached =
    cachedTokens !== undefined ? Math.min(Math.max(0, cachedTokens), totalPrompt) : undefined;
  const uncachedInput =
    safeCached !== undefined ? Math.max(0, totalPrompt - safeCached) : totalPrompt;
  return {
    input_tokens: uncachedInput,
    output_tokens: Math.max(0, outputTokens),
    ...(safeCached !== undefined ? { cache_read_input_tokens: safeCached } : {}),
  };
}

export function encodeAnthropicMessage(
  id: string,
  model: string,
  events: CanonicalEvent[],
): Record<string, unknown> {
  const msgId = ensureMsgId(id);
  let text = "";
  let reasoning = "";
  let finishReason: "stop" | "tool_calls" | "length" = "stop";
  const toolCalls: ToolCall[] = [];
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedTokens: number | undefined;

  for (const ev of events) {
    if (ev.type === "text_delta") text += ev.text;
    else if (ev.type === "reasoning_delta") reasoning += ev.text;
    else if (ev.type === "tool_call") toolCalls.push(ev.call);
    else if (ev.type === "usage") {
      inputTokens = ev.usage.promptTokens;
      outputTokens = ev.usage.completionTokens;
      if (ev.usage.cachedTokens !== undefined) cachedTokens = ev.usage.cachedTokens;
    } else if (ev.type === "done") {
      finishReason = ev.finishReason;
    }
  }

  const content: Array<Record<string, unknown>> = [];
  if (reasoning) {
    content.push({ type: "thinking", thinking: reasoning, signature: "" });
  }
  if (text || toolCalls.length === 0) {
    content.push({ type: "text", text });
  }
  for (const tc of toolCalls) {
    content.push({
      type: "tool_use",
      id: tc.id,
      name: tc.name,
      input: safeJsonParseObject(tc.arguments),
    });
  }

  return {
    id: msgId,
    type: "message",
    role: "assistant",
    model,
    content,
    stop_reason: mapStopReason(finishReason, toolCalls.length > 0),
    stop_sequence: null,
    usage: buildAnthropicUsage(inputTokens, outputTokens, cachedTokens),
  };
}

function sseEvent(event: string, data: Record<string, unknown>): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

/**
 * Stateful Anthropic Messages SSE encoder (no `[DONE]` marker).
 * Emits message_start -> content_block_start/delta/stop -> message_delta -> message_stop.
 */
export function createAnthropicSseEncoder(id: string, model: string): {
  start(): string;
  push(ev: CanonicalEvent): string;
  finish(): string;
} {
  const msgId = ensureMsgId(id);
  let started = false;
  let finished = false;
  let nextIndex = 0;
  let openBlock: { index: number; kind: "thinking" | "text" } | null = null;
  let sawToolCall = false;
  let finishReason: "stop" | "tool_calls" | "length" = "stop";
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedTokens: number | undefined;

  const closeOpenBlock = (): string => {
    if (!openBlock) return "";
    let out = "";
    if (openBlock.kind === "thinking") {
      out += sseEvent("content_block_delta", {
        type: "content_block_delta",
        index: openBlock.index,
        delta: { type: "signature_delta", signature: "" },
      });
    }
    out += sseEvent("content_block_stop", {
      type: "content_block_stop",
      index: openBlock.index,
    });
    openBlock = null;
    return out;
  };

  const ensureStart = (): string => {
    if (started) return "";
    started = true;
    return sseEvent("message_start", {
      type: "message_start",
      message: {
        id: msgId,
        type: "message",
        role: "assistant",
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: {
          input_tokens: 0,
          output_tokens: 0,
        },
      },
    });
  };

  const emitFinish = (): string => {
    if (finished) return "";
    finished = true;
    let out = ensureStart();
    out += closeOpenBlock();
    out += sseEvent("message_delta", {
      type: "message_delta",
      delta: {
        stop_reason: mapStopReason(finishReason, sawToolCall),
        stop_sequence: null,
      },
      usage: buildAnthropicUsage(inputTokens, outputTokens, cachedTokens),
    });
    out += sseEvent("message_stop", { type: "message_stop" });
    return out;
  };

  return {
    start: ensureStart,
    push(ev: CanonicalEvent): string {
      if (finished) return "";
      let out = ensureStart();
      if (ev.type === "reasoning_delta") {
        if (!ev.text) return out;
        if (!openBlock || openBlock.kind !== "thinking") {
          out += closeOpenBlock();
          const idx = nextIndex++;
          openBlock = { index: idx, kind: "thinking" };
          out += sseEvent("content_block_start", {
            type: "content_block_start",
            index: idx,
            content_block: { type: "thinking", thinking: "" },
          });
        }
        out += sseEvent("content_block_delta", {
          type: "content_block_delta",
          index: openBlock.index,
          delta: { type: "thinking_delta", thinking: ev.text },
        });
        return out;
      }
      if (ev.type === "text_delta") {
        if (!ev.text) return out;
        if (!openBlock || openBlock.kind !== "text") {
          out += closeOpenBlock();
          const idx = nextIndex++;
          openBlock = { index: idx, kind: "text" };
          out += sseEvent("content_block_start", {
            type: "content_block_start",
            index: idx,
            content_block: { type: "text", text: "" },
          });
        }
        out += sseEvent("content_block_delta", {
          type: "content_block_delta",
          index: openBlock.index,
          delta: { type: "text_delta", text: ev.text },
        });
        return out;
      }
      if (ev.type === "tool_call") {
        sawToolCall = true;
        out += closeOpenBlock();
        const idx = nextIndex++;
        out += sseEvent("content_block_start", {
          type: "content_block_start",
          index: idx,
          content_block: {
            type: "tool_use",
            id: ev.call.id,
            name: ev.call.name,
            input: {},
          },
        });
        out += sseEvent("content_block_delta", {
          type: "content_block_delta",
          index: idx,
          delta: {
            type: "input_json_delta",
            partial_json: ev.call.arguments || "{}",
          },
        });
        out += sseEvent("content_block_stop", {
          type: "content_block_stop",
          index: idx,
        });
        return out;
      }
      if (ev.type === "usage") {
        inputTokens = ev.usage.promptTokens;
        outputTokens = ev.usage.completionTokens;
        if (ev.usage.cachedTokens !== undefined) cachedTokens = ev.usage.cachedTokens;
        return out;
      }
      if (ev.type === "done") {
        finishReason = ev.finishReason;
        return out;
      }
      return out;
    },
    finish: emitFinish,
  };
}
