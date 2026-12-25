import { createHash, randomUUID } from "node:crypto";

export type WireProtocol = "openai-chat" | "openai-responses" | "anthropic";

export type CanonicalContentPart =
  | { type: "text"; text: string }
  | { type: "thinking"; thinking: string }
  | { type: "image"; url: string }
  | { type: "tool_call"; id: string; name: string; arguments: string }
  | { type: "tool_result"; toolCallId: string; content: string };

export type CanonicalMessage = {
  role: "system" | "user" | "assistant" | "tool";
  parts: CanonicalContentPart[];
};

export type CanonicalRequest = {
  protocol: WireProtocol;
  model: string;
  messages: CanonicalMessage[];
  stream: boolean;
  reasoningEffort?: string;
  includeReasoning?: boolean;
  maxTokens?: number;
  temperature?: number;
  topP?: number;
  stop?: string[];
  tools?: any[];
  toolChoice?: any;
};

function thinkingBudgetToEffort(budget: unknown): string {
  if (typeof budget !== "number" || !Number.isFinite(budget)) return "medium";
  if (budget <= 2048) return "low";
  if (budget <= 8192) return "medium";
  if (budget <= 20000) return "high";
  return "xhigh";
}

function flattenTextBlocks(value: any): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value
    .map((b) =>
      typeof b === "string"
        ? b
        : b && typeof b === "object" && typeof b.text === "string"
          ? b.text
          : "",
    )
    .filter(Boolean)
    .join("\n");
}

/** Convert an Anthropic Messages API request body into OpenAI Chat Completions format. */
export function anthropicToOpenAIRequest(body: any): any {
  const messages: any[] = [];
  if (body?.system !== undefined) {
    const sys = flattenTextBlocks(body.system);
    if (sys) messages.push({ role: "system", content: sys });
  }
  for (const m of Array.isArray(body?.messages) ? body.messages : []) {
    if (!m || typeof m !== "object") continue;
    const role = m.role === "assistant" ? "assistant" : "user";
    if (typeof m.content === "string") {
      messages.push({ role, content: m.content });
      continue;
    }
    if (!Array.isArray(m.content)) continue;

    if (role === "assistant") {
      const textParts: string[] = [];
      const toolCalls: any[] = [];
      for (const block of m.content) {
        if (!block || typeof block !== "object") continue;
        if (block.type === "text" && typeof block.text === "string") {
          textParts.push(block.text);
        } else if (block.type === "tool_use" && typeof block.name === "string") {
          toolCalls.push({
            id: typeof block.id === "string" ? block.id : `call_${randomUUID().slice(0, 8)}`,
            type: "function",
            function: {
              name: block.name,
              arguments:
                typeof block.input === "string"
                  ? block.input
                  : JSON.stringify(block.input ?? {}),
            },
          });
        }
      }
      messages.push({
        role: "assistant",
        content: textParts.join("\n") || (toolCalls.length ? null : ""),
        ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
      });
    } else {
      const userParts: any[] = [];
      for (const block of m.content) {
        if (!block || typeof block !== "object") continue;
        if (block.type === "tool_result") {
          if (userParts.length) {
            messages.push({ role: "user", content: [...userParts] });
            userParts.length = 0;
          }
          messages.push({
            role: "tool",
            tool_call_id: String(block.tool_use_id ?? ""),
            content:
              typeof block.content === "string"
                ? block.content
                : flattenTextBlocks(block.content),
          });
        } else if (block.type === "text" && typeof block.text === "string") {
          userParts.push({ type: "text", text: block.text });
        } else if (block.type === "image" && block.source) {
          const url =
            block.source.type === "base64" && block.source.data
              ? `data:${block.source.media_type || "image/png"};base64,${block.source.data}`
              : block.source.url;
          if (url) {
            userParts.push({ type: "image_url", image_url: { url } });
          }
        }
      }
      if (userParts.length) {
        const allText = userParts.every((p) => p.type === "text");
        messages.push({
          role: "user",
          content: allText
            ? userParts.map((p) => p.text).join("\n")
            : userParts,
        });
      }
    }
  }

  const tools = Array.isArray(body?.tools)
    ? body.tools
        .filter((t: any) => t && typeof t.name === "string")
        .map((t: any) => ({
          type: "function",
          function: {
            name: t.name,
            ...(typeof t.description === "string"
              ? { description: t.description }
              : {}),
            parameters: t.input_schema ?? { type: "object", properties: {} },
          },
        }))
    : undefined;

  let tool_choice: any;
  if (body?.tool_choice && typeof body.tool_choice === "object") {
    if (body.tool_choice.type === "auto") tool_choice = "auto";
    else if (body.tool_choice.type === "any") tool_choice = "required";
    else if (body.tool_choice.type === "none") tool_choice = "none";
    else if (body.tool_choice.type === "tool" && body.tool_choice.name) {
      tool_choice = {
        type: "function",
        function: { name: body.tool_choice.name },
      };
    }
  }

  const out: any = {
    model: body?.model,
    messages,
    stream: body?.stream === true,
  };
  if (body?.stream === true) {
    out.stream_options = { include_usage: true };
  }
  if (typeof body?.max_tokens === "number") out.max_tokens = body.max_tokens;
  if (typeof body?.temperature === "number") out.temperature = body.temperature;
  if (typeof body?.top_p === "number") out.top_p = body.top_p;
  if (Array.isArray(body?.stop_sequences) && body.stop_sequences.length) {
    out.stop = body.stop_sequences;
  }
  if (tools?.length) out.tools = tools;
  if (tool_choice !== undefined) out.tool_choice = tool_choice;
  if (body?.thinking && typeof body.thinking === "object") {
    if (body.thinking.type === "disabled") {
      out.reasoning_summary = "none";
    } else if (body.thinking.type === "enabled") {
      out.reasoning_effort = thinkingBudgetToEffort(body.thinking.budget_tokens);
    }
  }
  return out;
}

