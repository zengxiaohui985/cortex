/**
 * Trae CN `create_agent_task`（agent v3）出站协议：当 `llm_utils_chat` 被端点级
 * `403 4011 access_rejected` 拒绝时，官方客户端仍可用的另一条通道。
 *
 * 本模块按社区已验证的线格式独立实现（不复制代码）：
 * 1. 把消息拍平为 SOLO 会话提示词，组装 v3 请求体（`render_context.variables` 等）；
 * 2. 请求体 AES-256-GCM 加封（内置混淆密钥 + 随机 salt 派生会话密钥，AAD=时间戳）；
 * 3. v3 任务事件流（`thought` / `output` / `token_usage` / `turn_completion` / `error`）
 *    翻译成既有 SOLO 事件（`SoloEvent`），后续流处理与 `llm_utils_chat` 共用。
 */
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import {
  parseSoloUsage,
  type SoloEvent,
  type SoloUsage,
} from "./trae-direct-protocol.ts";

export const TRAE_V3_PATH = "/api/agent/v3/create_agent_task";
export const TRAE_V3_CLIENT_VERSION = "3.4.38";
export const TRAE_V3_CLIENT_CODE = "20261124";
const V3_PLUGIN_CHANNEL = "stable_cn";
const TRAE_APP_ID = "6eefa01c-1036-4c7e-9ca5-d891f63bfcd8";
/**
 * 客户端内置混淆密钥（非账号凭据；每次请求与随机 salt XOR 派生会话密钥）。
 * 取自社区对 2026-12 客户端抓包的核对（magpie `agentv3.mjs` / trae2api-hub）。
 */
const V3_BASE_KEY = Buffer.from(
  "6195f24ca4d430f8a4833de7db8dac37d148a084e7464a351ffa68585c16b955",
  "hex",
);

export type SealedV3 = { body: string; pin: string; at: string };

/** 加封 v3 请求体（默认随机 salt/nonce；测试可显式传入）。 */
export function sealV3(
  plain: string,
  atSeconds: number,
  salt: Buffer = randomBytes(8),
  nonce: Buffer = randomBytes(12),
): SealedV3 {
  if (salt.length !== 8 || nonce.length !== 12)
    throw new Error("invalid v3 seal parameters");
  const key = Buffer.from(V3_BASE_KEY);
  for (let i = 0; i < 8; i++) key[i] ^= salt[i];
  const at = String(atSeconds);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.from(at, "ascii"));
  const ciphertext = Buffer.concat([
    cipher.update(plain, "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return {
    body: Buffer.concat([nonce, ciphertext, tag]).toString("base64"),
    pin: salt.toString("hex"),
    at,
  };
}

/** `sealV3` 的逆运算（仅测试/排查用）。 */
export function unsealV3(
  body: string,
  pin: string,
  at: string,
): string | null {
  try {
    const blob = Buffer.from(body, "base64");
    if (blob.length < 12 + 16) return null;
    const salt = Buffer.from(pin, "hex");
    if (salt.length !== 8) return null;
    const key = Buffer.from(V3_BASE_KEY);
    for (let i = 0; i < 8; i++) key[i] ^= salt[i];
    const nonce = blob.subarray(0, 12);
    const tag = blob.subarray(blob.length - 16);
    const ciphertext = blob.subarray(12, blob.length - 16);
    const decipher = createDecipheriv("aes-256-gcm", key, nonce);
    decipher.setAAD(Buffer.from(at, "ascii"));
    decipher.setAuthTag(tag);
    return Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    return null;
  }
}

function hex32(): string {
  return randomUUID().replaceAll("-", "");
}

/** v3 出站请求头（含解封所需的 `X-Request-Pin` / `X-Requested-At`）。 */
export function buildV3Headers(input: {
  jwt: string;
  uid: string;
  deviceId: string;
  machineId: string;
  sealed: SealedV3;
  nowMs: number;
}): Record<string, string> {
  const trace = hex32().slice(0, 16) + hex32().slice(0, 16);
  const span = hex32().slice(0, 16);
  const requestUuid = randomUUID();
  return {
    "content-type": "application/json",
    accept: "text/event-stream",
    "accept-encoding": "identity",
    "user-agent": "TraeClient/TTNet",
    authorization: `Cloud-IDE-JWT ${input.jwt}`,
    "x-cloudide-token": input.jwt,
    "x-ide-token": input.jwt,
    "x-uid": input.uid,
    "x-app-id": TRAE_APP_ID,
    "app-version": TRAE_V3_CLIENT_VERSION,
    "x-app-version": TRAE_V3_CLIENT_VERSION,
    "x-ide-version": TRAE_V3_CLIENT_VERSION,
    "x-ide-version-code": TRAE_V3_CLIENT_CODE,
    "x-app-version-code": TRAE_V3_CLIENT_CODE,
    "x-ide-version-type": "stable",
    "x-plugin-channel": V3_PLUGIN_CHANNEL,
    "package-type": "stable_cn",
    "x-device-id": input.deviceId,
    "x-machine-id": input.machineId,
    "x-device-type": "windows",
    "x-device-cpu": "Intel",
    "x-os-version": "Windows 11 Pro",
    "x-device-brand": "All%20Series",
    "request-traffic-type": "prod",
    "x-user-region": "CN",
    "x-harness": "1",
    "x-bridge-transport": "aha",
    "x-agent-host-type": "0",
    "x-lgw-req-sdk-type": "3",
    "x-custom-trace-id": trace,
    traceparent: `00-${trace}-${span}-01`,
    "x-flow-traceparent": `04-${trace}-${span}-01`,
    "x-request-id": `req_${requestUuid}`,
    "x-trae-request-id": requestUuid,
    "x-request-pin": input.sealed.pin,
    "x-requested-at": input.sealed.at,
    "x-requested-at-ms": String(input.nowMs),
  };
}

function textContent(content: any): string {
  if (content == null) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const chunks: string[] = [];
    for (const part of content) {
      if (typeof part === "string") {
        chunks.push(part);
        continue;
      }
      if (!part || typeof part !== "object") continue;
      if (
        ["image_url", "image", "input_image"].includes(part.type) ||
        part.image_url ||
        part.image
      )
        throw new Error("v3_unsupported_image");
      const text =
        typeof part.text === "string"
          ? part.text
          : typeof part.content === "string"
            ? part.content
            : undefined;
      if (text !== undefined) chunks.push(text);
    }
    return chunks.join("\n");
  }
  if (typeof content === "object") {
    if (content.image_url || content.image) throw new Error("v3_unsupported_image");
    if (typeof content.text === "string") return content.text;
    if (typeof content.content === "string") return content.content;
  }
  return "";
}

