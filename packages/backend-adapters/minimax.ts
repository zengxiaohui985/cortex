import { createHash } from "node:crypto";
import { BackendError } from "./error.ts";
import { formatModelPrompt } from "./antigravity.ts";
import { GenerationDeadline } from "./deadline.ts";
import { resourceLimits } from "../core/resource-limits.ts";
import { normalizeUsage, type TokenUsage } from "../core/usage.ts";
import { miniMaxClient } from "./minimax-client.ts";
/** CLI 0.8.2: input excludes cache reads; total includes them. Do not count cached input twice. */
export function miniMaxUsage(result: any): TokenUsage | null {
  if (
    result?.usageIncomplete === true ||
    result?.usageSource !== "completed_responses"
  )
    return null;
  const raw = result?.usage;
  if (
    !raw ||
    !Number.isSafeInteger(raw.inputTokens) ||
    raw.inputTokens < 0 ||
    !Number.isSafeInteger(raw.outputTokens) ||
    raw.outputTokens < 0
  )
    return null;
  const read = raw.cacheReadTokens;
  if (read !== undefined && (!Number.isSafeInteger(read) || read < 0))
    return null;
  return normalizeUsage(
    {
      inputTokens: raw.inputTokens + (read ?? 0),
      outputTokens: raw.outputTokens,
      totalTokens: raw.totalTokens,
      ...(read !== undefined ? { cachedInputTokens: read } : {}),
    },
    "minimax-client",
  );
}
const hash = (v: unknown) =>
  createHash("sha256").update(JSON.stringify(v)).digest("hex");