/** Convert an OpenAI Chat Completions JSON response into an Anthropic Message object. */
export function openAIToAnthropicResponse(oai: any, requestModel?: string): any {
  const choice = oai?.choices?.[0];
  const msg = choice?.message ?? {};
  const content: any[] = [];
  if (typeof msg.reasoning_content === "string" && msg.reasoning_content) {
    content.push({ type: "thinking", thinking: msg.reasoning_content });
  }
  if (typeof msg.content === "string" && msg.content) {
    content.push({ type: "text", text: msg.content });
  }
  if (Array.isArray(msg.tool_calls)) {
    for (const tc of msg.tool_calls) {
      let input: any = {};
      try {
        input = JSON.parse(tc?.function?.arguments || "{}");
      } catch {
        input = { raw: tc?.function?.arguments ?? "" };
      }
      content.push({
        type: "tool_use",
        id: tc?.id || `toolu_${randomUUID().slice(0, 12)}`,
        name: tc?.function?.name || "tool",
        input,
      });
    }
  }
  const finish = choice?.finish_reason;
  const stop_reason =
    finish === "tool_calls"
      ? "tool_use"
      : finish === "length"
        ? "max_tokens"
        : "end_turn";
  return {
    id: `msg_${String(oai?.id || randomUUID()).replace(/^chatcmpl-/, "")}`,
    type: "message",
    role: "assistant",
    model: requestModel || oai?.model || "cortex",
    content,
    stop_reason,
    stop_sequence: null,
    usage: {
      input_tokens: oai?.usage?.prompt_tokens ?? 0,
      output_tokens: oai?.usage?.completion_tokens ?? 0,
      ...(typeof oai?.usage?.prompt_tokens_details?.cached_tokens === "number"
        ? {
            cache_read_input_tokens:
              oai.usage.prompt_tokens_details.cached_tokens,
          }
        : {}),
    },
  };
}

export type ResponsesToolMeta = {
  kind: "function" | "custom";
  name: string;
  namespace?: string;
};

export type ResponsesToolRegistry = Map<string, ResponsesToolMeta>;

const DEFAULT_RESPONSES_NAMESPACE = "functions";
const CUSTOM_TOOL_PARAMETERS = {
  type: "object",
  properties: {
    input: {
      type: "string",
      description: "Raw input string for this custom tool.",
    },
  },
  required: ["input"],
  additionalProperties: false,
};

function normalizeResponsesNamespace(ns: unknown): string | undefined {
  if (typeof ns !== "string") return undefined;
  const trimmed = ns.trim();
  if (!trimmed || trimmed === DEFAULT_RESPONSES_NAMESPACE) return undefined;
  return trimmed;
}

function sanitizeChatToolName(raw: string): string {
  const sanitized = raw.replace(/[^-A-Za-z0-9_]/g, "_").replace(/^_+|_+$/g, "");
  return sanitized || "tool";
}

function flattenResponsesToolOutput(output: unknown): string {
  if (typeof output === "string") return output;
  if (Array.isArray(output)) {
    const allText = output.every(
      (part) =>
        part &&
        typeof part === "object" &&
        (part.type === "input_text" ||
          part.type === "output_text" ||
          part.type === "text") &&
        typeof part.text === "string",
    );
    if (allText) return output.map((part: any) => part.text).join("\n");
  }
  return JSON.stringify(output ?? "");
}

