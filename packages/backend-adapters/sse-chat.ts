import { BackendError } from "./error.ts";
import { GenerationDeadline } from "./deadline.ts";
import { resourceLimits } from "../core/resource-limits.ts";
import { normalizeUsage } from "../core/usage.ts";

export type SseChatParams = {
  displayName: string;
  usageSource: "phanthy-client" | "upstream";
  errorPrefix: string;
  strict?: boolean;
  extraFields?: readonly string[];
  send: (body: Record<string, any>, signal: AbortSignal) => Promise<Response>;
  onHttpError: (response: Response) => Promise<BackendError>;
  onConnectionError: () => BackendError;
};

const BASE_FIELDS = [
  "tools",
  "tool_choice",
  "parallel_tool_calls",
  "max_tokens",
  "max_completion_tokens",
  "temperature",
  "top_p",
  "frequency_penalty",
  "presence_penalty",
  "seed",
  "stop",
  "n",
] as const;

export function normalizeChatUsage(
  raw: any,
  source: "phanthy-client" | "upstream",
) {
  return normalizeUsage(
    {
      inputTokens: raw?.prompt_tokens,
      outputTokens: raw?.completion_tokens,
      totalTokens: raw?.total_tokens,
      cachedInputTokens: raw?.prompt_tokens_details?.cached_tokens,
      reasoningOutputTokens: raw?.completion_tokens_details?.reasoning_tokens,
    },
    source,
  );
}

