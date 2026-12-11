import { BackendError } from "./error.ts";
import { resolveEffortForModel } from "../core/routing-pool.ts";
import { formatModelPrompt } from "./antigravity.ts";
import { GenerationDeadline } from "./deadline.ts";
import { resourceLimits } from "../core/resource-limits.ts";
import { normalizeUsage, type TokenUsage } from "../core/usage.ts";
import { miniMaxClient } from "./minimax-client.ts";
import {
  SessionCache,
  hashValue,
  messageHash,
  isStrictPrefix,
  sessionKeyFromExecution,
} from "../core/session-cache.ts";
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
type Client = Pick<typeof miniMaxClient, "models" | "modelLimits" | "run">;
type Entry = {
  sessionId: string;
  model: string;
  prefix: string;
  hashes: string[];
};
export class MiniMaxAdapter {
  readonly id = "minimax-client";
  readonly supportsImages = false;
  readonly supportsReasoningSummary = true;
  private client: Client;
  private idle = new SessionCache<Entry>({ maxEntries: 64, idleMs: 15 * 60_000 });
  constructor(client: Client = miniMaxClient) {
    this.client = client;
  }
  modelLimits(model: string) {
    return this.client.modelLimits(model);
  }
  dispose() {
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
    const models = await this.client.models();
    const selected = models.find((m) => m.id === model);
    if (!selected)
      throw new BackendError(
        "model_unavailable",
        "所选模型不在 MiniMax 当前官方目录中。",
      );
    let effectiveEffort = options.effort;
    if (effectiveEffort !== undefined) {
      const supported = (selected.reasoningEfforts ?? []).map(
        (e: any) => e?.reasoningEffort ?? e,
      );
      if (options.adaptEffort) {
        effectiveEffort = resolveEffortForModel(effectiveEffort, supported);
      } else if (!supported.length || !supported.includes(effectiveEffort)) {
        throw new BackendError(
          "unsupported_parameter",
          "当前 MiniMax 模型不支持所选思考强度。",
        );
      }
    }
    const core =
      options.responseProtocol && messages.length >= 2
        ? messages.slice(1, -1)
        : messages;
    const hashes = core.map(messageHash),
      prefix = hashValue(options.responseProtocol?.prefixInstruction ?? "");
    const key = sessionKeyFromExecution(options.execution);
    let entry = this.idle.take(key);
    if (
      entry &&
      (entry.model !== model ||
        entry.prefix !== prefix ||
        options.responseProtocol?.repair ||
        !isStrictPrefix(entry.hashes, hashes))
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
              "MiniMax 尝试执行本地工具，已中止；工具应由调用方客户端执行。",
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
        options.effort,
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
        this.idle.park(key, {
          sessionId: result.sessionId,
          model,
          prefix,
          hashes,
        });
      }
      return { content, reasoning, usage };
    } finally {
      clearInterval(watch);
    }
  }
}
