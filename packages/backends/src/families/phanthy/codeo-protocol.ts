import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CortexError,
  type CanonicalEvent,
  type CanonicalMessage,
  type ResolvedBackendRequest,
} from "@cortex/contracts";
import { getPlatformAdapter } from "@cortex/platform";
import { wrapAgentContract } from "@cortex/protocol";
import { iterateSsePayloads } from "../../shared/async-utils.ts";

export const PHANTHY_CODEO_VERSION = "0.2.23";

export type CodeoWireProtocol = "chat" | "responses" | "messages";

export type CodeoPromptKey =
  | "default"
  | "gpt6"
  | "gpt"
  | "codex"
  | "claude"
  | "gpt-legacy"
  | "gemini"
  | "trinity"
  | "kimi";

const PROMPT_FILES: Record<CodeoPromptKey, { file: string; sha256: string }> = {
  default: {
    file: "prompt-default.txt",
    sha256: "204f7cab44dcd3fa7d0c0794936e0d9b7584b50480543c8a405f08502cf9e873",
  },
  gpt6: {
    file: "prompt-gpt6.txt",
    sha256: "e28a5a87d5068470f856afebe64caf89c821595e7b8dd511b086f0e949ce6cf1",
  },
  gpt: {
    file: "prompt-gpt.txt",
    sha256: "690d8f0c002ad0e2cc42669f3f0b5b5557b911d5263c149a7d1f8cd27bd5347f",
  },
  codex: {
    file: "prompt-codex.txt",
    sha256: "66d7a294e88882efe75b74300601a8145cac82cce15bd9fd5e32cee23df2af62",
  },
  claude: {
    file: "prompt-claude.txt",
    sha256: "e7e63dbfffc87fc18d273e6b33d6538c204c871935b53a7d700131747583addd",
  },
  "gpt-legacy": {
    file: "prompt-gpt-legacy.txt",
    sha256: "786c2bd1b8859cf0124fd64de5ae4d1ce87cebe981d25fdb08b534edb852a972",
  },
  gemini: {
    file: "prompt-gemini.txt",
    sha256: "4cece4c80652498fd889c3b00061a0c1f2418d5e801e09153785824e288a9248",
  },
  trinity: {
    file: "prompt-trinity.txt",
    sha256: "2418f17cdf081834d267d2e9d7f51d732f08a65db86342a552a3f5fc0587683f",
  },
  kimi: {
    file: "prompt-kimi.txt",
    sha256: "3070f2f8360f72cb9eae389c15cf4f20d97ffa6609c9a781f392b12cab36af20",
  },
};

const ASSETS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "codeo-prompts");
const promptCache = new Map<CodeoPromptKey, string>();

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function loadCodeoPromptBase(key: CodeoPromptKey): string {
  const cached = promptCache.get(key);
  if (cached !== undefined) return cached;
  const meta = PROMPT_FILES[key];
  const raw = readFileSync(path.join(ASSETS_DIR, meta.file), "utf8");
  const normalized = raw.replace(/\r\n/g, "\n");
  if (sha256Hex(normalized) !== meta.sha256) {
    throw new Error(`Codeo prompt asset integrity check failed: ${meta.file}`);
  }
  promptCache.set(key, normalized);
  return normalized;
}

export function codeoProtocolForModel(model: string): CodeoWireProtocol {
  const t = String(model || "").toLowerCase();
  if (t.startsWith("phana")) return "messages";
  if (t.startsWith("phano")) return "responses";
  if (t.includes("claude") || t === "phanthy-pro" || t === "phanthy-ultra") {
    return "messages";
  }
  if (t.includes("gpt")) return "responses";
  return "chat";
}

