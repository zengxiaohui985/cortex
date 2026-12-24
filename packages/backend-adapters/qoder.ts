import { BackendError } from "./error.ts";
import { formatModelPrompt } from "./antigravity.ts";
import { GenerationDeadline } from "./deadline.ts";
import { resourceLimits } from "../core/resource-limits.ts";
import { normalizeUsage, type TokenUsage } from "../core/usage.ts";
import {
  SessionCache,
  hashValue,
  messageHash,
  isStrictPrefix,
  isPrefix,
  sessionKeyFromExecution,
} from "../core/session-cache.ts";
import {
  qoderClient,
  qoderError,
  type QoderSessionLike,
} from "./qoder-client.ts";

/** Read final runtime counters only; assistant placeholders must never overwrite them. */
export function qoderUsage(raw: any): TokenUsage | null {
  if (!raw || !(raw.input_tokens > 0 || raw.output_tokens > 0)) return null;
  return normalizeUsage(
    {
      inputTokens: raw.input_tokens,
      outputTokens: raw.output_tokens,
      cachedInputTokens: raw.cache_read_input_tokens,
      // Zero cache-write fields are emitted even when upstream coverage is unknown.
      ...(raw.cache_creation_input_tokens > 0
        ? { cacheWriteInputTokens: raw.cache_creation_input_tokens }
        : {}),
    },
    "qoder-client",
  );
}
type Entry = {
  session: QoderSessionLike;
  model: string;
  prefix: string;
  hashes: string[];
  images: string[];
};
type Client = Pick<
  typeof qoderClient,
  "models" | "modelLimits" | "openSession"