function toolCallNote(call: any): string {
  const fn = call?.function ?? call;
  const name = typeof fn?.name === "string" ? fn.name : "";
  const id = typeof call?.id === "string" ? call.id : "";
  const rawArgs = fn?.arguments;
  const args =
    typeof rawArgs === "string"
      ? rawArgs
      : rawArgs == null
        ? ""
        : JSON.stringify(rawArgs);
  return `\n[Assistant called tool ${name} (call_id=${id}) with arguments: ${args}]`;
}

/**
 * 消息拍平：system/developer 汇总成 system 指令；其余按
 * `User:` / `Assistant:` / `Tool result (call_id=…):` 拼成一段文本。
 */
export function flattenV3Messages(
  messages: any[],
): { prompt: string; system: string | null } | null {
  const systemParts: string[] = [];
  const blocks: string[] = [];
  const toolNames = new Map<string, string>();
  for (const message of messages) {
    if (!message || typeof message !== "object") continue;
    if (message.role === "assistant" || message.role === "model") {
      for (const call of Array.isArray(message.tool_calls)
        ? message.tool_calls
        : []) {
        const fn = call?.function ?? call;
        if (typeof call?.id === "string" && typeof fn?.name === "string")
          toolNames.set(call.id, fn.name);
      }
    }
  }
  for (const message of messages) {
    if (!message || typeof message !== "object") continue;
    const role = typeof message.role === "string" ? message.role : "";
    const text = textContent(message.content).trim();
    if (role === "system" || role === "developer") {
      if (text) systemParts.push(text);
      continue;
    }
    if (role === "user") {
      blocks.push(`User: ${text}`);
      continue;
    }
    if (role === "assistant" || role === "model") {
      let block = text ? `Assistant: ${text}` : "Assistant:";
      for (const call of Array.isArray(message.tool_calls)
        ? message.tool_calls
        : [])
        block += toolCallNote(call);
      blocks.push(block);
      continue;
    }
    if (role === "tool" || role === "function") {
      const id =
        typeof message.tool_call_id === "string" ? message.tool_call_id : "";
      const name =
        typeof message.name === "string" && message.name
          ? message.name
          : toolNames.get(id);
      const suffix = name ? `, name=${name}` : "";
      blocks.push(`Tool result (call_id=${id}${suffix}):\n${text}`);
      continue;
    }
    if (text) blocks.push(`${role}: ${text}`);
  }
  if (!blocks.length) return null;
  return {
    prompt: blocks.join("\n\n"),
    system: systemParts.length ? systemParts.join("\n\n") : null,
  };
}

