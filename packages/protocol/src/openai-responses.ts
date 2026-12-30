import { CortexError, type CanonicalEvent, type CanonicalMessage, type CanonicalRequest } from "@cortex/contracts";
import { normalizeEffortInput } from "./effort-map.ts";
import { deriveSessionHint } from "./session-hint.ts";

export function decodeOpenAIResponsesRequest(
  body: Record<string, unknown>,
  meta?: { cwd?: string; clientKeyId?: string; sessionHint?: string },
): CanonicalRequest {
  const model = typeof body.model === "string" ? body.model.trim() : "";
  if (!model) throw new CortexError("invalid_request", "缺少必填字段 model");

  const messages: CanonicalMessage[] = [];
  const instructions = typeof body.instructions === "string" ? body.instructions : undefined;
  if (instructions) {
    messages.push({ role: "system", content: instructions });
  }
  if (typeof body.input === "string") {
    messages.push({ role: "user", content: body.input });
  } else if (Array.isArray(body.input)) {
    for (const item of body.input) {
      if (typeof item === "string") {
        messages.push({ role: "user", content: item });
      } else if (item && typeof item === "object") {
        const it = item as Record<string, unknown>;
        const role = (it.role as CanonicalMessage["role"]) || "user";
        const content =
          typeof it.content === "string"
            ? it.content
            : Array.isArray(it.content)
              ? (it.content as Array<{ text?: string }>).map((p) => p.text ?? "").join("")
              : "";
        messages.push({ role, content });
      }
    }
  }
  const reasoningObj = body.reasoning as { effort?: unknown } | undefined;
  const eff = normalizeEffortInput(reasoningObj?.effort);

  return {
    protocol: "openai_responses",
    model,
    messages,
    systemText: instructions,
    stream: body.stream === true,
    maxTokens: typeof body.max_output_tokens === "number" ? Math.floor(body.max_output_tokens) : undefined,
    effort: eff.effort,
    thinkingDisabled: eff.thinkingDisabled,
    cwd: meta?.cwd,
    clientKeyId: meta?.clientKeyId,
    callerSessionHint: deriveSessionHint(messages, meta?.sessionHint, meta?.cwd),
  };
}

export function encodeOpenAIResponsesResult(
  id: string,
  model: string,
  events: CanonicalEvent[],
): Record<string, unknown> {
  let text = "";
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedTokens: number | undefined;
  for (const ev of events) {
    if (ev.type === "text_delta") text += ev.text;
    if (ev.type === "usage") {
      inputTokens = ev.usage.promptTokens;
      outputTokens = ev.usage.completionTokens;
      if (ev.usage.cachedTokens !== undefined) cachedTokens = ev.usage.cachedTokens;
    }
  }
  return {
    id,
    object: "response",
    model,
    output: [
      {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text }],
      },
    ],
    usage: {
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      total_tokens: inputTokens + outputTokens,
      ...(cachedTokens !== undefined
        ? { input_tokens_details: { cached_tokens: cachedTokens } }
        : {}),
    },
  };
}
