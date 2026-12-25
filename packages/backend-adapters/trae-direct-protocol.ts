/**
 * Trae 直连协议层（纯函数 + 解析器，无 IO，便于单测）：
 * - `llm_utils_chat` 请求体改写（OpenAI Chat 形态 → Trae 私有字段）；
 * - 私有 SOLO SSE 解析（`event: output / token_usage / done / error`）；
 * - 思考内容的累计/增量去重（ReasoningGate）；
 * - 用量映射与错误分类。
 *
 * 字段形状参考社区已验证实现（Buddy Switch / magpie 插件），仅独立重写，不复制代码。
 */
import { createHash } from "node:crypto";
import { BackendError } from "./error.ts";

export const TRAE_DIRECT_DEFAULT_PROMPT_MAX_TOKENS = 168_000;
export const TRAE_DIRECT_WORKSPACE_ID = "e04cdd";
export const TRAE_DIRECT_APP_ID = "6eefa01c-1036-4c7e-9ca5-d891f63bfcd8";

/** `llm_utils_chat` 上游返回的私有事件。 */
export type SoloEvent = {
  event: string;
  response: string;
  reasoning: string;
  usage?: SoloUsage;
  finishReason?: string;
  error?: { code: number | null; message: string; plan?: string };
  bareDone?: boolean;
};

export type SoloUsage = {
  prompt: number;
  completion: number;
  total: number;
  reasoning: number;
  /** `null` = 上游没报或报了 0（0 视为未观测，不当作明确未命中）。 */
  cached: number | null;
  cacheCreation: number | null;
  credit: number | null;
};

const num = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.round(value)
    : typeof value === "string" && /^\d{1,15}$/.test(value.trim())
      ? Number(value.trim())
      : null;

const float = (value: unknown): number | null => {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
};

function firstCached(raw: any, prompt: number): number | null {
  const candidates = [
    num(raw?.prompt_cache_hit_tokens),
    num(raw?.prompt_tokens_details?.cached_tokens),
    num(raw?.cache_read_input_tokens),
    num(raw?.cached_tokens),
    num(raw?.cache_read_tokens),
  ];
  for (const value of candidates) {
    if (value !== null) return Math.min(value, prompt);
  }
  return null;
}

function firstCacheCreation(raw: any, prompt: number): number | null {
  const candidates = [
    num(raw?.cache_creation_input_tokens),
    num(raw?.cache_creation_tokens),
    num(raw?.cache_write_tokens),
  ];
  for (const value of candidates) {
    if (value !== null) return Math.min(value, prompt);
  }
  return null;
}

function creditOf(raw: any): number | null {
  for (const key of ["credit", "credits", "extra_credits"]) {
    const value = float(raw?.[key]);
    if (value !== null) return value;
  }
  return null;
}

/** 解析 `token_usage` 事件（兼容扁平字段与嵌套 `usage` 对象两种形态）。 */
export function parseSoloUsage(value: any): SoloUsage {
  const nested =
    value?.usage && typeof value.usage === "object" && !Array.isArray(value.usage)
      ? value.usage
      : null;
  const raw = nested ? { ...value, ...nested } : value;
  const prompt = num(raw?.prompt_tokens) ?? num(raw?.input_tokens) ?? 0;
  const completion =
    num(raw?.completion_tokens) ?? num(raw?.output_tokens) ?? 0;
  const totalRaw = num(raw?.total_tokens);
  const total = totalRaw && totalRaw > 0 ? totalRaw : prompt + completion;
  const reasoning =
    num(raw?.reasoning_tokens) ?? num(raw?.reasoning_output_tokens) ?? 0;
  const cached = firstCached(raw, prompt);
  const cacheCreation = firstCacheCreation(raw, prompt);
  return {
    prompt,
    completion,
    total,
    reasoning,
    // 0 在 SOLO 线可能是占位（未观测），统一按未知处理；只有 >0 才是可证命中。
    cached: cached && cached > 0 ? cached : null,
    cacheCreation: cacheCreation && cacheCreation > 0 ? cacheCreation : null,
    credit: creditOf(raw),
  };
}

export function isMeaningfulUsage(usage: SoloUsage | null | undefined): boolean {
  return Boolean(usage && usage.total > 0);
}

