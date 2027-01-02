import {
  CortexError,
  type CanonicalEvent,
  type CanonicalMessage,
  type CanonicalRequest,
  type ToolSpec,
} from "@cortex/contracts";
import { normalizeEffortInput } from "./effort-map.ts";
import { deriveSessionHint } from "./session-hint.ts";

export function decodeOpenAIChatRequest(
  body: Record<string, unknown>,
  meta?: { cwd?: string; clientKeyId?: string; sessionHint?: string },
): CanonicalRequest {
  const model = typeof body.model === "string" ? body.model.trim() : "";
  if (!model) {
    throw new CortexError("invalid_request", "缺少必填字段 model");
  }
  const rawMsgs = Array.isArray(body.messages) ? body.messages : [];
  if (rawMsgs.length === 0) {
    throw new CortexError("invalid_request", "messages 不能为空");
  }

  const messages: CanonicalMessage[] = [];
  const systemParts: string[] = [];

  for (const rm of rawMsgs) {
    if (!rm || typeof rm !== "object") continue;
    const m = rm as Record<string, unknown>;
    const rawRole = typeof m.role === "string" ? m.role : "user";
    const role: CanonicalMessage["role"] =
      rawRole === "system" || rawRole === "developer" || rawRole === "assistant" || rawRole === "tool"
        ? rawRole
        : "user";
    const content =
      typeof m.content === "string"
        ? m.content
        : Array.isArray(m.content)
          ? (m.content as Array<unknown>)
              .filter((p): p is Record<string, unknown> => Boolean(p && typeof p === "object"))
              .map((p) =>
                p.type === "image_url"
                  ? {
                      type: "image_url" as const,
                      imageUrl:
                        typeof p.image_url === "string"
                          ? p.image_url
                          : String((p.image_url as { url?: string } | undefined)?.url ?? ""),
                    }
                  : { type: "text" as const, text: String(p.text ?? "") },
              )
          : "";
    if (role === "system" || role === "developer") {
      if (typeof content === "string") {
        systemParts.push(content);
      } else {
        const txt = content.map((p) => p.text ?? "").filter(Boolean).join("\n");
        if (txt) systemParts.push(txt);
      }
    }
    const toolCalls = Array.isArray(m.tool_calls)
      ? (m.tool_calls as Array<unknown>)
          .filter((tc): tc is Record<string, unknown> => Boolean(tc && typeof tc === "object"))
          .map((tc) => {
            const fn =
              tc.function && typeof tc.function === "object"
                ? (tc.function as Record<string, unknown>)
                : {};
            return {
              id: String(tc.id ?? ""),
              name: String(fn.name ?? ""),
              arguments:
                typeof fn.arguments === "string"
                  ? fn.arguments
                  : JSON.stringify(fn.arguments ?? {}),
            };
          })
      : undefined;

    messages.push({
      role,
      content,
      ...(typeof m.reasoning_content === "string" ? { reasoningContent: m.reasoning_content } : {}),
      ...(typeof m.tool_call_id === "string" ? { toolCallId: m.tool_call_id } : {}),
      ...(toolCalls ? { toolCalls } : {}),
      ...(typeof m.name === "string" ? { name: m.name } : {}),
    });
  }

  const tools: ToolSpec[] | undefined = Array.isArray(body.tools)
    ? (body.tools as Array<unknown>)
        .filter((t): t is Record<string, unknown> => Boolean(t && typeof t === "object"))
        .map((t) => {
          const fn =
            t.function && typeof t.function === "object"
              ? (t.function as Record<string, unknown>)
              : t;
          const name = typeof fn.name === "string" ? fn.name.trim() : "";
          if (!name) return null;
          return {
            name,
            ...(typeof fn.description === "string" ? { description: fn.description } : {}),
            ...(fn.parameters && typeof fn.parameters === "object"
              ? { parameters: fn.parameters as Record<string, unknown> }
              : {}),
          };
        })
        .filter((t): t is ToolSpec => t !== null)
    : undefined;

  const reasoningObj =
    body.reasoning && typeof body.reasoning === "object"
      ? (body.reasoning as Record<string, unknown>)
      : undefined;
  const outputConfigObj =
    body.output_config && typeof body.output_config === "object"
      ? (body.output_config as Record<string, unknown>)
      : undefined;
  const thinkingObj =
    body.thinking && typeof body.thinking === "object"
      ? (body.thinking as Record<string, unknown>)
      : undefined;
  const rawEffort =
    body.reasoning_effort ??
    reasoningObj?.effort ??
    outputConfigObj?.effort ??
    (thinkingObj?.type === "disabled"
      ? "off"
      : thinkingObj?.type === "enabled" && typeof thinkingObj.budget_tokens === "number"
        ? thinkingObj.budget_tokens
        : undefined);
  const eff = normalizeEffortInput(rawEffort);
  const maxTokensRaw = body.max_completion_tokens ?? body.max_tokens;
  const maxTokens =
    typeof maxTokensRaw === "number" && Number.isFinite(maxTokensRaw) && maxTokensRaw > 0
      ? Math.floor(maxTokensRaw)
      : undefined;

  return {
    protocol: "openai_chat",
    model,
    messages,
    systemText: systemParts.length ? systemParts.join("\n\n") : undefined,
    tools: tools && tools.length > 0 ? tools : undefined,
    toolChoice: body.tool_choice,
    stream: body.stream === true,
    maxTokens,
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

export function encodeOpenAIChatCompletion(
  id: string,
  model: string,
  events: CanonicalEvent[],
): Record<string, unknown> {
  let content = "";
  let reasoning = "";
  const toolCalls: Array<Record<string, unknown>> = [];
  let finishReason = "stop";
  let usage:
    | {
        prompt_tokens: number;
        completion_tokens: number;
        total_tokens: number;
        prompt_tokens_details?: { cached_tokens: number };
      }
    | undefined;

  for (const ev of events) {
    if (ev.type === "text_delta") content += ev.text;
    else if (ev.type === "reasoning_delta") reasoning += ev.text;
    else if (ev.type === "tool_call") {
      toolCalls.push({
        id: ev.call.id,
        type: "function",
        function: { name: ev.call.name, arguments: ev.call.arguments },
      });
    } else if (ev.type === "usage") {
      usage = {
        prompt_tokens: ev.usage.promptTokens,
        completion_tokens: ev.usage.completionTokens,
        total_tokens: ev.usage.totalTokens,
        ...(ev.usage.cachedTokens !== undefined
          ? { prompt_tokens_details: { cached_tokens: ev.usage.cachedTokens } }
          : {}),
      };
    } else if (ev.type === "done") {
      finishReason = ev.finishReason;
    }
  }

  return {
    id,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: content || (toolCalls.length ? null : ""),
          ...(reasoning ? { reasoning_content: reasoning } : {}),
          ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
        },
        finish_reason: toolCalls.length > 0 && finishReason === "stop" ? "tool_calls" : finishReason,
      },
    ],
    ...(usage ? { usage } : {}),
  };
}