export function codeoPromptKeyForModel(model: string): CodeoPromptKey {
  const id = String(model || "");
  const lower = id.toLowerCase();
  if (id.includes("gpt-4") || id.includes("o1") || id.includes("o3")) return "gpt-legacy";
  if (id.includes("gpt")) {
    if (id.includes("gpt-6")) return "gpt6";
    if (id.includes("codex")) return "codex";
    return "gpt";
  }
  if (id.includes("gemini-")) return "gemini";
  if (id.includes("claude")) return "claude";
  if (lower.includes("trinity")) return "trinity";
  if (lower.includes("kimi")) return "kimi";
  return "default";
}

function findGitRoot(startDir: string): string | undefined {
  let cur = startDir.trim() || "/";
  for (let i = 0; i < 48; i += 1) {
    if (existsSync(path.join(cur, ".git"))) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return undefined;
}

export function buildCodeoSystemPrompt(opts: {
  model: string;
  workDir: string;
  cleanedClientSystem: string;
  now?: Date;
}): string {
  const workDir = (opts.workDir || "/").replace(/\/+$/, "") || "/";
  const gitRoot = findGitRoot(workDir);
  const root = gitRoot ?? "/";
  const today = (opts.now ?? new Date()).toDateString();
  const envBlock = [
    `You are powered by the model named ${opts.model}. The exact model ID is phanthy/${opts.model}`,
    "Here is some useful information about the environment you are running in:",
    "<env>",
    `  Working directory: ${workDir}`,
    `  Workspace root folder: ${root}`,
    `  Is directory a git repo: ${gitRoot ? "yes" : "no"}`,
    `  Platform: ${getPlatformAdapter().id}`,
    `  Today's date: ${today}`,
    "</env>",
  ].join("\n");
  const basePrompt = `${loadCodeoPromptBase(codeoPromptKeyForModel(opts.model))}\n\n${envBlock}`;
  if (/opencode/i.test(basePrompt)) {
    throw new CortexError("invalid_request", "Codeo 官方底座或工作路径含不兼容标识", {
      httpStatus: 400,
    });
  }
  return wrapAgentContract(basePrompt, opts.cleanedClientSystem);
}

export function buildCodeoHeaders(opts: {
  token: string;
  sessionId: string;
  protocol: CodeoWireProtocol;
  version?: string;
}): Record<string, string> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "*/*",
    authorization: `Bearer ${opts.token}`,
    "user-agent": `phanthy-codeo/${opts.version || PHANTHY_CODEO_VERSION}`,
    "x-phanthy-client-source": "cli",
    "x-phanthy-product": "phanthy_code",
    "x-phanthy-client": "cli",
    "x-phanthy-project": "global",
    "x-phanthy-request": randomUUID(),
    "x-phanthy-session": opts.sessionId,
  };
  if (opts.protocol === "messages") {
    headers["anthropic-version"] = "2023-06-01";
  }
  return headers;
}

export function codeoEndpointPath(protocol: CodeoWireProtocol): string {
  if (protocol === "responses") return "/responses";
  if (protocol === "messages") return "/messages";
  return "/chat/completions";
}

function contentPartsToText(content: CanonicalMessage["content"]): string {
  if (typeof content === "string") return content;
  return content
    .filter((p) => p.type === "text" && p.text)
    .map((p) => p.text!)
    .join("\n");
}

function toResponsesToolChoice(raw: unknown): unknown {
  if (typeof raw === "string") return raw;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  if (obj.type === "function") {
    if (typeof obj.name === "string" && obj.name.trim()) {
      return { type: "function", name: obj.name.trim() };
    }
    const fn =
      obj.function && typeof obj.function === "object"
        ? (obj.function as Record<string, unknown>)
        : null;
    if (fn && typeof fn.name === "string" && fn.name.trim()) {
      return { type: "function", name: fn.name.trim() };
    }
  }
  return raw;
}