function sanitizeResponsesToolSchema(schema: any): any {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
    return schema;
  }
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(schema)) {
    // Codex Desktop attaches vendor-only boolean `"encrypted": true` annotations
    // to string fields (e.g. collaboration.spawn_agent.message), which Ajv rejects in strictSchema mode.
    if (k === "encrypted" && typeof v === "boolean") continue;
    if (k === "properties" && v && typeof v === "object" && !Array.isArray(v)) {
      const nextProps: Record<string, any> = {};
      for (const [pk, pv] of Object.entries(v)) {
        nextProps[pk] = sanitizeResponsesToolSchema(pv);
      }
      out[k] = nextProps;
    } else if (
      (k === "items" ||
        k === "additionalProperties" ||
        k === "not" ||
        k === "$defs" ||
        k === "definitions") &&
      v &&
      typeof v === "object" &&
      !Array.isArray(v)
    ) {
      if (k === "$defs" || k === "definitions") {
        const nextDefs: Record<string, any> = {};
        for (const [dk, dv] of Object.entries(v)) {
          nextDefs[dk] = sanitizeResponsesToolSchema(dv);
        }
        out[k] = nextDefs;
      } else {
        out[k] = sanitizeResponsesToolSchema(v);
      }
    } else if (
      (k === "anyOf" || k === "oneOf" || k === "allOf" || k === "prefixItems") &&
      Array.isArray(v)
    ) {
      out[k] = v.map(sanitizeResponsesToolSchema);
    } else {
      out[k] = v;
    }
  }
  return out;
}

function extractCustomToolInput(rawArgs: unknown): string {
  if (typeof rawArgs === "string") {
    try {
      const parsed = JSON.parse(rawArgs);
      if (
        parsed &&
        typeof parsed === "object" &&
        !Array.isArray(parsed) &&
        typeof (parsed as any).input === "string"
      ) {
        return (parsed as any).input;
      }
    } catch {}
    return rawArgs;
  }
  if (
    rawArgs &&
    typeof rawArgs === "object" &&
    !Array.isArray(rawArgs) &&
    typeof (rawArgs as any).input === "string"
  ) {
    return (rawArgs as any).input;
  }
  return JSON.stringify(rawArgs ?? "");
}

/**
 * Convert an OpenAI Responses API request body into OpenAI Chat Completions format,
 * while preserving metadata for `namespace` and `custom` tools (e.g. Codex Desktop's
 * `functions.exec` and `mcp__*` namespaces) so responses can be translated back losslessly.
 */