/**
 * Stateful OpenAI Chat SSE encoder: defers finish_reason, usage chunk, and [DONE]
 * until finish() so trailing usage events after done are never dropped or sent after [DONE].
 */
export function createOpenAIChatSseEncoder(
  id: string,
  model: string,
): {
  push(ev: CanonicalEvent): string | null;
  finish(): string;
} {
  let toolIndex = 0;
  let sawToolCall = false;
  let finishReason: "stop" | "tool_calls" | "length" = "stop";
  let pendingUsage: CanonicalEvent | null = null;
  let finished = false;

  return {
    push(ev: CanonicalEvent): string | null {
      if (finished) return null;
      if (ev.type === "done") {
        finishReason = ev.finishReason;
        return null;
      }
      if (ev.type === "usage") {
        pendingUsage = ev;
        return null;
      }
      const chunk = encodeOpenAIChatSseChunk(id, model, ev, toolIndex);
      if (ev.type === "tool_call") {
        sawToolCall = true;
        toolIndex += 1;
      }
      return chunk;
    },
    finish(): string {
      if (finished) return "";
      finished = true;
      const effectiveReason: "stop" | "tool_calls" | "length" =
        sawToolCall && finishReason === "stop" ? "tool_calls" : finishReason;
      let out = encodeOpenAIChatSseChunk(id, model, { type: "done", finishReason: effectiveReason }, toolIndex) ?? "";
      // Insert optional usage chunk right BEFORE terminal data: [DONE]\n\n
      if (pendingUsage) {
        const usageChunk = encodeOpenAIChatSseChunk(id, model, pendingUsage, toolIndex);
        if (usageChunk) {
          out = out.replace("data: [DONE]\n\n", "") + usageChunk + "data: [DONE]\n\n";
        }
      }
      return out;
    },
  };
}

export function encodeOpenAIChatSseChunk(
  id: string,
  model: string,
  ev: CanonicalEvent,
  toolIndex: number,
): string | null {
  const base = { id, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model };
  if (ev.type === "text_delta") {
    return `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { content: ev.text }, finish_reason: null }] })}\n\n`;
  }
  if (ev.type === "reasoning_delta") {
    return `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { reasoning_content: ev.text }, finish_reason: null }] })}\n\n`;
  }
  if (ev.type === "tool_call") {
    return `data: ${JSON.stringify({
      ...base,
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              {
                index: toolIndex,
                id: ev.call.id,
                type: "function",
                function: { name: ev.call.name, arguments: ev.call.arguments },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    })}\n\n`;
  }
  if (ev.type === "done") {
    return `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: ev.finishReason }] })}\n\ndata: [DONE]\n\n`;
  }
  if (ev.type === "usage") {
    return `data: ${JSON.stringify({
      ...base,
      choices: [],
      usage: {
        prompt_tokens: ev.usage.promptTokens,
        completion_tokens: ev.usage.completionTokens,
        total_tokens: ev.usage.totalTokens,
        ...(ev.usage.cachedTokens !== undefined
          ? { prompt_tokens_details: { cached_tokens: ev.usage.cachedTokens } }
          : {}),
      },
    })}\n\n`;
  }
  return null;
}
