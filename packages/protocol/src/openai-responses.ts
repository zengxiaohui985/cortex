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

function ensureRespId(id: string): string {
  return id.startsWith("resp_") ? id : `resp_${id}`;
}

function mapResponsesContentParts(raw: unknown): string | CanonicalContentPart[] {
  if (typeof raw === "string") return raw;
  if (!Array.isArray(raw)) return "";
  const parts: CanonicalContentPart[] = [];
  let hasNonText = false;
  for (const part of raw) {
    if (typeof part === "string") {
      parts.push({ type: "text", text: part });
      continue;
    }
    if (!part || typeof part !== "object") continue;
    const p = part as Record<string, unknown>;
    const pType = typeof p.type === "string" ? p.type : "";
    if (pType === "input_text" || pType === "output_text" || pType === "text" || !pType) {
      parts.push({ type: "text", text: String(p.text ?? "") });
    } else if (pType === "input_image" && typeof p.image_url === "string") {
      hasNonText = true;
      parts.push({ type: "image_url", imageUrl: p.image_url });
    } else {
      throw new CortexError("invalid_request", `Responses 输入暂不支持内容类型: ${pType}`, {
        details: { param: "input" },
      });
    }
  }
  if (hasNonText) return parts;
  return parts.map((p) => p.text ?? "").join("");
}

function mapResponsesTools(raw: unknown): ToolSpec[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const tools: ToolSpec[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const t = item as Record<string, unknown>;
    const fn =
      t.function && typeof t.function === "object"
        ? (t.function as Record<string, unknown>)
        : t;
    const name = typeof fn.name === "string" ? fn.name : "";
    if (!name) continue;
    tools.push({
      name,
      ...(typeof fn.description === "string" ? { description: fn.description } : {}),
      ...(fn.parameters && typeof fn.parameters === "object"
        ? { parameters: fn.parameters as Record<string, unknown> }
        : {}),
    });
  }
  return tools.length > 0 ? tools : undefined;
}