export function convertResponsesRequest(body: any): {
  openAIBody: any;
  toolRegistry: ResponsesToolRegistry;
} {
  const toolRegistry: ResponsesToolRegistry = new Map();
  const keyToChatName = new Map<string, string>();
  const toolDefsByChatName = new Map<string, any>();

  const allocateChatName = (
    name: string,
    namespace?: string,
  ): string => {
    const normNs = normalizeResponsesNamespace(namespace);
    const registryKey = `${normNs ?? ""}\0${name}`;
    const existing = keyToChatName.get(registryKey);
    if (existing) return existing;

    const rawCandidate = normNs ? `${normNs}__${name}` : name;
    let candidate = sanitizeChatToolName(rawCandidate);
    if (candidate.length > 64 || toolRegistry.has(candidate)) {
      const hash = createHash("sha256")
        .update(registryKey)
        .digest("hex")
        .slice(0, 8);
      const base = candidate.slice(0, 55).replace(/_+$/, "") || "tool";
      candidate = `${base}_${hash}`;
    }
    keyToChatName.set(registryKey, candidate);
    return candidate;
  };

  const registerSingleTool = (
    tool: any,
    parentNamespace?: string,
    parentDescription?: string,
  ) => {
    if (!tool || typeof tool !== "object") return;
    if (tool.type === "namespace" && Array.isArray(tool.tools)) {
      const nsName =
        typeof tool.name === "string" ? tool.name.trim() : parentNamespace;
      const nsDesc =
        typeof tool.description === "string" && tool.description.trim()
          ? tool.description.trim()
          : parentDescription;
      for (const child of tool.tools) {
        registerSingleTool(child, nsName, nsDesc);
      }
      return;
    }
    if (
      (tool.type !== "function" && tool.type !== "custom") ||
      typeof tool.name !== "string" ||
      !tool.name.trim()
    ) {
      return;
    }
    const rawName = tool.name.trim();
    const normNs = normalizeResponsesNamespace(
      tool.namespace ?? parentNamespace,
    );
    const chatName = allocateChatName(rawName, normNs);
    const kind: "function" | "custom" =
      tool.type === "custom" ? "custom" : "function";
    toolRegistry.set(chatName, {
      kind,
      name: rawName,
      ...(normNs ? { namespace: normNs } : {}),
    });

    const baseDesc =
      typeof tool.description === "string" ? tool.description : "";
    const description =
      normNs && parentDescription && !baseDesc.startsWith(`[${normNs}]`)
        ? `[${normNs}] ${parentDescription}${baseDesc ? `\n\n${baseDesc}` : ""}`
        : baseDesc;

    const parameters =
      kind === "custom"
        ? CUSTOM_TOOL_PARAMETERS
        : sanitizeResponsesToolSchema(
            tool.parameters ?? { type: "object", properties: {} },
          );

    toolDefsByChatName.set(chatName, {
      type: "function",
      function: {
        name: chatName,
        ...(description ? { description } : {}),
        parameters,
      },
    });
  };

  // First collect top-level `body.tools`, then merge any `additional_tools` items in `body.input`.
  if (Array.isArray(body?.tools)) {
    for (const t of body.tools) registerSingleTool(t);
  }
  if (Array.isArray(body?.input)) {
    for (const item of body.input) {
      if (
        item &&
        typeof item === "object" &&
        item.type === "additional_tools" &&
        Array.isArray(item.tools)
      ) {
        for (const t of item.tools) registerSingleTool(t);
      }
    }
  }

  const pushAssistantToolCall = (messages: any[], tc: any) => {
    const prev = messages[messages.length - 1];
    if (prev && prev.role === "assistant") {
      prev.tool_calls = Array.isArray(prev.tool_calls)
        ? [...prev.tool_calls, tc]
        : [tc];
    } else {
      messages.push({
        role: "assistant",
        content: null,
        tool_calls: [tc],
      });
    }
  };

  const messages: any[] = [];
  if (typeof body?.instructions === "string" && body.instructions.trim()) {
    messages.push({ role: "system", content: body.instructions });
  }
  const input = body?.input;
  if (typeof input === "string") {
    messages.push({ role: "user", content: input });
  } else if (Array.isArray(input)) {
    for (const item of input) {
      if (typeof item === "string") {
        messages.push({ role: "user", content: item });
        continue;
      }
      if (!item || typeof item !== "object") continue;
      if (item.type === "reasoning" || item.type === "additional_tools") {
        // Display-only reasoning items are not user input; additional_tools are merged into `tools`.
        continue;
      }
      if (
        item.type === "function_call_output" ||
        item.type === "custom_tool_call_output"
      ) {
        messages.push({
          role: "tool",
          tool_call_id: String(item.call_id ?? ""),
          content: flattenResponsesToolOutput(item.output),
        });
        continue;
      }
      if (item.type === "function_call") {
        const rawName = String(item.name ?? "");
        const chatName = allocateChatName(rawName, item.namespace);
        const normNs = normalizeResponsesNamespace(item.namespace);
        if (!toolRegistry.has(chatName)) {
          toolRegistry.set(chatName, {
            kind: "function",
            name: rawName,
            ...(normNs ? { namespace: normNs } : {}),
          });
        }
        pushAssistantToolCall(messages, {
          id: String(item.call_id ?? item.id ?? `call_${randomUUID().slice(0, 8)}`),
          type: "function",
          function: {
            name: chatName,
            arguments:
              typeof item.arguments === "string"
                ? item.arguments
                : JSON.stringify(item.arguments ?? {}),
          },
        });
        continue;
      }
      if (item.type === "custom_tool_call") {
        const rawName = String(item.name ?? "");
        const chatName = allocateChatName(rawName, item.namespace);
        const normNs = normalizeResponsesNamespace(item.namespace);
        if (!toolRegistry.has(chatName)) {
          toolRegistry.set(chatName, {
            kind: "custom",
            name: rawName,
            ...(normNs ? { namespace: normNs } : {}),
          });
        }
        pushAssistantToolCall(messages, {
          id: String(item.call_id ?? item.id ?? `call_${randomUUID().slice(0, 8)}`),
          type: "function",
          function: {
            name: chatName,
            arguments: JSON.stringify({
              input:
                typeof item.input === "string"
                  ? item.input
                  : String(item.input ?? ""),
            }),
          },
        });
        continue;
      }
      const role =
        item.role === "system" || item.role === "developer"
          ? "system"
          : item.role === "assistant"
            ? "assistant"
            : "user";
      if (typeof item.content === "string") {
        messages.push({ role, content: item.content });
      } else if (Array.isArray(item.content)) {
        const parts: any[] = [];
        for (const p of item.content) {
          if (!p || typeof p !== "object") continue;
          if (
            (p.type === "input_text" ||
              p.type === "output_text" ||
              p.type === "text") &&
            typeof p.text === "string"
          ) {
            parts.push({ type: "text", text: p.text });
          } else if (p.type === "input_image" && p.image_url) {
            const url =
              typeof p.image_url === "string"
                ? p.image_url
                : p.image_url?.url;
            if (url) parts.push({ type: "image_url", image_url: { url } });
          }
        }
        const allText = parts.every((p) => p.type === "text");
        messages.push({
          role,
          content: allText ? parts.map((p) => p.text).join("\n") : parts,
        });
      }
    }
  }

  const tools = [...toolDefsByChatName.values()];

  const out: any = {
    model: body?.model,
    messages,
    stream: body?.stream === true,
  };
  if (body?.stream === true) {
    out.stream_options = { include_usage: true };
  }
  if (typeof body?.max_output_tokens === "number") {
    out.max_tokens = body.max_output_tokens;
  }
  if (typeof body?.temperature === "number") out.temperature = body.temperature;
  if (typeof body?.top_p === "number") out.top_p = body.top_p;
  if (tools.length) out.tools = tools;
  if (typeof body?.parallel_tool_calls === "boolean") {
    out.parallel_tool_calls = body.parallel_tool_calls;
  }
  if (body?.tool_choice !== undefined) {
    if (
      body.tool_choice &&
      typeof body.tool_choice === "object" &&
      (body.tool_choice.type === "function" ||
        body.tool_choice.type === "custom") &&
      typeof body.tool_choice.name === "string" &&
      !body.tool_choice.function
    ) {
      const chatName = allocateChatName(
        body.tool_choice.name,
        body.tool_choice.namespace,
      );
      out.tool_choice = {
        type: "function",
        function: { name: chatName },
      };
    } else {
      out.tool_choice = body.tool_choice;
    }
  }
  if (body?.reasoning && typeof body?.reasoning === "object") {
    if (typeof body.reasoning.effort === "string") {
      out.reasoning_effort = body.reasoning.effort;
    }
    if (body.reasoning.summary === "none") {
      out.reasoning_summary = "none";
    }
  }
  return { openAIBody: out, toolRegistry };
}