/** SOLO 事件 → Cortex `normalizeUsage` 接受的原始用量对象。 */
export function toCortexUsage(usage: SoloUsage) {
  const out: Record<string, number> = {
    inputTokens: usage.prompt,
    outputTokens: usage.completion,
    totalTokens: usage.prompt + usage.completion,
  };
  if (usage.cached && usage.cached > 0) out.cachedInputTokens = usage.cached;
  if (usage.cacheCreation && usage.cacheCreation > 0)
    out.cacheWriteInputTokens = usage.cacheCreation;
  if (usage.reasoning > 0) out.reasoningOutputTokens = usage.reasoning;
  return out;
}

/** 跨帧合并用量：后到的 0 不得抹掉同轮早先帧的正值（与缓存三态口径一致）。 */
export function mergeSoloUsage(
  previous: SoloUsage | null,
  latest: SoloUsage,
): SoloUsage {
  return {
    ...latest,
    cached: latest.cached ?? previous?.cached ?? null,
    cacheCreation: latest.cacheCreation ?? previous?.cacheCreation ?? null,
    credit: latest.credit ?? previous?.credit ?? null,
  };
}

/**
 * v3 任务一轮可能多次调用模型（每次带一份 token_usage）：prompt 相同的相邻帧
 * 视为同一调用重复上报；prompt 不同的多帧取第一帧的输入/缓存，输出与思考求和。
 */
export function aggregateV3Usage(frames: SoloUsage[]): SoloUsage | null {
  if (!frames.length) return null;
  const each = frames.filter((u, i) => u.prompt !== frames[i + 1]?.prompt);
  if (!each.length) return null;
  if (each.length === 1) return each[0];
  const first = each[0];
  const completion = each.reduce((sum, u) => sum + u.completion, 0);
  const reasoning = each.reduce((sum, u) => sum + u.reasoning, 0);
  const credits = each
    .map((u) => u.credit)
    .filter((v): v is number => typeof v === "number");
  return {
    ...first,
    completion,
    total: first.prompt + completion,
    reasoning,
    credit: credits.length ? credits.reduce((a, b) => a + b, 0) : null,
  };
}

/** 正文里整段是 `{"reasoning_content": "…"}` 时拆出思考；半截 JSON 原样当正文。 */
export function splitInlineReasoning(
  text: string,
): { content: string; reasoning: string } | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      typeof parsed.reasoning_content === "string" &&
      (parsed.content === undefined ||
        parsed.content === null ||
        typeof parsed.content === "string")
    ) {
      return {
        content: typeof parsed.content === "string" ? parsed.content : "",
        reasoning: parsed.reasoning_content,
      };
    }
  } catch {
    // 半截 JSON：按普通正文处理。
  }
  return null;
}

function normalizeFinishReason(raw: string | undefined): string {
  const value = (raw ?? "").trim();
  if (
    value === "max_tokens" ||
    value === "max_output_tokens" ||
    value === "length"
  )
    return "length";
  if (!value) return "stop";
  return value;
}

function contentFields(object: Record<string, any>): {
  content: string;
  reasoning: string;
} {
  let content = "";
  let reasoning = "";
  for (const key of ["response", "content", "message", "delta"]) {
    const value = object[key];
    if (typeof value === "string") {
      if (!content) content = value;
    } else if (value && typeof value === "object" && !Array.isArray(value)) {
      if (!content && typeof value.content === "string")
        content = value.content;
      if (!reasoning && typeof value.reasoning_content === "string")
        reasoning = value.reasoning_content;
    }
  }
  return { content, reasoning };
}

