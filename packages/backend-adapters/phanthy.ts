import { PhanthyClient, phanthyClient } from "./phanthy-client.ts";
import { BackendError } from "./error.ts";
import { GenerationDeadline } from "./deadline.ts";
import { resourceLimits } from "../core/resource-limits.ts";
import { normalizeUsage } from "../core/usage.ts";

export function phanthyUsage(raw: any) {
  return normalizeUsage(
    {
      inputTokens: raw?.prompt_tokens,
      outputTokens: raw?.completion_tokens,
      totalTokens: raw?.total_tokens,
      cachedInputTokens: raw?.prompt_tokens_details?.cached_tokens,
      reasoningOutputTokens: raw?.completion_tokens_details?.reasoning_tokens,
    },
    "phanthy-client",
  );
}
export class PhanthyAdapter {
  readonly id = "phanthy-client";
  readonly supportsImages = true;
  readonly supportsReasoningSummary = true;
  readonly toolCallMode = "native";
  private client: Pick<PhanthyClient, "chat" | "modelLimits">;
  constructor(
    client: Pick<PhanthyClient, "chat" | "modelLimits"> = phanthyClient,
  ) {
    this.client = client;
  }
  modelLimits(model: string) {
    return this.client.modelLimits(model);
  }
  async complete(
    model: string,
    _messages: any[],
    signal?: AbortSignal,
    options: any = {},
  ) {
    const controller = new AbortController();
    const linked = signal
      ? AbortSignal.any([signal, controller.signal])
      : controller.signal;
    linked.throwIfAborted();
    const deadline = new GenerationDeadline();
    const watch = setInterval(() => {
      try {
        deadline.check("PhanthyWork");
      } catch (e) {
        controller.abort(e);
      }
    }, 500);
    watch.unref();
    const headTimer = setTimeout(
      () =>
        controller.abort(
          new BackendError(
            "upstream_timeout",
            "PhanthyWork 未在 90 秒内返回响应头。",
            "phanthy_header_timeout",
          ),
        ),
      90000,
    );
    headTimer.unref();
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      if (!options.nativeChat)
        throw new BackendError(
          "invalid_request",
          "Native chat input is required",
        );
      const body: any = {
        model,
        messages: options.nativeChat.messages,
        stream: true,
        stream_options: { include_usage: true },
      };
      for (const field of [
        "tools",
        "tool_choice",
        "parallel_tool_calls",
        "max_tokens",
        "max_completion_tokens",
        "temperature",
        "top_p",
        "top_k",
        "frequency_penalty",
        "presence_penalty",
        "seed",
        "stop",
        "n",
      ])
        if (
          options.nativeChat[field] !== undefined &&
          options.nativeChat[field] !== null
        )
          body[field] = options.nativeChat[field];
      if (options.effort !== undefined) body.reasoning_effort = options.effort;
      const response = await this.client.chat(body, linked, options);
      clearTimeout(headTimer);
      if (!response.ok) {
        await response.body?.cancel();
        throw new BackendError(
          "phanthy_rejected",
          `PhanthyWork 请求失败（HTTP ${response.status}），未自动重发。`,
          `phanthy_http_${response.status}`,
          { diagnostics: { upstream_status: response.status } },
        );
      }
      options.onStage?.("turn_ack_ms");
      let content = "",
        reasoning = "",
        usage = null as ReturnType<typeof phanthyUsage>;
      let contentBytes = 0,
        reasoningBytes = 0;
      let finish: string | null = null,
        done = false,
        bytes = 0;
      const calls = new Map<number, any>();
      const piece = (chunk: any) => {
        if (chunk?.error)
          throw new BackendError(
            "phanthy_stream_error",
            "PhanthyWork 返回流式错误，未自动重发。",
            "phanthy_upstream_error",
          );
        if (chunk.usage !== undefined) {
          const u = phanthyUsage(chunk.usage);
          if (u) {
            usage = u;
            options.onUsage?.(u);
          }
        }
        if (!Array.isArray(chunk.choices))
          throw new BackendError(
            "invalid_upstream_response",
            "Invalid PhanthyWork choices",
            "phanthy_invalid_stream",
          );
        if (chunk.choices.length > 1)
          throw new BackendError(
            "invalid_upstream_response",
            "Expected one choice",
            "phanthy_multiple_choices",
          );
        for (const choice of chunk.choices) {
          if (choice.index !== undefined && choice.index !== 0)
            throw new BackendError(
              "invalid_upstream_response",
              "Unexpected choice index",
              "phanthy_invalid_stream",
            );
          const delta = choice.delta ?? choice.message ?? {};
          if (typeof delta.content === "string" && delta.content) {
            content += delta.content;
            contentBytes += Buffer.byteLength(delta.content);
            if (contentBytes > resourceLimits.outputBytes)
              throw new BackendError(
                "upstream_too_large",
                "PhanthyWork output exceeds local memory protection",
              );
            deadline.progress("body", delta.content.length);
            options.onStage?.("first_body_ms");
            options.onDelta?.(delta.content);
          }
          const thought = delta.reasoning_content ?? delta.reasoning;
          if (typeof thought === "string" && thought) {
            reasoning += thought;
            reasoningBytes += Buffer.byteLength(thought);
            if (reasoningBytes > resourceLimits.summaryBytes)
              throw new BackendError(
                "upstream_too_large",
                "PhanthyWork reasoning exceeds local memory protection",
              );
            deadline.progress("summary", thought.length);
            if (options.reasoningSummary !== "none") {
              options.onStage?.("first_summary_ms");
              options.onReasoning?.(thought);
            }
          }
          if (Array.isArray(delta.tool_calls))
            for (const c of delta.tool_calls) {
              const index =
                c.index ?? (choice.message ? calls.size : undefined);
              if (!Number.isSafeInteger(index) || index < 0)
                throw new BackendError(
                  "invalid_upstream_response",
                  "Invalid tool index",
                  "phanthy_invalid_tool",
                );
              const item = calls.get(index) ?? {
                id: "",
                type: "function",
                function: { name: "", arguments: "" },
              };
              if (c.id !== undefined) {
                if (item.id && item.id !== c.id)
                  throw new BackendError(
                    "invalid_upstream_response",
                    "Changed tool ID",
                    "phanthy_invalid_tool",
                  );
                item.id = c.id;
              }
              if (c.type !== undefined && c.type !== "function")
                throw new BackendError(
                  "invalid_upstream_response",
                  "Unsupported tool type",
                  "phanthy_invalid_tool",
                );
              for (const key of ["name", "arguments"])
                if (c.function?.[key] !== undefined) {
                  if (typeof c.function[key] !== "string")
                    throw new BackendError(
                      "invalid_upstream_response",
                      "Invalid tool field",
                      "phanthy_invalid_tool",
                    );
                  item.function[key] += c.function[key];
                  deadline.progress("body", c.function[key].length);
                }
              calls.set(index, item);
            }
          if (
            choice.finish_reason !== undefined &&
            choice.finish_reason !== null
          ) {
            if (finish !== null && finish !== choice.finish_reason)
              throw new BackendError(
                "invalid_upstream_response",
                "Conflicting finish reason",
                "phanthy_invalid_stream",
              );
            finish = choice.finish_reason;
          }
        }
      };
      const isSse = response.headers
        .get("content-type")
        ?.includes("text/event-stream");
      reader = response.body?.getReader();
      if (!reader)
        throw new BackendError(
          "invalid_upstream_response",
          "Empty PhanthyWork response",
          "phanthy_empty_response",
        );
      const decoder = new TextDecoder("utf-8", { fatal: true });
      let buffer = "";
      const frame = (value: string) => {
        const data = value
          .split(/\r?\n/)
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5).trimStart())
          .join("\n");
        if (!data) return;
        if (done)
          throw new BackendError(
            "invalid_upstream_response",
            "Data after stream end",
            "phanthy_invalid_stream",
          );
        if (data.trim() === "[DONE]") {
          done = true;
          return;
        }
        try {
          piece(JSON.parse(data));
        } catch (e) {
          if (e instanceof BackendError) throw e;
          throw new BackendError(
            "invalid_upstream_response",
            "Malformed PhanthyWork stream",
            "phanthy_invalid_stream",
          );
        }
      };
      while (true) {
        linked.throwIfAborted();
        const next = await reader.read();
        if (next.done) break;
        bytes += next.value.byteLength;
        if (bytes > resourceLimits.upstreamBytes)
          throw new BackendError(
            "upstream_too_large",
            "PhanthyWork response exceeds local memory protection",
          );
        buffer += decoder.decode(next.value, { stream: true });
        if (isSse) {
          let m: RegExpExecArray | null;
          while ((m = /\r?\n\r?\n/.exec(buffer))) {
            const raw = buffer.slice(0, m.index);
            buffer = buffer.slice(m.index + m[0].length);
            frame(raw);
          }
          if (done) break;
        }
      }
      buffer += decoder.decode();
      if (isSse) {
        if (buffer.trim()) frame(buffer);
      } else {
        try {
          piece(JSON.parse(buffer));
          done = true;
        } catch (e) {
          if (e instanceof BackendError) throw e;
          throw new BackendError(
            "invalid_upstream_response",
            "Malformed PhanthyWork JSON",
            "phanthy_invalid_response",
          );
        }
      }
      if (!done || finish === null)
        throw new BackendError(
          "phanthy_stream_incomplete",
          "PhanthyWork 响应中断或缺少结束标记，未自动重发。",
          "phanthy_missing_finish",
        );
      if (!["stop", "tool_calls"].includes(finish))
        throw new BackendError(
          "phanthy_incomplete",
          `PhanthyWork 未完整回答（${["length", "content_filter"].includes(finish) ? finish : "unknown"}），未派发工具。`,
          "phanthy_incomplete_response",
        );
      if (
        (calls.size && finish !== "tool_calls") ||
        (!calls.size && finish === "tool_calls")
      )
        throw new BackendError(
          "invalid_upstream_response",
          "Tool calls do not match finish reason",
          "phanthy_invalid_tool",
        );
      if (!content.trim() && !calls.size)
        throw new BackendError(
          "phanthy_empty_response",
          "PhanthyWork 没有返回正文或工具调用。",
          "phanthy_empty_response",
        );
      options.onInputStats?.({
        ...deadline.diagnostics(),
        upstream_response_bytes: bytes,
      });
      return {
        content,
        usage,
        reasoning: options.reasoningSummary === "none" ? "" : reasoning,
        nativeToolCalls: [...calls.entries()]
          .sort(([a], [b]) => a - b)
          .map(([, c]) => c),
      };
    } catch (e) {
      if (linked.aborted) throw linked.reason;
      if (e instanceof BackendError) throw e;
      throw new BackendError(
        "phanthy_unavailable",
        "PhanthyWork 连接失败，请检查已登录的官方客户端；未自动重发。",
        "phanthy_connection_failed",
      );
    } finally {
      clearInterval(watch);
      clearTimeout(headTimer);
      await reader?.cancel().catch(() => {});
    }
  }
}