/** Convert an OpenAI Responses API request body into OpenAI Chat Completions format. */
export function responsesToOpenAIRequest(body: any): any {
  return convertResponsesRequest(body).openAIBody;
}

/** Convert an OpenAI Chat Completions JSON response into an OpenAI Responses object. */
export function openAIToResponsesResponse(
  oai: any,
  requestModel?: string,
  toolRegistry?: ResponsesToolRegistry,
): any {
  const choice = oai?.choices?.[0];
  const msg = choice?.message ?? {};
  const output: any[] = [];
  if (typeof msg.reasoning_content === "string" && msg.reasoning_content) {
    output.push({
      id: `rs_${randomUUID().slice(0, 12)}`,
      type: "reasoning",
      summary: [{ type: "summary_text", text: msg.reasoning_content }],
    });
  }
  const textContent = typeof msg.content === "string" ? msg.content : "";
  if (textContent) {
    output.push({
      id: `msg_${randomUUID().slice(0, 12)}`,
      type: "message",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text: textContent, annotations: [] }],
    });
  }
  if (Array.isArray(msg.tool_calls)) {
    for (const tc of msg.tool_calls) {
      const chatName = tc?.function?.name || "tool";
      const meta = toolRegistry?.get(chatName);
      const callId = tc?.id || `call_${randomUUID().slice(0, 8)}`;
      const name = meta?.name ?? chatName;
      if (meta?.kind === "custom") {
        output.push({
          id: `ctc_${randomUUID().slice(0, 12)}`,
          type: "custom_tool_call",
          call_id: callId,
          name,
          ...(meta.namespace ? { namespace: meta.namespace } : {}),
          input: extractCustomToolInput(tc?.function?.arguments),
          status: "completed",
        });
      } else {
        output.push({
          id: `fc_${randomUUID().slice(0, 12)}`,
          type: "function_call",
          call_id: callId,
          name,
          ...(meta?.namespace ? { namespace: meta.namespace } : {}),
          arguments: tc?.function?.arguments ?? "{}",
          status: "completed",
        });
      }
    }
  }
  return {
    id: `resp_${String(oai?.id || randomUUID()).replace(/^chatcmpl-/, "")}`,
    object: "response",
    created_at: oai?.created ?? Math.floor(Date.now() / 1000),
    status: "completed",
    model: requestModel || oai?.model || "cortex",
    output,
    output_text: textContent,
    usage: {
      input_tokens: oai?.usage?.prompt_tokens ?? 0,
      output_tokens: oai?.usage?.completion_tokens ?? 0,
      total_tokens:
        oai?.usage?.total_tokens ??
        (oai?.usage?.prompt_tokens ?? 0) + (oai?.usage?.completion_tokens ?? 0),
    },
  };
}