export function decodeOpenAIResponsesRequest(
  body: Record<string, unknown>,
  meta?: { cwd?: string; clientKeyId?: string; sessionHint?: string },
): CanonicalRequest {
  const model = typeof body.model === "string" ? body.model.trim() : "";
  if (!model) {
    throw new CortexError("invalid_request", "缺少必填字段 model", { details: { param: "model" } });
  }

  if (typeof body.previous_response_id === "string" && body.previous_response_id.trim()) {
    throw new CortexError(
      "invalid_request",
      "暂不支持 previous_response_id，请传入完整对话 input",
      { details: { param: "previous_response_id" } },
    );
  }

  const messages: CanonicalMessage[] = [];
  const instructions = typeof body.instructions === "string" ? body.instructions : undefined;
  if (instructions && instructions.trim()) {
    messages.push({ role: "system", content: instructions });
  }

  if (typeof body.input === "string") {
    messages.push({ role: "user", content: body.input });
  } else if (Array.isArray(body.input)) {
    for (const item of body.input) {
      if (typeof item === "string") {
        messages.push({ role: "user", content: item });
        continue;
      }
      if (!item || typeof item !== "object") continue;
      const it = item as Record<string, unknown>;
      const itType = typeof it.type === "string" ? it.type : undefined;

      if (itType === "function_call") {
        const callId = String(it.call_id ?? it.id ?? `call_${Date.now()}`);
        const name = String(it.name ?? "");
        const args =
          typeof it.arguments === "string" ? it.arguments : JSON.stringify(it.arguments ?? {});
        const call: ToolCall = { id: callId, name, arguments: args };
        const prev = messages[messages.length - 1];
        if (prev && prev.role === "assistant") {
          if (!prev.toolCalls) prev.toolCalls = [];
          prev.toolCalls.push(call);
        } else {
          messages.push({ role: "assistant", content: "", toolCalls: [call] });
        }
        continue;
      }

      if (itType === "function_call_output") {
        const callId = String(it.call_id ?? "");
        const out =
          typeof it.output === "string" ? it.output : JSON.stringify(it.output ?? "");
        messages.push({ role: "tool", toolCallId: callId, content: out });
        continue;
      }

      if (itType === "reasoning") {
        continue;
      }

      if (itType && itType !== "message") {
        throw new CortexError("invalid_request", `Responses input 暂不支持 item 类型: ${itType}`, {
          details: { param: "input" },
        });
      }

      const roleRaw = typeof it.role === "string" ? it.role : "user";
      const role: CanonicalMessage["role"] =
        roleRaw === "assistant" || roleRaw === "system" || roleRaw === "developer" || roleRaw === "tool"
          ? roleRaw
          : "user";
      messages.push({
        role,
        content: mapResponsesContentParts(it.content),
      });
    }
  }

  const reasoningObj = body.reasoning as { effort?: unknown } | undefined;
  const outputConfig =
    body.output_config && typeof body.output_config === "object"
      ? (body.output_config as { effort?: unknown })
      : undefined;
  const eff = normalizeEffortInput(reasoningObj?.effort ?? outputConfig?.effort);

  const normalizeResponsesToolChoice = (raw: unknown): unknown => {
    if (raw === undefined || raw === null) return undefined;
    if (typeof raw === "string") return raw;
    if (typeof raw === "object" && !Array.isArray(raw)) {
      const obj = raw as Record<string, unknown>;
      if (obj.type === "function") {
        if (typeof obj.name === "string" && obj.name.trim()) {
          return { type: "function", function: { name: obj.name.trim() } };
        }
        const fn =
          obj.function && typeof obj.function === "object"
            ? (obj.function as Record<string, unknown>)
            : null;
        if (fn && typeof fn.name === "string" && fn.name.trim()) {
          return { type: "function", function: { name: fn.name.trim() } };
        }
      }
    }
    return raw;
  };

  return {
    protocol: "openai_responses",
    model,
    messages,
    systemText: undefined,
    tools: mapResponsesTools(body.tools),
    toolChoice: normalizeResponsesToolChoice(body.tool_choice),
    stream: body.stream === true,
    maxTokens:
      typeof body.max_output_tokens === "number" &&
      Number.isFinite(body.max_output_tokens) &&
      body.max_output_tokens > 0
        ? Math.floor(body.max_output_tokens)
        : undefined,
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

function buildResponsesUsage(
  inputTokens: number,
  outputTokens: number,
  cachedTokens: number | undefined,
): Record<string, unknown> {
  return {
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    total_tokens: inputTokens + outputTokens,
    ...(cachedTokens !== undefined
      ? { input_tokens_details: { cached_tokens: cachedTokens } }
      : {}),
  };
}

export function encodeOpenAIResponsesResult(
  id: string,
  model: string,
  events: CanonicalEvent[],
): Record<string, unknown> {
  const respId = ensureRespId(id);
  const createdAt = Math.floor(Date.now() / 1000);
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

  const output: Array<Record<string, unknown>> = [];
  if (reasoning) {
    output.push({
      id: `rs_${respId.slice(5)}`,
      type: "reasoning",
      summary: [{ type: "summary_text", text: reasoning }],
      status: "completed",
    });
  }
  if (text || toolCalls.length === 0) {
    output.push({
      id: `msg_${respId.slice(5)}`,
      type: "message",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text, annotations: [] }],
    });
  }
  for (let i = 0; i < toolCalls.length; i += 1) {
    const tc = toolCalls[i];
    output.push({
      id: `fc_${respId.slice(5)}_${i}`,
      type: "function_call",
      call_id: tc.id,
      name: tc.name,
      arguments: tc.arguments || "{}",
      status: "completed",
    });
  }

  return {
    id: respId,
    object: "response",
    created_at: createdAt,
    status: finishReason === "length" ? "incomplete" : "completed",
    ...(finishReason === "length" ? { incomplete_details: { reason: "max_output_tokens" } } : {}),
    model,
    output,
    usage: buildResponsesUsage(inputTokens, outputTokens, cachedTokens),
  };
}

function sseEvent(event: string, data: Record<string, unknown>): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

/**
 * Stateful OpenAI Responses API SSE encoder (ends with `response.completed`, NO `[DONE]`).
 */