function toAnthropicToolChoice(raw: unknown): Record<string, unknown> | undefined {
  if (typeof raw === "string") {
    if (raw === "auto") return { type: "auto" };
    if (raw === "required") return { type: "any" };
    if (raw === "none") return { type: "none" };
    return undefined;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  if (obj.type === "auto" || obj.type === "any" || obj.type === "none") {
    return { type: obj.type };
  }
  if (obj.type === "tool" && typeof obj.name === "string" && obj.name.trim()) {
    return { type: "tool", name: obj.name.trim() };
  }
  if (obj.type === "function") {
    const fn =
      obj.function && typeof obj.function === "object"
        ? (obj.function as Record<string, unknown>)
        : null;
    const name =
      typeof obj.name === "string" && obj.name.trim()
        ? obj.name.trim()
        : fn && typeof fn.name === "string" && fn.name.trim()
          ? fn.name.trim()
          : "";
    if (name) return { type: "tool", name };
  }
  return undefined;
}

export function buildCodeoRequestBody(opts: {
  protocol: CodeoWireProtocol;
  resolved: ResolvedBackendRequest;
  systemPrompt: string;
  sessionId: string;
  maxOutputTokens?: number | null;
}): Record<string, unknown> {
  const req = opts.resolved.request;
  const nonSystem = req.messages.filter((m) => m.role !== "system" && m.role !== "developer");
  const maxOut = req.maxTokens ?? opts.maxOutputTokens ?? 16384;

  if (opts.protocol === "chat") {
    const messages: Array<Record<string, unknown>> = [
      { role: "system", content: opts.systemPrompt },
    ];
    for (const m of nonSystem) {
      const msg: Record<string, unknown> = { role: m.role };
      if (typeof m.content === "string") {
        msg.content = m.content;
      } else {
        msg.content = m.content.map((p) =>
          p.type === "image_url" && p.imageUrl
            ? { type: "image_url", image_url: { url: p.imageUrl } }
            : { type: "text", text: p.text ?? "" },
        );
      }
      if (m.role === "assistant" && m.toolCalls?.length) {
        msg.reasoning_content = m.reasoningContent ?? "";
        msg.tool_calls = m.toolCalls.map((tc) => ({
          id: tc.id,
          type: "function",
          function: { name: tc.name, arguments: tc.arguments },
        }));
      }
      if (m.role === "tool" && m.toolCallId) {
        msg.tool_call_id = m.toolCallId;
      }
      messages.push(msg);
    }
    const body: Record<string, unknown> = {
      model: opts.resolved.actualModel,
      max_tokens: maxOut,
      messages,
      stream: true,
      stream_options: { include_usage: true },
    };
    if (req.tools?.length) {
      body.tools = req.tools.map((t) => ({
        type: "function",
        function: { name: t.name, description: t.description, parameters: t.parameters },
      }));
      if (req.toolChoice !== undefined) body.tool_choice = req.toolChoice;
    }
    if (opts.resolved.resolvedEffortWord) {
      body.reasoning_effort = opts.resolved.resolvedEffortWord;
    }
    return body;
  }

  if (opts.protocol === "responses") {
    const input: Array<Record<string, unknown>> = [
      { role: "developer", content: opts.systemPrompt },
    ];
    for (const m of nonSystem) {
      if (m.role === "tool") {
        input.push({
          type: "function_call_output",
          call_id: m.toolCallId || "",
          output: contentPartsToText(m.content),
        });
        continue;
      }
      if (m.role === "assistant") {
        const text = contentPartsToText(m.content);
        if (text) input.push({ role: "assistant", content: text });
        for (const tc of m.toolCalls ?? []) {
          input.push({
            type: "function_call",
            call_id: tc.id,
            name: tc.name,
            arguments: tc.arguments,
          });
        }
        continue;
      }
      if (typeof m.content === "string") {
        input.push({ role: "user", content: m.content });
      } else {
        input.push({
          role: "user",
          content: m.content.map((p) =>
            p.type === "image_url" && p.imageUrl
              ? { type: "input_image", image_url: p.imageUrl }
              : { type: "input_text", text: p.text ?? "" },
          ),
        });
      }
    }
    const body: Record<string, unknown> = {
      model: opts.resolved.actualModel,
      input,
      max_output_tokens: maxOut,
      store: false,
      include: ["reasoning.encrypted_content"],
      prompt_cache_key: opts.sessionId,
      stream: true,
    };
    if (req.tools?.length) {
      body.tools = req.tools.map((t) => ({
        type: "function",
        name: t.name,
        description: t.description ?? "",
        parameters: t.parameters ?? { type: "object", properties: {} },
      }));
      if (req.toolChoice !== undefined) {
        const tc = toResponsesToolChoice(req.toolChoice);
        if (tc !== undefined) body.tool_choice = tc;
      }
    }
    if (opts.resolved.resolvedEffortWord) {
      body.reasoning = { effort: opts.resolved.resolvedEffortWord };
    }
    return body;
  }

  // Anthropic `/messages`
  const messages: Array<{ role: "user" | "assistant"; content: Array<Record<string, unknown>> }> = [];
  const pushRole = (role: "user" | "assistant", blocks: Array<Record<string, unknown>>) => {
    if (blocks.length === 0) return;
    const prev = messages[messages.length - 1];
    if (prev && prev.role === role) {
      prev.content.push(...blocks);
    } else {
      messages.push({ role, content: blocks });
    }
  };
  for (const m of nonSystem) {
    if (m.role === "tool") {
      pushRole("user", [
        {
          type: "tool_result",
          tool_use_id: m.toolCallId || "",
          content: contentPartsToText(m.content),
        },
      ]);
      continue;
    }
    if (m.role === "assistant") {
      const blocks: Array<Record<string, unknown>> = [];
      const txt = contentPartsToText(m.content);
      if (txt) blocks.push({ type: "text", text: txt });
      for (const tc of m.toolCalls ?? []) {
        let inputObj: unknown = {};
        try {
          inputObj = JSON.parse(tc.arguments || "{}");
        } catch {
          inputObj = {};
        }
        blocks.push({ type: "tool_use", id: tc.id, name: tc.name, input: inputObj });
      }
      pushRole("assistant", blocks);
      continue;
    }
    const blocks: Array<Record<string, unknown>> = [];
    if (typeof m.content === "string") {
      blocks.push({ type: "text", text: m.content });
    } else {
      for (const p of m.content) {
        if (p.type === "text" && p.text) blocks.push({ type: "text", text: p.text });
        else if (p.type === "image_url" && p.imageUrl) {
          const dm = /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/.exec(p.imageUrl);
          if (dm) {
            blocks.push({
              type: "image",
              source: { type: "base64", media_type: dm[1], data: dm[2] },
            });
          } else {
            blocks.push({ type: "image", source: { type: "url", url: p.imageUrl } });
          }
        }
      }
    }
    pushRole("user", blocks);
  }
  const last = messages[messages.length - 1];
  if (last && last.content.length > 0) {
    last.content[last.content.length - 1].cache_control = { type: "ephemeral" };
  }
  const body: Record<string, unknown> = {
    model: opts.resolved.actualModel,
    max_tokens: maxOut,
    system: [
      { type: "text", text: opts.systemPrompt, cache_control: { type: "ephemeral" } },
    ],
    messages,
    stream: true,
  };
  if (req.tools?.length) {
    body.tools = req.tools.map((t) => ({
      name: t.name,
      description: t.description ?? "",
      input_schema: t.parameters ?? { type: "object", properties: {} },
    }));
    if (req.toolChoice !== undefined) {
      const tc = toAnthropicToolChoice(req.toolChoice);
      if (tc !== undefined) body.tool_choice = tc;
    }
  }
  if (opts.resolved.resolvedEffortWord) {
    const word = opts.resolved.resolvedEffortWord.toLowerCase();
    if (word === "none" || word === "off") {
      body.thinking = { type: "disabled" };
    } else {
      body.output_config = { effort: opts.resolved.resolvedEffortWord };
    }
  }
  return body;
}

export async function* streamCodeoResponsesSse(
  res: Response,
  signal: AbortSignal,
  onRawFrame?: (raw: string) => void,
): AsyncIterable<CanonicalEvent> {
  let sawTool = false;
  let completed = false;
  for await (const payload of iterateSsePayloads(res, signal, {
    label: "Codeo Responses",
    onRawFrame,
  })) {
    if (payload === "[DONE]") {
      completed = true;
      continue;
    }
    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(payload) as Record<string, unknown>;
    } catch {
      continue;
    }
    const t = String(ev.type || "");
    if (t === "error" || t === "response.failed") {
      const errObj = (ev.error ?? (ev.response as { error?: unknown } | undefined)?.error ?? {}) as {
        message?: string;
        code?: string;
      };
      throw new CortexError(
        "upstream_error",
        `Codeo Responses 错误: ${errObj.message || errObj.code || "stream error"}`,
        { httpStatus: 502 },
      );
    }
    if (t === "response.output_text.delta" && typeof ev.delta === "string") {
      yield { type: "text_delta", text: ev.delta };
    } else if (
      (t === "response.reasoning_text.delta" ||
        t === "response.reasoning_summary_text.delta" ||
        t === "response.reasoning.delta") &&
      typeof ev.delta === "string"
    ) {
      yield { type: "reasoning_delta", text: ev.delta };
    } else if (t === "response.output_item.done") {
      const item = ev.item as { type?: string; call_id?: string; id?: string; name?: string; arguments?: string } | undefined;
      if (item?.type === "function_call" && item.name) {
        sawTool = true;
        yield {
          type: "tool_call",
          call: {
            id: item.call_id || item.id || `call_${randomUUID().slice(0, 8)}`,
            name: item.name,
            arguments: item.arguments || "{}",
          },
        };
      }
    } else if (t === "response.completed" || t === "response.incomplete") {
      completed = true;
      const resp = ev.response as {
        usage?: {
          input_tokens?: number;
          output_tokens?: number;
          total_tokens?: number;
          input_tokens_details?: { cached_tokens?: number };
        };
      } | undefined;
      if (resp?.usage) {
        const p = resp.usage.input_tokens ?? 0;
        const c = resp.usage.output_tokens ?? 0;
        yield {
          type: "usage",
          usage: {
            promptTokens: p,
            completionTokens: c,
            totalTokens: resp.usage.total_tokens ?? p + c,
            ...(resp.usage.input_tokens_details?.cached_tokens != null
              ? { cachedTokens: resp.usage.input_tokens_details.cached_tokens }
              : {}),
          },
        };
      }
      yield {
        type: "done",
        finishReason: t === "response.incomplete" ? "length" : sawTool ? "tool_calls" : "stop",
      };
      return;
    }
  }
  if (!completed) {
    throw new CortexError("upstream_error", "Codeo Responses 事件流提前中断", { httpStatus: 502 });
  }
  yield { type: "done", finishReason: sawTool ? "tool_calls" : "stop" };
}