const TOOL_RESULT_FOLLOWUP_NOTE =
  "[System] The tool result(s) above are the completed results of the tool calls made for this turn. Do NOT call the same tool with the same arguments again. If you now have enough information to answer the user, reply directly in plain text.";

function shanghaiDayOf(nowMs: number): { date: string; currentTime: string } {
  const local = new Date(nowMs + 8 * 3600_000);
  const pad = (n: number) => String(n).padStart(2, "0");
  const y = local.getUTCFullYear();
  const m = pad(local.getUTCMonth() + 1);
  const d = pad(local.getUTCDate());
  const weekday = [
    "Sunday",
    "Monday",
    "Tuesday",
    "Wednesday",
    "Thursday",
    "Friday",
    "Saturday",
  ][local.getUTCDay()];
  return {
    date: `${y}-${m}-${d}`,
    // 与客户端一致：只按天变化（00:00:00 + 星期），避免提示词时钟每秒抖动破坏缓存。
    currentTime: `${y}${m}${d} 00:00:00, ${weekday}`,
  };
}

export type TraeV3BodyInput = {
  messages: any[];
  model: string;
  functionName: string;
  conversationId: string;
  effort?: string;
  uid: string;
  deviceId: string;
  jwt: string;
  nowMs?: number;
};

/** 组装 v3 请求体；含图片 / 不适用通道时返回 null（调用方保留原错误）。 */
export function buildTraeDirectV3Body(
  input: TraeV3BodyInput,
): Record<string, any> | null {
  const functionName = input.functionName?.trim() || "solo_agent";
  if (functionName === "git_ai" || functionName === "multimodal") return null;
  let flat: { prompt: string; system: string | null } | null;
  try {
    flat = flattenV3Messages(input.messages);
  } catch {
    return null;
  }
  if (!flat) return null;
  const baseModel = input.model.trim();
  if (!baseModel) return null;
  // v3 任务固定是 SOLO agent（function 字段也固定 solo_agent，与模型分组无关）。
  const agentType = "solo_agent";
  const hasToolResult = input.messages.some(
    (m) => m?.role === "tool" || m?.role === "function",
  );
  const prompt = hasToolResult
    ? `${flat.prompt}\n\n${TOOL_RESULT_FOLLOWUP_NOTE}`
    : flat.prompt;
  const nowMs = input.nowMs ?? Date.now();
  const { date, currentTime } = shanghaiDayOf(nowMs);
  const sessionId = hex32().slice(0, 24);
  const userInputId = hex32().slice(0, 24);
  const variables: Record<string, any> = {
    agent_name: "Agent",
    agent_type: agentType,
    is_solo_mode: true,
    is_in_chat_mode: false,
    is_in_plan_v2: true,
    finish_tool_name: "finish",
    response_can_be_text: true,
    native_function_call: true,
    is_auto_mode: false,
    powered_by: baseModel,
    date,
    current_time: currentTime,
    user_timezone: "Asia/Shanghai",
    workspace_folder: "",
    workspace_folders: "",
    workspace_rule: "",
    global_rule: "",
    left_turns: null,
    enable_multi_agent_reader: false,
    sub_agents: null,
    parent_agent_instruction: null,
    user_auto_run_prompt: null,
    custom_agent_prompt: flat.system || null,
    system_type: "Windows",
    locale: "zh-cn",
    language_settings: "zh-cn",
    environment_context: "",
    os_version: "Windows 11 Pro",
    available_commands: null,
    actived_environments: "",
    supported_environments: "",
    init_env_enabled: "true",
    has_terminal_info: true,
    max_terminals_count: 5,
    available_terminals_count: 0,
    available_terminals:
      "<available_terminal>\nNo available terminals. Running command will automatically create a new terminal.\n</available_terminal>",
    terminal_shell_type: "powershell7+",
    memory_info: null,
    project_chat_memory_folder: "",
    chat_memory_folder: "",
    project_id_for_chat_memory: "",
    enable_chat_memory_with_history: false,
    enable_todo_list: true,
    empty_todo_list: true,
    current_filename: "",
    brand: "Trae",
    hash_workspace: false,
    hash_code: 0,
    hash_file: 0,
    hash_folder: 0,
    is_command: false,
    identifier: "",
    is_inline_chat: false,
    badge_clickable: true,
    workspace_path: "",
    file_path: null,
    is_workspace_folder_changed: false,
    is_worktree: false,
    home_dir: "",
    unique_user_id: input.deviceId.trim() ? input.deviceId : input.uid,
    workspace_id: "",
    user_data_dir: "",
    skills_dir: null,
    vm_session_base_dir: null,
    work_dir: null,
    upload_dir: null,
    design_libraries_dir: null,
    enable_terminal_tool: null,
    enable_plan_mode: null,
    language: "",
    raw_input: prompt,
    input: prompt,
    doc_type: "",
    sandbox_mode_enabled: "true",
    sandbox_filesystem_config: "",
    sandbox_network_config: null,
    ralph_loop_context: null,
    is_scheduled_task: null,
  };
  const query = JSON.stringify([
    { type: "text", data: { content: prompt } },
  ]);
  const body: Record<string, any> = {
    agent_id: null,
    tunnel_id: null,
    is_custom_model: false,
    provider: "",
    conversation_id: input.conversationId || randomUUID(),
    session_id: sessionId,
    user_id: input.uid,
    device_id: input.deviceId,
    ide_version: TRAE_V3_CLIENT_VERSION,
    plugin_channel: V3_PLUGIN_CHANNEL,
    agent_type: agentType,
    function: "solo_agent",
    config_name: baseModel,
    model_name: baseModel,
    config_source: 1,
    agent_version: "v3",
    mode_type: 2,
    is_solo_mode: true,
    session_type: "side_chat",
    permission_profile_id: "auto_approval",
    extra: { auth_token: input.jwt, user_scope: "marscode" },
    query,
    user_input: {
      id: userInputId,
      messages: [{ type: "text", text_content: prompt }],
      query,
    },
    history_id_list: [],
    missing_history: null,
    available_tool_list: [],
    mcp_tool_list: [],
    mcp_tool_name: {},
    render_context: {
      variables: JSON.stringify(variables),
      references: {},
    },
    request_seq: 1,
    queue_id: null,
    custom_agent_list: [],
    custom_subagent_info: {},
    extra_config: {
      disable_parallel_agent: true,
      enable_todo_list: true,
      enable_core_memory: false,
      enable_ask_user_question_tool_user_config: true,
      enable_init_command_user_config: false,
      enable_chat_memory_user_config: false,
      enable_cloud_memory_client_config: false,
      disable_exit_plan_mode_tool: true,
      visible_session_ids: null,
      hooks_configured: false,
    },
    skill_list: [],
    skill_list_changed: false,
    access_type: 0,
    is_remote_req: false,
    mcp_folder_base_path: "",
    enable_decouple_model_extra_config: true,
    history_message_limit: 600,
    raw_rules: flat.system
      ? [
          {
            file_path: "SYSTEM_INSTRUCTIONS.md",
            content: flat.system,
            rule_type: "always_apply",
          },
        ]
      : [],
  };
  const effort = input.effort?.trim();
  if (effort && !["off", "none"].includes(effort.toLowerCase()))
    body.reasoning_effort_level = effort;
  return body;
}