/** Stateful SSE stream translator from OpenAI Chat Completions chunks to Anthropic Messages SSE. */
export class AnthropicStreamTranslator {
  private msgId: string;
  private model: string;
  private started = false;
  private nextIndex = 0;
  private activeBlock: { index: number; type: "thinking" | "text" } | null = null;
  private stopReason = "end_turn";
  private inputTokens = 0;
  private outputTokens = 0;

  constructor(model: string) {
    this.msgId = `msg_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    this.model = model || "cortex";
  }

  private sse(event: string, data: any): string {
    return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  }

  private ensureStarted(): string {
    if (this.started) return "";
    this.started = true;
    return this.sse("message_start", {
      type: "message_start",
      message: {
        id: this.msgId,
        type: "message",
        role: "assistant",
        model: this.model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    });
  }

  private closeActiveBlock(): string {
    if (!this.activeBlock) return "";
    const out = this.sse("content_block_stop", {
      type: "content_block_stop",
      index: this.activeBlock.index,
    });
    this.activeBlock = null;
    return out;
  }

  private openBlock(type: "thinking" | "text"): string {
    if (this.activeBlock?.type === type) return "";
    let out = this.closeActiveBlock();
    const index = this.nextIndex++;
    this.activeBlock = { index, type };
    out += this.sse("content_block_start", {
      type: "content_block_start",
      index,
      content_block:
        type === "thinking"
          ? { type: "thinking", thinking: "" }
          : { type: "text", text: "" },
    });
    return out;
  }

  pushOpenAIChunk(chunk: any): string {
    let out = this.ensureStarted();
    if (chunk?.usage) {
      if (typeof chunk.usage.prompt_tokens === "number") {
        this.inputTokens = chunk.usage.prompt_tokens;
      }
      if (typeof chunk.usage.completion_tokens === "number") {
        this.outputTokens = chunk.usage.completion_tokens;
      }
    }
    const choice = chunk?.choices?.[0];
    if (!choice) return out;
    const delta = choice.delta ?? {};
    if (typeof delta.reasoning_content === "string" && delta.reasoning_content) {
      out += this.openBlock("thinking");
      out += this.sse("content_block_delta", {
        type: "content_block_delta",
        index: this.activeBlock!.index,
        delta: { type: "thinking_delta", thinking: delta.reasoning_content },
      });
    }
    if (typeof delta.content === "string" && delta.content) {
      out += this.openBlock("text");
      out += this.sse("content_block_delta", {
        type: "content_block_delta",
        index: this.activeBlock!.index,
        delta: { type: "text_delta", text: delta.content },
      });
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        out += this.closeActiveBlock();
        const index = this.nextIndex++;
        out += this.sse("content_block_start", {
          type: "content_block_start",
          index,
          content_block: {
            type: "tool_use",
            id: tc.id || `toolu_${randomUUID().slice(0, 12)}`,
            name: tc.function?.name || "tool",
            input: {},
          },
        });
        const args = tc.function?.arguments || "{}";
        out += this.sse("content_block_delta", {
          type: "content_block_delta",
          index,
          delta: { type: "input_json_delta", partial_json: args },
        });
        out += this.sse("content_block_stop", {
          type: "content_block_stop",
          index,
        });
      }
    }
    if (choice.finish_reason) {
      this.stopReason =
        choice.finish_reason === "tool_calls"
          ? "tool_use"
          : choice.finish_reason === "length"
            ? "max_tokens"
            : "end_turn";
    }
    return out;
  }

  finish(): string {
    let out = this.ensureStarted();
    out += this.closeActiveBlock();
    out += this.sse("message_delta", {
      type: "message_delta",
      delta: { stop_reason: this.stopReason, stop_sequence: null },
      usage: {
        input_tokens: this.inputTokens,
        output_tokens: this.outputTokens,
      },
    });
    out += this.sse("message_stop", { type: "message_stop" });
    return out;
  }
}

/** Stateful SSE stream translator from OpenAI Chat Completions chunks to OpenAI Responses SSE. */
export class ResponsesStreamTranslator {
  private respId: string;
  private model: string;
  private toolRegistry?: ResponsesToolRegistry;
  private createdAt: number;
  private started = false;
  private finished = false;
  private seq = 0;
  private nextOutputIndex = 0;
  private fullText = "";
  private fullReasoning = "";
  private activeReasoning: { id: string; outputIndex: number } | null = null;
  private activeMessage: { id: string; outputIndex: number } | null = null;
  private completedItems: any[] = [];
  private usage = { input_tokens: 0, output_tokens: 0, total_tokens: 0 };

  constructor(model: string, toolRegistry?: ResponsesToolRegistry) {
    this.respId = `resp_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    this.model = model || "cortex";
    this.toolRegistry = toolRegistry;
    this.createdAt = Math.floor(Date.now() / 1000);
  }