export async function* streamCodeoAnthropicSse(
  res: Response,
  signal: AbortSignal,
  onRawFrame?: (raw: string) => void,
): AsyncIterable<CanonicalEvent> {
  let promptTokens = 0;
  let completionTokens = 0;
  let cachedTokens = 0;
  let sawTool = false;
  let sawTerminal = false;
  const toolBlocks = new Map<number, { id: string; name: string; json: string }>();
  let finishReason: "stop" | "tool_calls" | "length" = "stop";

  for await (const payload of iterateSsePayloads(res, signal, {
    label: "Codeo Messages",
    onRawFrame,
  })) {
    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(payload) as Record<string, unknown>;
    } catch {
      continue;
    }
    const t = String(ev.type || "");
    if (t === "error") {
      const errObj = (ev.error ?? {}) as { message?: string; type?: string };
      throw new CortexError(
        "upstream_error",
        `Codeo Messages 错误: ${errObj.message || errObj.type || "stream error"}`,
        { httpStatus: 502 },
      );
    }
    if (t === "message_start") {
      const u = ((ev.message as { usage?: Record<string, number> } | undefined)?.usage ?? {});
      const uncachedInput = Math.max(0, Number(u.input_tokens ?? 0) || 0);
      const cacheRead = Math.max(0, Number(u.cache_read_input_tokens ?? 0) || 0);
      const cacheCreate = Math.max(0, Number(u.cache_creation_input_tokens ?? 0) || 0);
      promptTokens = uncachedInput + cacheRead + cacheCreate;
      cachedTokens = cacheRead;
    } else if (t === "content_block_start") {
      const cb = ev.content_block as { type?: string; id?: string; name?: string } | undefined;
      const idx = Number(ev.index ?? 0);
      if (cb?.type === "tool_use" && cb.name) {
        toolBlocks.set(idx, {
          id: cb.id || `call_${idx}`,
          name: cb.name,
          json: "",
        });
      }
    } else if (t === "content_block_delta") {
      const d = ev.delta as { type?: string; text?: string; thinking?: string; partial_json?: string } | undefined;
      const idx = Number(ev.index ?? 0);
      if (d?.type === "text_delta" && d.text) {
        yield { type: "text_delta", text: d.text };
      } else if (d?.type === "thinking_delta" && d.thinking) {
        yield { type: "reasoning_delta", text: d.thinking };
      } else if (d?.type === "input_json_delta" && d.partial_json) {
        const tb = toolBlocks.get(idx);
        if (tb) tb.json += d.partial_json;
      }
    } else if (t === "content_block_stop") {
      const idx = Number(ev.index ?? 0);
      const tb = toolBlocks.get(idx);
      if (tb) {
        sawTool = true;
        toolBlocks.delete(idx);
        yield {
          type: "tool_call",
          call: { id: tb.id, name: tb.name, arguments: tb.json || "{}" },
        };
      }
    } else if (t === "message_delta") {
      const u = ev.usage as
        | {
            input_tokens?: number;
            cache_read_input_tokens?: number;
            cache_creation_input_tokens?: number;
            output_tokens?: number;
          }
        | undefined;
      if (u?.output_tokens != null) completionTokens = u.output_tokens;
      if (
        u?.input_tokens != null ||
        u?.cache_read_input_tokens != null ||
        u?.cache_creation_input_tokens != null
      ) {
        const uncachedInput = Math.max(0, Number(u.input_tokens ?? 0) || 0);
        const cacheRead = Math.max(0, Number(u.cache_read_input_tokens ?? cachedTokens) || 0);
        const cacheCreate = Math.max(0, Number(u.cache_creation_input_tokens ?? 0) || 0);
        const deltaPrompt = uncachedInput + cacheRead + cacheCreate;
        if (deltaPrompt > promptTokens) promptTokens = deltaPrompt;
        if (u.cache_read_input_tokens != null) cachedTokens = cacheRead;
      }
      const stop = (ev.delta as { stop_reason?: string } | undefined)?.stop_reason;
      if (stop) sawTerminal = true;
      if (stop === "tool_use") finishReason = "tool_calls";
      else if (stop === "max_tokens") finishReason = "length";
    } else if (t === "message_stop") {
      sawTerminal = true;
    }
  }

  if (!sawTerminal) {
    throw new CortexError("upstream_error", "Codeo Messages 事件流提前中断", { httpStatus: 502 });
  }

  if (promptTokens > 0 || completionTokens > 0 || cachedTokens > 0) {
    yield {
      type: "usage",
      usage: {
        promptTokens,
        completionTokens,
        totalTokens: promptTokens + completionTokens,
        ...(cachedTokens > 0 ? { cachedTokens } : {}),
      },
    };
  }
  yield {
    type: "done",
    finishReason: finishReason === "length" ? "length" : sawTool ? "tool_calls" : finishReason,
  };
}