export function parseSoloEvent(eventName: string, data: string): SoloEvent {
  const event = eventName.trim();
  const parsed: SoloEvent = { event, response: "", reasoning: "" };
  const trimmed = data.trim();
  if (!trimmed) return parsed;
  if (trimmed === "[DONE]") {
    parsed.bareDone = true;
    parsed.event = "bare_done";
    return parsed;
  }
  let raw: any;
  try {
    raw = JSON.parse(trimmed);
  } catch {
    return parsed;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return parsed;
  switch (event) {
    case "output":
    case "thought":
    case "content":
    case "message":
    case "delta":
    case "": {
      let { content, reasoning } = contentFields(raw);
      if (!content && typeof raw.thought === "string") content = raw.thought;
      if (typeof raw.reasoning_content === "string")
        reasoning += raw.reasoning_content;
      const inline = splitInlineReasoning(content);
      if (inline) {
        content = inline.content;
        reasoning += inline.reasoning;
      }
      parsed.response = content;
      parsed.reasoning = reasoning;
      break;
    }
    case "token_usage":
      parsed.usage = parseSoloUsage(raw);
      break;
    case "done":
      parsed.finishReason = normalizeFinishReason(
        typeof raw.finish_reason === "string" ? raw.finish_reason : "stop",
      );
      break;
    case "turn_completion":
      parsed.finishReason = "stop";
      break;
    case "error": {
      const code = num(raw.code);
      const message =
        typeof raw.message === "string" && raw.message.trim()
          ? raw.message.trim().slice(0, 300)
          : "Trae 上游返回了未描述的错误";
      let plan: string | undefined;
      const planRaw = raw.extra?.plan;
      if (typeof planRaw === "string" && planRaw.trim())
        plan = planRaw.trim();
      else if (planRaw && typeof planRaw === "object") {
        const name = planRaw.name ?? planRaw.plan_name ?? planRaw.type;
        if (typeof name === "string" && name.trim()) plan = name.trim();
      }
      parsed.error = { code, message, ...(plan ? { plan } : {}) };
      break;
    }
    default:
      break;
  }
  return parsed;
}

/** 增量 SOLO SSE 解析器：按行切分、空行收尾一个事件；跨 chunk 保留半截行。 */
export class SoloParser {
  private buffer = "";
  private eventName = "";
  private data = "";

  feed(chunk: string): SoloEvent[] {
    this.buffer += chunk;
    const events: SoloEvent[] = [];
    let index = this.buffer.indexOf("\n");
    while (index >= 0) {
      const line = this.buffer.slice(0, index).replace(/\r$/, "");
      this.buffer = this.buffer.slice(index + 1);
      const done = this.scanLine(line);
      if (done) events.push(done);
      index = this.buffer.indexOf("\n");
    }
    return events;
  }

  finish(): SoloEvent[] {
    const events: SoloEvent[] = [];
    if (this.buffer) {
      const line = this.buffer.replace(/\r$/, "");
      this.buffer = "";
      const done = this.scanLine(line);
      if (done) events.push(done);
    }
    if (this.eventName || this.data) events.push(this.buildEvent());
    return events;
  }

  private scanLine(line: string): SoloEvent | null {
    if (!line) {
      if (!this.eventName && !this.data) return null;
      return this.buildEvent();
    }
    // `id:N` / `retry:` 等字段忽略。
    if (line.startsWith("event:")) {
      this.eventName = line.slice(6).trim();
    } else if (line.startsWith("data:")) {
      this.data += line.slice(5);
    }
    return null;
  }

  private buildEvent(): SoloEvent {
    const event = this.eventName;
    const data = this.data;
    this.eventName = "";
    this.data = "";
    return parseSoloEvent(event, data);
  }
}

function isCharBoundary(text: string, index: number): boolean {
  if (index <= 0 || index >= text.length) return true;
  const code = text.charCodeAt(index);
  return !(code >= 0xdc00 && code <= 0xdfff);
}

function windowTail(text: string, window = 8192): string {
  if (text.length <= window) return text;
  let cut = text.length - window;
  while (cut < text.length && !isCharBoundary(text, cut)) cut++;
  return text.slice(cut);
}

/**
 * 思考内容去重：SOLO 线的思考既可能是增量帧，也可能是累计重发（整段重复）。
 * 维护已发长度 + 8KB 尾部窗口 + 上一帧，只下发新增后缀。
 */
export class ReasoningGate {
  private emittedLen = 0;
  private tail = "";
  private lastFrame = "";

  take(incoming: string): string {
    if (!incoming) return "";
    if (this.isCumulative(incoming)) {
      const suffix = incoming.slice(this.emittedLen);
      this.rememberCumulative(incoming);
      return suffix;
    }
    if (incoming === this.lastFrame) return "";
    this.rememberIncremental(incoming);
    return incoming;
  }

  private isCumulative(incoming: string): boolean {
    if (incoming.length < this.emittedLen) return false;
    if (!isCharBoundary(incoming, this.emittedLen)) return false;
    if (!this.tail) return this.emittedLen === 0;
    const overlap = Math.min(this.tail.length, this.emittedLen);
    const start = this.emittedLen - overlap;
    return incoming.slice(start, this.emittedLen) === this.tail;
  }

  private rememberCumulative(incoming: string): void {
    this.emittedLen = incoming.length;
    const windowed = windowTail(incoming);
    this.tail = windowed;
    this.lastFrame = windowed;
  }

  private rememberIncremental(incoming: string): void {
    this.emittedLen += incoming.length;
    this.tail += incoming;
    if (this.tail.length > 8192) this.tail = windowTail(this.tail);
    this.lastFrame = windowTail(incoming);
  }
}

/** 确定性 UUID 形态（sha256 → v4 形态），同一对话/账号稳定，跨账号不同。 */
export function stableConversationUuid(source: string, salt: string): string {
  const digest = createHash("sha256").update(`${salt}:${source}`).digest();
  const bytes = Buffer.from(digest.subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const EFFORT_RANK: Record<string, number> = {
  off: 0,
  none: 0,
  minimal: 1,
  light: 2,
  low: 2,
  medium: 3,
  high: 4,
  extra_high: 5,
  xhigh: 5,
  max: 6,
  ultra: 6,
};

/** 把请求档位映射到模型自己声明的 Trae 档位词表（light/high/extra_high…）。 */
export function mapTraeDirectEffort(
  requested: string | undefined,
  declared: readonly string[] | undefined,
): string | undefined {
  const want = requested?.trim();
  if (!want || !declared?.length) return undefined;
  const exact = declared.find((item) => item.toLowerCase() === want.toLowerCase());
  if (exact) return exact;
  const wantRank = EFFORT_RANK[want.toLowerCase()];
  if (wantRank === undefined) return undefined;
  let best: { rank: number; value: string } | null = null;
  let lowest: { rank: number; value: string } | null = null;
  for (const item of declared) {
    const rank = EFFORT_RANK[item.toLowerCase()];
    if (rank === undefined) continue;
    if (!lowest || rank < lowest.rank) lowest = { rank, value: item };
    if (rank <= wantRank && (!best || rank > best.rank)) best = { rank, value: item };
  }
  return best?.value ?? lowest?.value;
}

type ContentBlock = { type: string; [key: string]: any };

function contentBlocks(content: any): ContentBlock[] {
  if (typeof content === "string")
    return content ? [{ type: "text", text: content }] : [];
  if (Array.isArray(content))
    return content.filter(
      (part): part is ContentBlock =>
        Boolean(part) && typeof part === "object" && typeof part.type === "string",
    );
  if (content == null) return [];
  return [{ type: "text", text: String(content) }];
}

function textOf(blocks: ContentBlock[]): string {
  return blocks
    .map((block) => (typeof block.text === "string" ? block.text : ""))
    .filter((text) => text.trim())
    .join("\n");
}

/**
 * 把 Cortex 归一化后的消息转成 `llm_utils_chat` 接受的形态：
 * - 历史 assistant `tool_calls` → 文本 `[tool_call] name(args)`（文本工具协议下模型只需看到文本）；
 * - `role: tool` → `role: user` 的 `[tool_result] …`（上游不收无 tools 声明的 tool 角色，否则 4027）；
 * - 相邻同角色消息合并；content 统一为 `[{type:"text", text}]` 块数组。
 */
export function normalizeTraeDirectMessages(messages: any[]): any[] {
  const out: { role: string; content: ContentBlock[] }[] = [];
  for (const message of Array.isArray(messages) ? messages : []) {
    if (!message || typeof message !== "object") continue;
    const rawRole = typeof message.role === "string" ? message.role : "user";
    const role = rawRole === "developer" ? "system" : rawRole;
    if (role === "tool") {
      const text = textOf(contentBlocks(message.content)) || "(no output)";
      out.push({
        role: "user",
        content: [{ type: "text", text: `[tool_result] ${text}` }],
      });
      continue;
    }
    let blocks = contentBlocks(message.content);
    if (role === "assistant" && Array.isArray(message.tool_calls) && message.tool_calls.length) {
      const lines = message.tool_calls
        .map((call: any) => {
          const name =
            typeof call?.function?.name === "string" && call.function.name
              ? call.function.name
              : "unknown";
          const args =
            typeof call?.function?.arguments === "string"
              ? call.function.arguments
              : "";
          return `[tool_call] ${name}(${args})`;
        })
        .join("\n");
      blocks = [...blocks, { type: "text", text: lines }];
    }
    if (!blocks.length) blocks = [{ type: "text", text: "" }];
    const previous = out[out.length - 1];
    if (previous && previous.role === role) {
      previous.content = [...previous.content, ...blocks];
    } else {
      out.push({ role, content: blocks });
    }
  }
  return out;
}

export type TraeDirectPayloadInput = {
  model: string;
  functionName: string;
  messages: any[];
  uid: string;
  deviceId: string;
  machineId: string;
  sessionId?: string;
  effort?: string;
  declaredEfforts?: readonly string[];
  promptMaxTokens?: number | null;
  isMaxMode?: boolean;
  ideVersion: string;
  ideVersionCode: string;
  appId?: string;
  packageType?: string;
  workspaceId?: string;
};

/** 构造 `POST /api/agent/v3/llm_utils_chat` 请求体（纯函数）。 */
export function buildTraeDirectPayload(input: TraeDirectPayloadInput) {
  const messages = normalizeTraeDirectMessages(input.messages);
  const firstUser = messages.find((m) => m.role === "user");
  const identitySource =
    input.sessionId?.trim() ||
    (firstUser
      ? createHash("sha256")
          .update(JSON.stringify(firstUser.content))
          .digest("hex")
          .slice(0, 32)
      : "anonymous");
  const derive = (salt: string) =>
    stableConversationUuid(`${identitySource}|uid:${input.uid}`, salt);
  const effort = mapTraeDirectEffort(input.effort, input.declaredEfforts);
  const body: Record<string, any> = {
    model: input.model,
    messages,
    config_name: input.model,
    model_name: `${input.model}__dev`,
    function: input.functionName,
    stream: true,
    mode: "FunctionCall",
    conversation_id: derive("conv"),
    session_id: derive("sess"),
    project_id: derive("proj"),
    user_id: input.uid,
    device_id: input.deviceId,
    machine_id: input.machineId,
    workspace_id: input.workspaceId ?? TRAE_DIRECT_WORKSPACE_ID,
    prompt_max_tokens:
      typeof input.promptMaxTokens === "number" &&
      Number.isSafeInteger(input.promptMaxTokens) &&
      input.promptMaxTokens > 0
        ? input.promptMaxTokens
        : TRAE_DIRECT_DEFAULT_PROMPT_MAX_TOKENS,
    ide_version: input.ideVersion,
    ide_version_code: input.ideVersionCode,
    app_id: input.appId ?? TRAE_DIRECT_APP_ID,
    package_type: input.packageType ?? "stable_cn",
  };
  if (input.isMaxMode) body.is_max_mode = true;
  if (effort) {
    body.reasoning_effort = effort;
    body.model_info = { reasoning_effort_level: effort };
  }
  return body;
}

export type TraeUpstreamError = {
  code: number | null;
  message: string;
  plan?: string;
};

export function parseTraeUpstreamError(bodyText: string): TraeUpstreamError {
  let code: number | null = null;
  let message = "";
  let plan: string | undefined;
  try {
    const parsed = JSON.parse(bodyText);
    if (parsed && typeof parsed === "object") {
      const numeric = parsed.code;
      if (typeof numeric === "number" && Number.isFinite(numeric))
        code = numeric;
      else if (typeof numeric === "string" && /^\d+$/.test(numeric))
        code = Number(numeric);
      const envelope = parsed?.ResponseMetadata?.Error;
      if (envelope && typeof envelope === "object") {
        const envCode = envelope.Code;
        if (
          code === null &&
          (typeof envCode === "number" || /^\d+$/.test(String(envCode ?? "")))
        )
          code = Number(envCode);
        if (typeof envelope.Message === "string" && !message)
          message = envelope.Message;
      }
      if (typeof parsed.message === "string") message = parsed.message;
      else if (typeof parsed.error?.message === "string")
        message = parsed.error.message;
      const planRaw = parsed.extra?.plan;
      if (typeof planRaw === "string") plan = planRaw;
      else if (planRaw && typeof planRaw === "object") {
        const name = planRaw.name ?? planRaw.plan_name ?? planRaw.type;
        if (typeof name === "string") plan = name;
      }
    }
  } catch {
    // 非 JSON 错误体：按纯文本截断。
  }
  if (!message) message = bodyText.replace(/\s+/g, " ").trim();
  return {
    code,
    message: message.slice(0, 200),
    ...(plan ? { plan } : {}),
  };
}

function upstreamMessageSuffix(message: string): string {
  const clean = message.replace(/\s+/g, " ").trim().slice(0, 140);
  return clean ? `（${clean}）` : "";
}

/** HTTP 非 2xx → 类型化 BackendError（决定是否可切换/冷却由路由池按 code 判断）。 */
export function classifyTraeDirectHttpError(
  status: number,
  bodyText: string,
): BackendError {
  const detail = parseTraeUpstreamError(bodyText);
  const diagnostics = { upstream_status: status };
  if (detail.code === 4011 || /access_rejected/i.test(bodyText)) {
    return new BackendError(
      "trae_unavailable",
      "Trae 直连端点拒绝了本账号的 llm_utils_chat 请求（access_rejected）；可改用官方 CLI 路由或稍后重试。",
      "trae_direct_access_rejected",
      { diagnostics },
    );
  }
  if (
    status === 401 ||
    detail.code === 401 ||
    detail.code === 1001 ||
    detail.code === 20101
  ) {
    return new BackendError(
      "trae_unavailable",
      "Trae CN 登录已失效，请重新登录客户端后重试。",
      "trae_direct_login_required",
      { diagnostics },
    );
  }
  if (status === 403) {
    return new BackendError(
      "trae_unavailable",
      `Trae 上游拒绝了本次请求（HTTP 403）${upstreamMessageSuffix(detail.message)}`,
      "trae_direct_forbidden",
      { diagnostics },
    );
  }
  if (detail.code === 1005) {
    return new BackendError(
      "quota_exhausted",
      `Trae 账号当前套餐不支持或额度已用尽${upstreamMessageSuffix(detail.message)}`,
      "trae_plan_limit",
      { diagnostics },
    );
  }
  if (detail.code === 4023 || detail.code === 4001) {
    return new BackendError(
      "upstream_rejected",
      `Trae 上游认为请求参数无效${upstreamMessageSuffix(detail.message)}`,
      "trae_param_invalid",
      { diagnostics },
    );
  }
  if (status === 402) {
    return new BackendError(
      "quota_exhausted",
      `Trae 账号额度不足（HTTP 402）${upstreamMessageSuffix(detail.message)}`,
      "trae_http_402",
      { diagnostics },
    );
  }
  if (status === 429) {
    return new BackendError(
      "rate_limited",
      `Trae 上游限流（HTTP 429）${upstreamMessageSuffix(detail.message)}`,
      "trae_http_429",
      { diagnostics },
    );
  }
  if (status >= 500) {
    return new BackendError(
      "upstream_unavailable",
      `Trae 上游服务暂时不可用（HTTP ${status}）`,
      `trae_http_${status}`,
      { retryable: true, diagnostics },
    );
  }
  return new BackendError(
    "upstream_rejected",
    `Trae 上游拒绝了请求（HTTP ${status}）${upstreamMessageSuffix(detail.message)}`,
    `trae_http_${status}`,
    { diagnostics },
  );
}

/** 流内 `event: error` → 类型化 BackendError。 */
export function classifyTraeDirectSseError(error: {
  code: number | null;
  message: string;
  plan?: string;
}): BackendError {
  const code = error.code;
  const suffix = upstreamMessageSuffix(error.message);
  if (code === 1001 || code === 20101) {
    return new BackendError(
      "trae_unavailable",
      `Trae CN 会话已过期，请重新登录客户端后重试${suffix}`,
      "trae_direct_login_required",
    );
  }
  if (code === 4011) {
    return new BackendError(
      "trae_unavailable",
      "Trae 直连端点拒绝了本账号的 llm_utils_chat 请求（access_rejected）；可改用官方 CLI 路由或稍后重试。",
      "trae_direct_access_rejected",
    );
  }
  if (code === 1005) {
    return new BackendError(
      "quota_exhausted",
      `Trae 账号当前套餐不支持或额度已用尽${suffix}`,
      "trae_plan_limit",
    );
  }
  if (code === 4023 || code === 4001) {
    return new BackendError(
      "upstream_rejected",
      `Trae 上游认为请求参数无效${suffix}`,
      "trae_param_invalid",
    );
  }
  if (code === 4027 || code === 11148) {
    return new BackendError(
      "upstream_rejected",
      `Trae 上游拒绝了请求体或工具历史${suffix}`,
      "trae_bad_request",
    );
  }
  if (/rate\s*limit|too many requests/i.test(error.message)) {
    return new BackendError(
      "rate_limited",
      `Trae 上游限流${suffix}`,
      "trae_stream_rate_limited",
    );
  }
  return new BackendError(
    "upstream_rejected",
    `Trae 上游返回错误${suffix}`,
    `trae_stream_error_${code ?? "unknown"}`,
  );
}