  private sse(event: string, data: any): string {
    return `event: ${event}\ndata: ${JSON.stringify({
      ...data,
      sequence_number: this.seq++,
    })}\n\n`;
  }

  private ensureStarted(): string {
    if (this.started) return "";
    this.started = true;
    const baseResponse = {
      id: this.respId,
      object: "response",
      created_at: this.createdAt,
      status: "in_progress",
      model: this.model,
      output: [],
    };
    return (
      this.sse("response.created", {
        type: "response.created",
        response: baseResponse,
      }) +
      this.sse("response.in_progress", {
        type: "response.in_progress",
        response: baseResponse,
      })
    );
  }

  private closeReasoning(): string {
    if (!this.activeReasoning) return "";
    const { id, outputIndex } = this.activeReasoning;
    this.activeReasoning = null;
    const summaryPart = { type: "summary_text", text: this.fullReasoning };
    const item = {
      id,
      type: "reasoning",
      status: "completed",
      summary: [summaryPart],
    };
    this.completedItems.push(item);
    return (
      this.sse("response.reasoning_summary_text.done", {
        type: "response.reasoning_summary_text.done",
        item_id: id,
        output_index: outputIndex,
        summary_index: 0,
        text: this.fullReasoning,
      }) +
      this.sse("response.reasoning_summary_part.done", {
        type: "response.reasoning_summary_part.done",
        item_id: id,
        output_index: outputIndex,
        summary_index: 0,
        part: summaryPart,
      }) +
      this.sse("response.output_item.done", {
        type: "response.output_item.done",
        output_index: outputIndex,
        item,
      })
    );
  }

  private closeMessage(): string {
    if (!this.activeMessage) return "";
    const { id, outputIndex } = this.activeMessage;
    this.activeMessage = null;
    const contentPart = {
      type: "output_text",
      text: this.fullText,
      annotations: [],
    };
    const item = {
      id,
      type: "message",
      role: "assistant",
      status: "completed",
      content: [contentPart],
    };
    this.completedItems.push(item);
    return (
      this.sse("response.output_text.done", {
        type: "response.output_text.done",
        item_id: id,
        output_index: outputIndex,
        content_index: 0,
        text: this.fullText,
      }) +
      this.sse("response.content_part.done", {
        type: "response.content_part.done",
        item_id: id,
        output_index: outputIndex,
        content_index: 0,
        part: contentPart,
      }) +
      this.sse("response.output_item.done", {
        type: "response.output_item.done",
        output_index: outputIndex,
        item,
      })
    );
  }

  private ensureReasoning(): string {
    if (this.activeReasoning) return "";
    let out = this.closeMessage();
    const id = `rs_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const outputIndex = this.nextOutputIndex++;
    this.activeReasoning = { id, outputIndex };
    out += this.sse("response.output_item.added", {
      type: "response.output_item.added",
      output_index: outputIndex,
      item: {
        id,
        type: "reasoning",
        status: "in_progress",
        summary: [],
      },
    });
    out += this.sse("response.reasoning_summary_part.added", {
      type: "response.reasoning_summary_part.added",
      item_id: id,
      output_index: outputIndex,
      summary_index: 0,
      part: { type: "summary_text", text: "" },
    });
    return out;
  }

  private ensureMessage(): string {
    if (this.activeMessage) return "";
    let out = this.closeReasoning();
    const id = `msg_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const outputIndex = this.nextOutputIndex++;
    this.activeMessage = { id, outputIndex };
    out += this.sse("response.output_item.added", {
      type: "response.output_item.added",
      output_index: outputIndex,
      item: {
        id,
        type: "message",
        role: "assistant",
        status: "in_progress",
        content: [],
      },
    });
    out += this.sse("response.content_part.added", {
      type: "response.content_part.added",
      item_id: id,
      output_index: outputIndex,
      content_index: 0,
      part: { type: "output_text", text: "", annotations: [] },
    });
    return out;
  }