function normalizeV3Finish(raw: any): string {
  const value = String(raw ?? "stop").trim().toLowerCase();
  if (!value || ["stop", "end_turn", "stop_sequence"].includes(value))
    return "stop";
  if (["tool_use", "tool_calls", "function_call"].includes(value))
    return "tool_calls";
  if (["length", "max_tokens", "max_output_tokens"].includes(value))
    return "length";
  if (["content_filter", "refusal"].includes(value)) return "content_filter";
  return value;
}

function v3ErrorOf(d: any, raw: string): { code: number | null; message: string } {
  const err = d?.error;
  const message =
    (typeof d?.message === "string" && d.message) ||
    (typeof d?.msg === "string" && d.msg) ||
    (typeof err?.message === "string" && err.message) ||
    (typeof err === "string" && err) ||
    raw;
  const codeRaw = d?.code ?? err?.code;
  const code =
    typeof codeRaw === "number" && Number.isFinite(codeRaw)
      ? codeRaw
      : typeof codeRaw === "string" && /^\d+$/.test(codeRaw)
        ? Number(codeRaw)
        : null;
  return { code, message: String(message).slice(0, 300) };
}

function v3Usage(raw: any): SoloUsage | null {
  const src = raw?.usage && typeof raw.usage === "object" ? raw.usage : raw;
  if (!src || typeof src !== "object") return null;
  const usage = parseSoloUsage({
    prompt_tokens: src.prompt_tokens ?? src.input_tokens,
    completion_tokens: src.completion_tokens ?? src.output_tokens,
    total_tokens: src.total_tokens,
    cached_tokens:
      src.cache_read_input_tokens ??
      src.cached_tokens ??
      src.prompt_cache_hit_tokens ??
      src.prompt_tokens_details?.cached_tokens,
    cache_creation_input_tokens:
      src.cache_creation_input_tokens ?? src.cache_write_input_tokens,
    reasoning_tokens:
      src.reasoning_tokens ?? src.completion_tokens_details?.reasoning_tokens,
  });
  if (
    usage.prompt === 0 &&
    usage.completion === 0 &&
    usage.total === 0 &&
    usage.cached === null &&
    usage.cacheCreation === null
  )
    return null;
  return usage;
}