export function createOpenAIResponsesSseEncoder(id: string, model: string): {
  start(): string;
  push(ev: CanonicalEvent): string;
  finish(): string;
} {
  const respId = ensureRespId(id);
  const createdAt = Math.floor(Date.now() / 1000);
  let started = false;
  let finished = false;
  let nextOutputIndex = 0;
  let openReasoning: { outputIndex: number; itemId: string; text: string } | null = null;
  let openMessage: { outputIndex: number; itemId: string; text: string } | null = null;
  const completedOutput: Array<Record<string, unknown>> = [];
  let finishReason: "stop" | "tool_calls" | "length" = "stop";
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedTokens: number | undefined;
  let fcCounter = 0;

  const baseResponse = (status: string, output: Array<Record<string, unknown>>) => ({
    id: respId,
    object: "response",
    created_at: createdAt,
    status,
    model,
    output,
    usage: buildResponsesUsage(inputTokens, outputTokens, cachedTokens),
  });

  const ensureStart = (): string => {
    if (started) return "";
    started = true;
    return (
      sseEvent("response.created", {
        type: "response.created",
        response: baseResponse("in_progress", []),
      }) +
      sseEvent("response.in_progress", {
        type: "response.in_progress",
        response: baseResponse("in_progress", []),
      })
    );
  };

  const closeReasoning = (): string => {
    if (!openReasoning) return "";
    const cur = openReasoning;
    openReasoning = null;
    const item = {
      id: cur.itemId,
      type: "reasoning",
      summary: [{ type: "summary_text", text: cur.text }],
      status: "completed",
    };
    completedOutput.push(item);
    return (
      sseEvent("response.reasoning_summary_text.done", {
        type: "response.reasoning_summary_text.done",
        item_id: cur.itemId,
        output_index: cur.outputIndex,
        summary_index: 0,
        text: cur.text,
      }) +
      sseEvent("response.output_item.done", {
        type: "response.output_item.done",
        output_index: cur.outputIndex,
        item,
      })
    );
  };

  const closeMessage = (): string => {
    if (!openMessage) return "";
    const cur = openMessage;
    openMessage = null;
    const item = {
      id: cur.itemId,
      type: "message",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text: cur.text, annotations: [] }],
    };
    completedOutput.push(item);
    return (
      sseEvent("response.output_text.done", {
        type: "response.output_text.done",
        item_id: cur.itemId,
        output_index: cur.outputIndex,
        content_index: 0,
        text: cur.text,
      }) +
      sseEvent("response.content_part.done", {
        type: "response.content_part.done",
        item_id: cur.itemId,
        output_index: cur.outputIndex,
        content_index: 0,
        part: { type: "output_text", text: cur.text, annotations: [] },
      }) +
      sseEvent("response.output_item.done", {
        type: "response.output_item.done",
        output_index: cur.outputIndex,
        item,
      })
    );
  };

  const emitFinish = (): string => {
    if (finished) return "";
    finished = true;
    let out = ensureStart();
    out += closeReasoning();
    out += closeMessage();
    const status = finishReason === "length" ? "incomplete" : "completed";
    const terminalEvent = finishReason === "length" ? "response.incomplete" : "response.completed";
    const finalResponse = {
      ...baseResponse(status, completedOutput),
      ...(finishReason === "length"
        ? { incomplete_details: { reason: "max_output_tokens" } }
        : {}),
    };
    out += sseEvent(terminalEvent, {
      type: terminalEvent,
      response: finalResponse,
    });
    return out;
  };

  return {
    start: ensureStart,
    push(ev: CanonicalEvent): string {
      if (finished) return "";
      let out = ensureStart();
      if (ev.type === "reasoning_delta") {
        if (!ev.text) return out;
        if (!openReasoning) {
          out += closeMessage();
          const idx = nextOutputIndex++;
          const itemId = `rs_${respId.slice(5)}_${idx}`;
          openReasoning = { outputIndex: idx, itemId, text: "" };
          out += sseEvent("response.output_item.added", {
            type: "response.output_item.added",
            output_index: idx,
            item: { id: itemId, type: "reasoning", summary: [], status: "in_progress" },
          });
        }
        openReasoning.text += ev.text;
        out += sseEvent("response.reasoning_summary_text.delta", {
          type: "response.reasoning_summary_text.delta",
          item_id: openReasoning.itemId,
          output_index: openReasoning.outputIndex,
          summary_index: 0,
          delta: ev.text,
        });
        return out;
      }
      if (ev.type === "text_delta") {
        if (!ev.text) return out;
        if (!openMessage) {
          out += closeReasoning();
          const idx = nextOutputIndex++;
          const itemId = `msg_${respId.slice(5)}_${idx}`;
          openMessage = { outputIndex: idx, itemId, text: "" };
          out += sseEvent("response.output_item.added", {
            type: "response.output_item.added",
            output_index: idx,
            item: {
              id: itemId,
              type: "message",
              role: "assistant",
              status: "in_progress",
              content: [],
            },
          });
          out += sseEvent("response.content_part.added", {
            type: "response.content_part.added",
            item_id: itemId,
            output_index: idx,
            content_index: 0,
            part: { type: "output_text", text: "", annotations: [] },
          });
        }
        openMessage.text += ev.text;
        out += sseEvent("response.output_text.delta", {
          type: "response.output_text.delta",
          item_id: openMessage.itemId,
          output_index: openMessage.outputIndex,
          content_index: 0,
          delta: ev.text,
        });
        return out;
      }
      if (ev.type === "tool_call") {
        out += closeReasoning();
        out += closeMessage();
        const idx = nextOutputIndex++;
        const itemId = `fc_${respId.slice(5)}_${fcCounter++}`;
        const args = ev.call.arguments || "{}";
        const item = {
          id: itemId,
          type: "function_call",
          call_id: ev.call.id,
          name: ev.call.name,
          arguments: args,
          status: "completed",
        };
        completedOutput.push(item);
        out += sseEvent("response.output_item.added", {
          type: "response.output_item.added",
          output_index: idx,
          item: { ...item, arguments: "", status: "in_progress" },
        });
        out += sseEvent("response.function_call_arguments.delta", {
          type: "response.function_call_arguments.delta",
          item_id: itemId,
          output_index: idx,
          delta: args,
        });
        out += sseEvent("response.function_call_arguments.done", {
          type: "response.function_call_arguments.done",
          item_id: itemId,
          output_index: idx,
          arguments: args,
        });
        out += sseEvent("response.output_item.done", {
          type: "response.output_item.done",
          output_index: idx,
          item,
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