  pushOpenAIChunk(chunk: any): string {
    let out = this.ensureStarted();
    if (chunk?.usage) {
      this.usage = {
        input_tokens: chunk.usage.prompt_tokens ?? this.usage.input_tokens,
        output_tokens: chunk.usage.completion_tokens ?? this.usage.output_tokens,
        total_tokens:
          chunk.usage.total_tokens ??
          (chunk.usage.prompt_tokens ?? 0) +
            (chunk.usage.completion_tokens ?? 0),
      };
    }
    const delta = chunk?.choices?.[0]?.delta;
    if (!delta) return out;
    if (typeof delta.reasoning_content === "string" && delta.reasoning_content) {
      out += this.ensureReasoning();
      this.fullReasoning += delta.reasoning_content;
      out += this.sse("response.reasoning_summary_text.delta", {
        type: "response.reasoning_summary_text.delta",
        item_id: this.activeReasoning!.id,
        output_index: this.activeReasoning!.outputIndex,
        summary_index: 0,
        delta: delta.reasoning_content,
      });
    }
    if (typeof delta.content === "string" && delta.content) {
      out += this.ensureMessage();
      this.fullText += delta.content;
      out += this.sse("response.output_text.delta", {
        type: "response.output_text.delta",
        item_id: this.activeMessage!.id,
        output_index: this.activeMessage!.outputIndex,
        content_index: 0,
        delta: delta.content,
      });
    }
    if (Array.isArray(delta.tool_calls)) {
      out += this.closeReasoning();
      out += this.closeMessage();
      for (const tc of delta.tool_calls) {
        const chatName = tc.function?.name || "tool";
        const meta = this.toolRegistry?.get(chatName);
        const callId = tc.id || `call_${randomUUID().slice(0, 8)}`;
        const name = meta?.name ?? chatName;
        const outputIndex = this.nextOutputIndex++;
        if (meta?.kind === "custom") {
          const id = `ctc_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
          const input = extractCustomToolInput(tc.function?.arguments);
          const item = {
            id,
            type: "custom_tool_call",
            call_id: callId,
            name,
            ...(meta.namespace ? { namespace: meta.namespace } : {}),
            input,
            status: "completed",
          };
          this.completedItems.push(item);
          out += this.sse("response.output_item.added", {
            type: "response.output_item.added",
            output_index: outputIndex,
            item: {
              id,
              type: "custom_tool_call",
              call_id: callId,
              name,
              ...(meta.namespace ? { namespace: meta.namespace } : {}),
              input: "",
              status: "in_progress",
            },
          });
          out += this.sse("response.custom_tool_call_input.delta", {
            type: "response.custom_tool_call_input.delta",
            item_id: id,
            output_index: outputIndex,
            delta: input,
          });
          out += this.sse("response.custom_tool_call_input.done", {
            type: "response.custom_tool_call_input.done",
            item_id: id,
            output_index: outputIndex,
            input,
          });
          out += this.sse("response.output_item.done", {
            type: "response.output_item.done",
            output_index: outputIndex,
            item,
          });
        } else {
          const id = `fc_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
          const args = tc.function?.arguments ?? "{}";
          const item = {
            id,
            type: "function_call",
            call_id: callId,
            name,
            ...(meta?.namespace ? { namespace: meta.namespace } : {}),
            arguments: args,
            status: "completed",
          };
          this.completedItems.push(item);
          out += this.sse("response.output_item.added", {
            type: "response.output_item.added",
            output_index: outputIndex,
            item: {
              id,
              type: "function_call",
              call_id: callId,
              name,
              ...(meta?.namespace ? { namespace: meta.namespace } : {}),
              arguments: "",
              status: "in_progress",
            },
          });
          out += this.sse("response.function_call_arguments.delta", {
            type: "response.function_call_arguments.delta",
            item_id: id,
            output_index: outputIndex,
            delta: args,
          });
          out += this.sse("response.function_call_arguments.done", {
            type: "response.function_call_arguments.done",
            item_id: id,
            output_index: outputIndex,
            arguments: args,
          });
          out += this.sse("response.output_item.done", {
            type: "response.output_item.done",
            output_index: outputIndex,
            item,
          });
        }
      }
    }
    return out;
  }

  finish(): string {
    if (this.finished) return "";
    this.finished = true;
    let out = this.ensureStarted();
    out += this.closeReasoning();
    out += this.closeMessage();
    out += this.sse("response.completed", {
      type: "response.completed",
      response: {
        id: this.respId,
        object: "response",
        created_at: this.createdAt,
        status: "completed",
        model: this.model,
        output: this.completedItems,
        output_text: this.fullText,
        usage: this.usage,
      },
    });
    return out;
  }
}