/**
 * v3 任务事件流 → `SoloEvent` 翻译器。
 * 与 `llm_utils_chat` 的 SOLO 事件同名同义，便于复用同一套流处理。
 */
export class V3ToSoloTranslator {
  private buffer = "";
  private eventName = "";
  private data = "";
  private done = false;

  feed(chunk: string): SoloEvent[] {
    if (this.done) return [];
    this.buffer += chunk;
    const events: SoloEvent[] = [];
    let index = this.buffer.indexOf("\n");
    while (index >= 0) {
      const line = this.buffer.slice(0, index).replace(/\r$/, "");
      this.buffer = this.buffer.slice(index + 1);
      this.line(line, events);
      if (this.done) return events;
      index = this.buffer.indexOf("\n");
    }
    return events;
  }

  finish(): SoloEvent[] {
    const events: SoloEvent[] = [];
    if (this.buffer) {
      const line = this.buffer.replace(/\r$/, "");
      this.buffer = "";
      this.line(line, events);
    }
    this.dispatch(events);
    if (!this.done) {
      this.done = true;
      events.push({
        event: "error",
        response: "",
        reasoning: "",
        error: {
          code: 502,
          message: "上游 agent 任务在 turn 完成前结束（未收到 turn_completion）",
        },
      });
    }
    return events;
  }

  private line(line: string, events: SoloEvent[]) {
    if (this.done) return;
    if (!line) {
      this.dispatch(events);
      return;
    }
    if (line.startsWith("event:")) this.eventName = line.slice(6).trim();
    else if (line.startsWith("data:")) this.data += line.slice(5);
  }

  private dispatch(events: SoloEvent[]) {
    const event = this.eventName.toLowerCase();
    const data = this.data.trim();
    this.eventName = "";
    this.data = "";
    if (!data || this.done) return;
    if (data === "[DONE]") {
      this.done = true;
      events.push({
        event: "done",
        response: "",
        reasoning: "",
        finishReason: "stop",
      });
      return;
    }
    let d: any;
    try {
      d = JSON.parse(data);
    } catch {
      return;
    }
    if (!d || typeof d !== "object" || Array.isArray(d)) return;
    switch (event) {
      case "error": {
        this.done = true;
        events.push({
          event: "error",
          response: "",
          reasoning: "",
          error: v3ErrorOf(d, data),
        });
        return;
      }
      case "token_usage":
      case "usage": {
        const usage = v3Usage(d);
        if (usage)
          events.push({
            event: "token_usage",
            response: "",
            reasoning: "",
            usage,
          });
        return;
      }
      case "turn_completion":
      case "done":
      case "chat_done": {
        this.done = true;
        events.push({
          event: "done",
          response: "",
          reasoning: "",
          finishReason: normalizeV3Finish(
            d.finish_reason ?? d.stop_reason ?? "stop",
          ),
        });
        return;
      }
      case "tool_call":
      case "tool_calls":
        // 一期走文本工具协议，不在 v3 请求里声明工具；忽略意外的原生调用。
        return;
      case "":
        if (
          d.thought === undefined &&
          d.response === undefined &&
          d.content === undefined &&
          (d.code !== undefined || d.error !== undefined)
        ) {
          this.done = true;
          events.push({
            event: "error",
            response: "",
            reasoning: "",
            error: v3ErrorOf(d, data),
          });
        }
        return;
      case "thought":
      case "output":
      case "message":
      case "content":
      case "delta": {
        const text =
          event === "thought"
            ? d.thought ?? d.response ?? d.content ?? ""
            : d.response ?? d.content ?? d.delta ?? "";
        const reasoning =
          typeof d.reasoning_content === "string" ? d.reasoning_content : "";
        if (typeof text === "string" && (text || reasoning))
          events.push({
            event: "output",
            response: typeof text === "string" ? text : "",
            reasoning,
          });
        return;
      }
      default:
        return;
    }
  }
}