const messageHash = (m: any) => {
  const { reasoning_content: _display, ...core } = m ?? {};
  return hash(core);
};
type Client = Pick<typeof miniMaxClient, "models" | "modelLimits" | "run">;
type Entry = {
  sessionId: string;
  model: string;
  prefix: string;
  hashes: string[];
  timer?: NodeJS.Timeout;
};
export class MiniMaxAdapter {
  readonly id = "minimax-client";
  readonly supportsImages = false;
  readonly supportsReasoningSummary = true;
  private client: Client;
  private idle = new Map<string, Entry>();
  constructor(client: Client = miniMaxClient) {
    this.client = client;
  }
  modelLimits(model: string) {
    return this.client.modelLimits(model);
  }
  dispose() {
    for (const e of this.idle.values()) clearTimeout(e.timer);
    this.idle.clear();
  }
  async complete(
    model: string,
    messages: any[],
    signal?: AbortSignal,
    options: any = {},
  ): Promise<{ content: string; reasoning: string; usage: TokenUsage | null }> {
    signal?.throwIfAborted();
    if (options.images?.length)
      throw new BackendError(
        "unsupported_image",
        "MiniMax CLI 图片输入尚未完成验证，请使用文本模型映射。",
      );
    if (options.media?.length)
      throw new BackendError(
        "unsupported_media",
        "MiniMax CLI 暂未开放二进制附件输入。",
      );
    if (options.effort !== undefined)
      throw new BackendError(
        "unsupported_parameter",
        "MiniMax 使用官方模型默认思考设置，不支持覆盖思考强度。",
      );
    const models = await this.client.models();
    if (!models.some((m) => m.id === model))
      throw new BackendError(
        "model_unavailable",
        "所选模型不在 MiniMax 当前官方目录中。",
      );
    const core =
      options.responseProtocol && messages.length >= 2
        ? messages.slice(1, -1)
        : messages;
    const hashes = core.map(messageHash),
      prefix = hash(options.responseProtocol?.prefixInstruction ?? "");
    const key =
      typeof options.execution?.sessionId === "string" &&
      options.execution.sessionId
        ? options.execution.sessionId +
          ":" +
          (options.execution.kind ?? "normal")
        : undefined;
    let entry = key ? this.idle.get(key) : undefined;
    if (key) this.idle.delete(key);
    clearTimeout(entry?.timer);
    if (
      entry &&
      (entry.model !== model ||
        entry.prefix !== prefix ||
        options.responseProtocol?.repair ||
        entry.hashes.length >= hashes.length ||
        !entry.hashes.every((h, i) => hashes[i] === h))
    )
      entry = undefined;
    const prompt = formatModelPrompt(
      entry ? core.slice(entry.hashes.length) : messages,
      "",
      options.responseProtocol,
    );
    options.onInputStats?.({
      serialized_prompt_bytes: Buffer.byteLength(prompt),
      images_received: 0,
      images_forwarded: 0,
    });
    options.onStage?.("client_ready_ms");
    options.onStage?.("model_ready_ms");
    const controller = new AbortController();
    const linked = signal
      ? AbortSignal.any([signal, controller.signal])
      : controller.signal;
    const deadline = new GenerationDeadline();
    const watch = setInterval(() => {
      try {
        deadline.check("MiniMax");
      } catch (e) {
        controller.abort(e);
      }
    }, 500);
    watch.unref();
    let content = "",
      reasoning = "",
      bodyBytes = 0,
      reasoningBytes = 0;
    const seen = new Map<string, { type: string; content: string }>();
    const append = (value: string, thinking: boolean) => {
      if (!value) return;
      deadline.progress(thinking ? "summary" : "body", value.length);
      if (thinking) {
        reasoningBytes += Buffer.byteLength(value);
        if (reasoningBytes > resourceLimits.summaryBytes)
          throw new BackendError(
            "upstream_too_large",
            "MiniMax 思考输出超过本机内存保护上限。",
          );
        if (options.reasoningSummary !== "none") {
          reasoning += value;
          options.onStage?.("first_summary_ms");
          options.onReasoning?.(value);
        }
      } else {
        bodyBytes += Buffer.byteLength(value);
        if (bodyBytes > resourceLimits.outputBytes)
          throw new BackendError(
            "upstream_too_large",
            "MiniMax 正文超过本机内存保护上限。",
          );
        content += value;
        options.onStage?.("first_body_ms");
        options.onDelta?.(value);
      }
    };
    try {
      const result = await this.client.run(
        model,
        prompt,
        entry?.sessionId,
        (event) => {
          if (event.type === "turn.started") options.onStage?.("turn_ack_ms");
          if (
            event.type === "session.started" ||
            event.type === "session.resumed"
          )
            options.onStage?.("session_ready_ms");
          const item = event.item;
          if (!item) return;
          if (item.type === "tool_call" || item.type === "tool_result")
            throw new BackendError(
              "unsupported_tools",
              "MiniMax 尝试执行本地工具，已中止；工具应由 OpenCode 执行。",
              "minimax_native_tool_blocked",
            );
          if (!["reasoning", "agent_message"].includes(item.type))
            throw new BackendError(
              "invalid_upstream_response",
              "MiniMax 返回了未适配的输出类型。",
            );
          if (typeof item.id !== "string")
            throw new BackendError(
              "invalid_upstream_response",
              "MiniMax 输出缺少标识。",
            );
          const previous = seen.get(item.id) ?? {
            type: item.type,
            content: "",
          };
          if (previous.type !== item.type)
            throw new BackendError(
              "invalid_upstream_response",
              "MiniMax 输出类型发生变化。",
            );
          if (event.type === "item.started" || event.type === "item.updated") {
            if (
              item.contentDelta !== undefined &&
              typeof item.contentDelta !== "string"
            )
              throw new BackendError(
                "invalid_upstream_response",
                "MiniMax 输出格式不兼容。",
              );
            const delta = item.contentDelta ?? "";
            append(delta, item.type === "reasoning");
            previous.content += delta;
          } else if (event.type === "item.completed") {
            if (
              typeof item.content !== "string" ||
              !item.content.startsWith(previous.content)
            )
              throw new BackendError(
                "invalid_upstream_response",
                "MiniMax 完成内容与已输出片段不一致。",
              );
            append(
              item.content.slice(previous.content.length),
              item.type === "reasoning",
            );
            previous.content = item.content;
          }
          seen.set(item.id, previous);
        },
        linked,
      );
      linked.throwIfAborted();
      if (!content && typeof result.output === "string")
        append(result.output, false);
      if (!content.trim())
        throw new BackendError(
          "minimax_turn_failed",
          "MiniMax 未返回完整正文。",
        );
      const usage = miniMaxUsage(result);
      if (usage) options.onUsage?.(usage);
      options.onInputStats?.(deadline.diagnostics());
      if (key) {
        const parked: Entry = {
          sessionId: result.sessionId,
          model,
          prefix,
          hashes,
        };
        clearTimeout(this.idle.get(key)?.timer);
        parked.timer = setTimeout(() => {
          if (this.idle.get(key) === parked) this.idle.delete(key);
        }, 15 * 60000);
        parked.timer.unref();
        this.idle.set(key, parked);
      }
      return { content, reasoning, usage };
    } finally {
      clearInterval(watch);
    }
  }
}