>;
export class QoderAdapter {
  readonly id = "qoder-client";
  readonly supportsImages = true;
  readonly supportsReasoningSummary = true;
  private client: Client;
  private idle: SessionCache<Entry>;
  private active = new Set<QoderSessionLike>();
  constructor(client: Client = qoderClient, options: { idleMs?: number } = {}) {
    this.client = client;
    this.idle = new SessionCache<Entry>({
      maxEntries: 64,
      idleMs: options.idleMs ?? 15 * 60000,
      onEvict: (entry) => void entry.session.close().catch(() => {}),
    });
  }
  get sessionCount() {
    return this.idle.size + this.active.size;
  }
  modelLimits(model: string) {
    return this.client.modelLimits(model);
  }
  async dispose() {
    const all = [
      ...this.active,
      ...this.idle.clear().map((entry) => entry.session),
    ];
    this.active.clear();
    await Promise.allSettled(all.map((session) => session.close()));
  }
  async complete(
    model: string,
    messages: any[],
    signal?: AbortSignal,
    options: any = {},
  ): Promise<{ content: string; reasoning: string; usage: TokenUsage | null }> {
    signal?.throwIfAborted();
    if (options.media?.length)
      throw new BackendError(
        "unsupported_media",
        "Qoder 暂不支持音频、视频或 PDF 二进制附件。",
      );
    if (options.effort !== undefined)
      throw new BackendError(
        "unsupported_parameter",
        "Qoder 当前使用官方模型默认思考设置，暂不支持覆盖强度。",
      );
    if (
      options.images?.some(
        (image: any) => image.detail && image.detail !== "auto",
      )
    )
      throw new BackendError(
        "unsupported_parameter",
        "Qoder 暂不支持图片 detail 控制，请省略或使用 auto。",
      );
    const controller = new AbortController();
    const linked = signal
      ? AbortSignal.any([signal, controller.signal])
      : controller.signal;
    const deadline = new GenerationDeadline();
    const watch = setInterval(() => {
      try {
        deadline.check("Qoder");
      } catch (error) {
        controller.abort(error);
      }
    }, 500);
    watch.unref();
    const core =
      options.responseProtocol && messages.length >= 2
        ? messages.slice(1, -1)
        : messages;
    const hashes = core.map(messageHash);
    const images = (options.images ?? []).map((image: any) =>
      hashValue([image.mimeType, image.base64]),
    );
    const prefix = hashValue(options.responseProtocol?.prefixInstruction ?? "");
    // Only explicit, owner-scoped conversation identities can reuse history.
    const key = sessionKeyFromExecution(options.execution);
    let entry: Entry | undefined;
    let session: QoderSessionLike | undefined;
    let clean = false;
    try {
      const selected = (await this.client.models()).find(
        (candidate: any) => candidate.id === model,
      );
      if (!selected)
        throw new BackendError(
          "model_unavailable",
          "所选模型不在 Qoder 当前官方账号目录中。",
        );
      if (images.length && !selected.inputModalities.includes("image"))
        throw new BackendError(
          "unsupported_image",
          "当前 Qoder 模型未声明图片输入。",
        );
      linked.throwIfAborted();
      if (key) {
        entry = this.idle.take(key);
        if (
          entry &&
          (entry.session.closed ||
            entry.model !== model ||
            entry.prefix !== prefix ||
            options.responseProtocol?.repair ||
            !isStrictPrefix(entry.hashes, hashes) ||
            !isPrefix(entry.images, images))
        ) {
          await entry.session.close();
          entry = undefined;
        }
      }
      session = entry?.session ?? (await this.client.openSession(model));
      this.active.add(session);
      linked.throwIfAborted();
      options.onStage?.("client_ready_ms");
      options.onStage?.("model_ready_ms");
      const turnMessages = entry ? core.slice(entry.hashes.length) : messages;
      const turnImages = entry
        ? (options.images ?? []).slice(entry.images.length)
        : (options.images ?? []);
      const content = [
        {
          type: "text",
          text: formatModelPrompt(
            turnMessages,
            "",
            options.responseProtocol,
            Boolean(entry),
          ),
        },
        ...turnImages.map((image: any) => ({
          type: "image",
          source: {
            type: "base64",
            media_type: image.mimeType,
            data: image.base64,
          },
        })),
      ];
      options.onInputStats?.({
        images_received: images.length,
        images_forwarded: turnImages.length,
        serialized_prompt_bytes: Buffer.byteLength(JSON.stringify(content)),
      });
      let body = "",
        reasoning = "",
        fallbackBody = "",
        fallbackReasoning = "";
      let bodyBytes = 0,
        reasoningBytes = 0;
      let usage: TokenUsage | null = null;
      const append = (text: string, thinking = false) => {
        if (!text) return;
        deadline.progress(thinking ? "summary" : "body", text.length);
        if (thinking) {
          reasoningBytes += Buffer.byteLength(text);
          if (reasoningBytes > resourceLimits.summaryBytes)
            throw new BackendError(
              "upstream_too_large",
              "Qoder 思考内容超过本机内存保护上限。",
            );
          if (options.reasoningSummary !== "none") {
            reasoning += text;
            options.onStage?.("first_summary_ms");
            options.onReasoning?.(text);
          }
        } else {
          bodyBytes += Buffer.byteLength(text);
          if (bodyBytes > resourceLimits.outputBytes)
            throw new BackendError(
              "upstream_too_large",
              "Qoder 正文超过本机内存保护上限。",
            );
          body += text;
          options.onStage?.("first_body_ms");
          options.onDelta?.(text);
        }
      };
      const meter = (raw: any) => {
        const measured = qoderUsage(raw);
        if (measured) {
          usage = measured;
          options.onUsage?.(measured);
        }
      };
      const result = await session.run(
        content,
        (message) => {
          if (message.type === "stream_event") {
            const event = message.event;
            if (event?.delta?.type === "text_delta")
              append(event.delta.text ?? "");
            if (event?.delta?.type === "thinking_delta")
              append(event.delta.thinking ?? "", true);
            if (
              event?.type === "content_block_start" &&
              event.content_block?.type === "tool_use"
            )
              throw new BackendError(
                "unsupported_tools",
                "Qoder 尝试调用本地工具，已中止；工具应由调用方客户端执行。",
                "qoder_native_tool_blocked",
              );
            if (event?.type === "message_delta") meter(event.usage);
          }
          if (message.type === "assistant") {
            for (const part of message.message?.content ?? []) {
              if (part.type === "tool_use")
                throw new BackendError(
                  "unsupported_tools",
                  "Qoder 返回了本地工具调用，已中止。",
                  "qoder_native_tool_blocked",
                );
              if (part.type === "text" && !body) {
                fallbackBody += part.text ?? "";
                if (
                  Buffer.byteLength(fallbackBody) > resourceLimits.outputBytes
                )
                  throw new BackendError(
                    "upstream_too_large",
                    "Qoder 正文超过本机内存保护上限。",
                  );
              }
              if (
                part.type === "thinking" &&
                !reasoning &&
                options.reasoningSummary !== "none"
              ) {
                fallbackReasoning += part.thinking ?? "";
                if (
                  Buffer.byteLength(fallbackReasoning) >
                  resourceLimits.summaryBytes
                )
                  throw new BackendError(
                    "upstream_too_large",
                    "Qoder 思考内容超过本机内存保护上限。",
                  );
              }
            }
            // Deliberately ignore assistant.message.usage: it stays zero even with the flag.
          }
          if (message.type === "result") meter(message.usage);
        },
        linked,
      );
      if (result?.subtype !== "success") {
        const quota = /quota|usage.limit|rate.limit/i.test(
          String(result?.error_code ?? ""),
        );
        throw new BackendError(
          quota ? "quota_exceeded" : "qoder_turn_failed",
          quota
            ? "Qoder 官方额度不足或请求过于频繁。"
            : "Qoder 未完整结束回答，本轮未自动重发。",
          "qoder_incomplete_response",
        );
      }
      if (!body && fallbackBody) append(fallbackBody);
      if (
        !reasoning &&
        fallbackReasoning &&
        options.reasoningSummary !== "none"
      )
        append(fallbackReasoning, true);
      if (!body.trim())
        throw new BackendError("qoder_empty_response", "Qoder 未返回正文。");
      options.onInputStats?.(deadline.diagnostics());
      clean = true;
      return { content: body, reasoning, usage };
    } catch (error) {
      if (linked.aborted) throw linked.reason;
      throw qoderError(error);
    } finally {
      clearInterval(watch);
      if (session) this.active.delete(session);
      if (session && clean && key && !linked.aborted && !session.closed) {
        this.idle.park(key, { session, model, prefix, hashes, images });
      } else {
        await session?.close();
      }
    }
  }
}