export async function runOpenAISseChat(
  model: string,
  signal: AbortSignal | undefined,
  options: any,
  params: SseChatParams,
) {
  const { displayName, usageSource, errorPrefix, strict = false } = params;
  const controller = new AbortController();
  const linked = signal
    ? AbortSignal.any([signal, controller.signal])
    : controller.signal;
  linked.throwIfAborted();

  const deadline = new GenerationDeadline();
  const watch = setInterval(() => {
    try {
      deadline.check(displayName);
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
          `${displayName} 未在 90 秒内返回响应头。`,
          `${errorPrefix}_header_timeout`,
        ),
      ),
    90000,
  );
  headTimer.unref();

  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    if (!options.nativeChat) {
      throw new BackendError("invalid_request", "Native chat input is required");
    }
    const body: Record<string, any> = {
      model,
      messages: options.nativeChat.messages,
      stream: true,
      stream_options: { include_usage: true },
    };
    const fields = params.extraFields
      ? [...BASE_FIELDS, ...params.extraFields]
      : BASE_FIELDS;
    for (const field of fields) {
      if (
        options.nativeChat[field] !== undefined &&
        options.nativeChat[field] !== null
      ) {
        body[field] = options.nativeChat[field];
      }
    }
    if (options.effort !== undefined) body.reasoning_effort = options.effort;

    const response = await params.send(body, linked);
    clearTimeout(headTimer);
    if (!response.ok) throw await params.onHttpError(response);

    options.onStage?.("turn_ack_ms");
    let content = "",
      reasoning = "",
      usage = null as ReturnType<typeof normalizeChatUsage>;
    let contentBytes = 0,
      reasoningBytes = 0,
      bytes = 0;
    let finish: string | null = null,
      done = false;
    const calls = new Map<number, any>();

    const piece = (chunk: any) => {
      if (chunk?.error) {
        if (strict) {
          throw new BackendError(
            `${errorPrefix}_stream_error`,
            `${displayName} 返回流式错误，未自动重发。`,
            `${errorPrefix}_upstream_error`,
          );
        }
        const msg =
          typeof chunk.error === "string"
            ? chunk.error
            : String(chunk.error?.message || "Upstream stream error");
        throw new BackendError(
          "upstream_unavailable",
          `${displayName} 返回流式错误：${msg.slice(0, 180)}`,
          `${errorPrefix}_stream_error`,
        );
      }
      if (chunk.usage !== undefined && chunk.usage !== null) {
        const u = normalizeChatUsage(chunk.usage, usageSource);
        if (u) {
          usage = u;
          options.onUsage?.(u);
        }
      }
      if (!Array.isArray(chunk.choices)) {
        if (!strict) return;
        throw new BackendError(
          "invalid_upstream_response",
          `Invalid ${displayName} choices`,
          `${errorPrefix}_invalid_stream`,
        );
      }
      if (strict && chunk.choices.length > 1) {
        throw new BackendError(
          "invalid_upstream_response",
          "Expected one choice",
          `${errorPrefix}_multiple_choices`,
        );
      }
      for (const choice of chunk.choices) {
        if (strict && choice.index !== undefined && choice.index !== 0) {
          throw new BackendError(
            "invalid_upstream_response",
            "Unexpected choice index",
            `${errorPrefix}_invalid_stream`,
          );
        }
        const delta = choice.delta ?? choice.message ?? {};
        if (typeof delta.content === "string" && delta.content) {
          content += delta.content;
          contentBytes += Buffer.byteLength(delta.content);
          if (contentBytes > resourceLimits.outputBytes) {
            throw new BackendError(
              "upstream_too_large",
              `${displayName} output exceeds local memory protection`,
            );
          }
          deadline.progress("body", delta.content.length);
          options.onStage?.("first_body_ms");
          options.onDelta?.(delta.content);
        }
        const thought = delta.reasoning_content ?? delta.reasoning;
        if (typeof thought === "string" && thought) {
          reasoning += thought;
          reasoningBytes += Buffer.byteLength(thought);
          if (reasoningBytes > resourceLimits.summaryBytes) {
            throw new BackendError(
              "upstream_too_large",
              `${displayName} reasoning exceeds local memory protection`,
            );
          }
          deadline.progress("summary", thought.length);
          if (options.reasoningSummary !== "none") {
            options.onStage?.("first_summary_ms");
            options.onReasoning?.(thought);
          }
        }
        if (Array.isArray(delta.tool_calls)) {
          for (const c of delta.tool_calls) {
            const index =
              c.index ?? (choice.message || !strict ? calls.size : undefined);
            if (!Number.isSafeInteger(index) || index < 0) {
              if (!strict) continue;
              throw new BackendError(
                "invalid_upstream_response",
                "Invalid tool index",
                `${errorPrefix}_invalid_tool`,
              );
            }
            const item = calls.get(index) ?? {
              id: "",
              type: "function",
              function: { name: "", arguments: "" },
            };
            if (c.id !== undefined) {
              if (strict && item.id && item.id !== c.id) {
                throw new BackendError(
                  "invalid_upstream_response",
                  "Changed tool ID",
                  `${errorPrefix}_invalid_tool`,
                );
              }
              if (c.id) item.id = c.id;
            }
            if (strict && c.type !== undefined && c.type !== "function") {
              throw new BackendError(
                "invalid_upstream_response",
                "Unsupported tool type",
                `${errorPrefix}_invalid_tool`,
              );
            }
            for (const key of ["name", "arguments"] as const) {
              if (c.function?.[key] !== undefined) {
                if (typeof c.function[key] !== "string") {
                  if (!strict) continue;
                  throw new BackendError(
                    "invalid_upstream_response",
                    "Invalid tool field",
                    `${errorPrefix}_invalid_tool`,
                  );
                }
                item.function[key] += c.function[key];
                deadline.progress("body", c.function[key].length);
              }
            }
            calls.set(index, item);
          }
        }
        if (choice.finish_reason !== undefined && choice.finish_reason !== null) {
          if (strict && finish !== null && finish !== choice.finish_reason) {
            throw new BackendError(
              "invalid_upstream_response",
              "Conflicting finish reason",
              `${errorPrefix}_invalid_stream`,
            );
          }
          finish = choice.finish_reason;
        }
      }
    };

    const isSse = response.headers
      .get("content-type")
      ?.includes("text/event-stream");
    reader = response.body?.getReader();
    if (!reader) {
      throw new BackendError(
        "invalid_upstream_response",
        `Empty ${displayName} response`,
        `${errorPrefix}_empty_response`,
      );
    }
    const decoder = new TextDecoder("utf-8", { fatal: strict });
    let buffer = "";
    const frame = (value: string) => {
      const data = value
        .split(/\r?\n/)
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trimStart())
        .join("\n");
      if (!data) return;
      if (strict && done) {
        throw new BackendError(
          "invalid_upstream_response",
          "Data after stream end",
          `${errorPrefix}_invalid_stream`,
        );
      }
      if (data.trim() === "[DONE]") {
        done = true;
        return;
      }
      try {
        piece(JSON.parse(data));
      } catch (e) {
        if (e instanceof BackendError) throw e;
        if (strict) {
          throw new BackendError(
            "invalid_upstream_response",
            `Malformed ${displayName} stream`,
            `${errorPrefix}_invalid_stream`,
          );
        }
      }
    };

    while (true) {
      linked.throwIfAborted();
      const next = await reader.read();
      if (next.done) break;
      bytes += next.value.byteLength;
      if (bytes > resourceLimits.upstreamBytes) {
        throw new BackendError(
          "upstream_too_large",
          `${displayName} response exceeds local memory protection`,
        );
      }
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
          `Malformed ${displayName} JSON`,
          `${errorPrefix}_invalid_response`,
        );
      }
    }

    if (strict) {
      if (!done || finish === null) {
        throw new BackendError(
          `${errorPrefix}_stream_incomplete`,
          `${displayName} 响应中断或缺少结束标记，未自动重发。`,
          `${errorPrefix}_missing_finish`,
        );
      }
      if (!["stop", "tool_calls"].includes(finish)) {
        throw new BackendError(
          `${errorPrefix}_incomplete`,
          `${displayName} 未完整回答（${["length", "content_filter"].includes(finish) ? finish : "unknown"}），未派发工具。`,
          `${errorPrefix}_incomplete_response`,
        );
      }
      if (
        (calls.size && finish !== "tool_calls") ||
        (!calls.size && finish === "tool_calls")
      ) {
        throw new BackendError(
          "invalid_upstream_response",
          "Tool calls do not match finish reason",
          `${errorPrefix}_invalid_tool`,
        );
      }
      if (!content.trim() && !calls.size) {
        throw new BackendError(
          `${errorPrefix}_empty_response`,
          `${displayName} 没有返回正文或工具调用。`,
          `${errorPrefix}_empty_response`,
        );
      }
    } else if (!content.trim() && !calls.size) {
      throw new BackendError(
        "upstream_unavailable",
        `${displayName} 未返回有效内容或工具调用。`,
        `${errorPrefix}_empty_response`,
      );
    }

    const nativeToolCalls = [...calls.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, c], idx) => (strict ? c : { ...c, id: c.id || `call_${idx}` }));

    options.onInputStats?.({
      ...deadline.diagnostics(),
      upstream_response_bytes: bytes,
    });
    return {
      content,
      usage,
      reasoning: options.reasoningSummary === "none" ? "" : reasoning,
      nativeToolCalls,
    };
  } catch (e) {
    if (linked.aborted) throw linked.reason;
    if (e instanceof BackendError) throw e;
    throw params.onConnectionError();
  } finally {
    clearInterval(watch);
    clearTimeout(headTimer);
    await reader?.cancel().catch(() => {});
  }
}
