import { CortexError, type CanonicalEvent, type CanonicalMessage, type CanonicalRequest, type ToolSpec } from "@cortex/contracts";
import { normalizeEffortInput } from "./effort-map.ts";
import { deriveSessionHint } from "./session-hint.ts";

export function decodeAnthropicMessagesRequest(
  body: Record<string, unknown>,
  meta?: { cwd?: string; clientKeyId?: string; sessionHint?: string },
): CanonicalRequest {
  const model = typeof body.model === "string" ? body.model.trim() : "";
  if (!model) throw new CortexError("invalid_request", "缺少必填字段 model");

  const systemText =
    typeof body.system === "string"
      ? body.system
      : Array.isArray(body.system)
        ? (body.system as Array<{ text?: string }>).map((b) => b.text ?? "").join("\n")
        : undefined;

  const messages: CanonicalMessage[] = [];
  if (systemText) {
    messages.push({ role: "system", content: systemText });
  }
  const rawMsgs = Array.isArray(body.messages) ? body.messages : [];
  for (const rm of rawMsgs) {
    if (!rm || typeof rm !== "object") continue;
    const m = rm as Record<string, unknown>;
    const role = (m.role as CanonicalMessage["role"]) || "user";
    const text =
      typeof m.content === "string"
        ? m.content
        : Array.isArray(m.content)
          ? (m.content as Array<{ type?: string; text?: string }>)
              .filter((p) => p.type === "text" || typeof p.text === "string")
              .map((p) => p.text ?? "")
              .join("")
          : "";
    messages.push({ role, content: text });
  }

  const tools: ToolSpec[] | undefined = Array.isArray(body.tools)
    ? (body.tools as Array<Record<string, unknown>>).map((t) => ({
        name: String(t.name ?? ""),
        ...(typeof t.description === "string" ? { description: t.description } : {}),
        ...(t.input_schema && typeof t.input_schema === "object"
          ? { parameters: t.input_schema as Record<string, unknown> }
          : {}),
      }))
    : undefined;

  const thinking = body.thinking as { type?: string; budget_tokens?: number } | undefined;
  const eff =
    thinking?.type === "disabled"
      ? { thinkingDisabled: true }
      : normalizeEffortInput(thinking?.budget_tokens);

  return {
    protocol: "anthropic_messages",
    model,
    messages,
    systemText,
    tools,
    stream: body.stream === true,
    maxTokens: typeof body.max_tokens === "number" ? Math.floor(body.max_tokens) : undefined,
    effort: eff.effort,
    thinkingDisabled: eff.thinkingDisabled,
    cwd: meta?.cwd,
    clientKeyId: meta?.clientKeyId,
    callerSessionHint: deriveSessionHint(messages, meta?.sessionHint, meta?.cwd),
  };
}

export function encodeAnthropicMessage(
  id: string,
  model: string,
  events: CanonicalEvent[],
): Record<string, unknown> {
  let text = "";
  let reasoning = "";
  let stopReason = "end_turn";
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedTokens: number | undefined;
  for (const ev of events) {
    if (ev.type === "text_delta") text += ev.text;
    if (ev.type === "reasoning_delta") reasoning += ev.text;
    if (ev.type === "usage") {
      inputTokens = ev.usage.promptTokens;
      outputTokens = ev.usage.completionTokens;
      if (ev.usage.cachedTokens !== undefined) cachedTokens = ev.usage.cachedTokens;
    }
    if (ev.type === "done" && ev.finishReason === "tool_calls") {
      stopReason = "tool_use";
    }
  }
  const content: Array<Record<string, unknown>> = [];
  if (reasoning) content.push({ type: "thinking", thinking: reasoning });
  content.push({ type: "text", text });

  return {
    id,
    type: "message",
    role: "assistant",
    model,
    content,
    stop_reason: stopReason,
    stop_sequence: null,
    usage: {
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      ...(cachedTokens !== undefined ? { cache_read_input_tokens: cachedTokens } : {}),
    },
  };
}
