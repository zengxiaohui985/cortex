import { BackendError } from "./error.ts";
import { GenerationDeadline } from "./deadline.ts";
import { resourceLimits } from "../core/resource-limits.ts";
import { normalizeUsage } from "../core/usage.ts";
import type { ProviderConfig } from "../core/config.ts";

export type OpenAICompatibleOptions = {
  id: string;
  provider: ProviderConfig;
  fetchImpl?: typeof fetch;
};

export function openAICompatibleUsage(raw: any) {
  return normalizeUsage(
    {
      inputTokens: raw?.prompt_tokens,
      outputTokens: raw?.completion_tokens,
      totalTokens: raw?.total_tokens,
      cachedInputTokens: raw?.prompt_tokens_details?.cached_tokens,
      reasoningOutputTokens: raw?.completion_tokens_details?.reasoning_tokens,
    },
    "upstream",
  );
}

function classifyHttpError(
  status: number,
  providerName: string,
  detail: string,
): BackendError {
  const suffix = detail ? `：${detail.slice(0, 180)}` : "";
  if (status === 401 || status === 403) {
    return new BackendError(
      "openai_auth_error",
      `${providerName} 鉴权失败（HTTP ${status}），请检查 API Key${suffix}`,
      `openai_http_${status}`,
      { diagnostics: { upstream_status: status } },
    );
  }
  if (status === 402) {
    return new BackendError(
      "quota_exceeded",
      `${providerName} 额度不足（HTTP 402）${suffix}`,
      "openai_http_402",
      { diagnostics: { upstream_status: status } },
    );
  }
  if (status === 429) {
    return new BackendError(
      "rate_limited",
      `${providerName} 触发限流或配额耗尽（HTTP 429）${suffix}`,
      "openai_http_429",
      { diagnostics: { upstream_status: status } },
    );
  }
  if (status === 404) {
    return new BackendError(
      "model_unavailable",
      `${providerName} 未找到目标模型（HTTP 404）${suffix}`,
      "openai_http_404",
      { diagnostics: { upstream_status: status } },
    );
  }
  if (status >= 500) {
    return new BackendError(
      "upstream_unavailable",
      `${providerName} 上游服务暂时不可用（HTTP ${status}）${suffix}`,
      `openai_http_${status}`,
      { retryable: true, diagnostics: { upstream_status: status } },
    );
  }
  return new BackendError(
    "upstream_rejected",
    `${providerName} 请求失败（HTTP ${status}）${suffix}`,
    `openai_http_${status}`,
    { diagnostics: { upstream_status: status } },
  );
}

export class OpenAICompatibleAdapter {
  readonly id: string;
  readonly providerId: string;
  readonly provider: ProviderConfig;
  readonly supportsImages = true;
  readonly supportsReasoningSummary = true;
  readonly toolCallMode = "native";
  private fetchImpl: typeof fetch;

  constructor(options: OpenAICompatibleOptions) {
    this.providerId = options.id;
    this.id = `openai:${options.id}`;
    this.provider = options.provider;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private baseUrl(): string {
    return this.provider.baseUrl.replace(/\/+$/, "");
  }

  private authHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
    };
    const key = this.provider.apiKeyEnv
      ? process.env[this.provider.apiKeyEnv]?.trim()
      : undefined;
    if (key) headers.authorization = `Bearer ${key}`;
    return headers;
  }

  async listModels(): Promise<
    Array<{
      id: string;
      label: string;
      images: boolean;
      tools: boolean;
      reasoning: boolean;
    }>
  > {
    const configured = Array.isArray(this.provider.models)
      ? [...new Set(this.provider.models.map((m) => m.trim()).filter(Boolean))]
      : [];
    if (configured.length) {
      return configured.map((id) => ({
        id,
        label: id,
        images: true,
        tools: true,
        reasoning: true,
      }));
    }
    const fallback = this.provider.defaultModel?.trim()
      ? [
          {
            id: this.provider.defaultModel.trim(),
            label: this.provider.defaultModel.trim(),
            images: true,
            tools: true,
            reasoning: true,
          },
        ]
      : [];
    try {
      const res = await this.fetchImpl(`${this.baseUrl()}/models`, {
        method: "GET",
        headers: this.authHeaders(),
        signal: AbortSignal.timeout(6000),
      });
      if (!res.ok) return fallback;
      const payload: any = await res.json();
      const rows = Array.isArray(payload?.data)
        ? payload.data
        : Array.isArray(payload?.models)
          ? payload.models
          : [];
      const ids = rows
        .map((r: any) => (typeof r === "string" ? r : r?.id || r?.name))
        .filter((x: any): x is string => typeof x === "string" && x.trim().length > 0);
      const unique = [...new Set<string>(ids)];
      if (!unique.length) return fallback;
      return unique.slice(0, 200).map((id) => ({
        id,
        label: id,
        images: true,
        tools: true,
        reasoning: true,
      }));
    } catch {
      return fallback;
    }
  }

  async complete(
    model: string,
    _messages: any[],
    signal?: AbortSignal,
    options: any = {},
  ) {
    if (!this.provider.enabled) {
      throw new BackendError(
        "upstream_unavailable",
        `${this.provider.name} 渠道已停用。`,
        "provider_disabled",
      );
    }
    const controller = new AbortController();
    const linked = signal
      ? AbortSignal.any([signal, controller.signal])
      : controller.signal;
    linked.throwIfAborted();
    const deadline = new GenerationDeadline();
    const watch = setInterval(() => {
      try {
        deadline.check(this.provider.name);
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
            `${this.provider.name} 未在 90 秒内返回响应头。`,
            "openai_header_timeout",
          ),
        ),
      90000,
    );
    headTimer.unref();
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      if (!options.nativeChat) {
        throw new BackendError(
          "invalid_request",
          "Native chat input is required",
        );
      }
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
        "frequency_penalty",
        "presence_penalty",
        "seed",
        "stop",
        "n",
      ]) {
        if (
          options.nativeChat[field] !== undefined &&
          options.nativeChat[field] !== null
        ) {
          body[field] = options.nativeChat[field];
        }
      }
      if (options.effort !== undefined) body.reasoning_effort = options.effort;

      const response = await this.fetchImpl(`${this.baseUrl()}/chat/completions`, {
        method: "POST",
        headers: this.authHeaders(),
        body: JSON.stringify(body),
        signal: linked,
      });
      clearTimeout(headTimer);

      if (!response.ok) {
        let detail = "";
        try {
          const text = await response.text();
          try {
            const parsed = JSON.parse(text);
            detail = String(parsed?.error?.message || parsed?.message || "");
          } catch {
            detail = text.trim();
          }
        } catch {}
        throw classifyHttpError(response.status, this.provider.name, detail);
      }

      options.onStage?.("turn_ack_ms");
      let content = "",
        reasoning = "",
        usage = null as ReturnType<typeof openAICompatibleUsage>;
      let contentBytes = 0,
        reasoningBytes = 0;
      let finish: string | null = null,
        done = false,
        bytes = 0;
      const calls = new Map<number, any>();

      const piece = (chunk: any) => {
        if (chunk?.error) {
          const msg =
            typeof chunk.error === "string"
              ? chunk.error
              : String(chunk.error?.message || "Upstream stream error");
          throw new BackendError(
            "upstream_unavailable",
            `${this.provider.name} 返回流式错误：${msg.slice(0, 180)}`,
            "openai_stream_error",
          );
        }
        if (chunk.usage !== undefined && chunk.usage !== null) {
          const u = openAICompatibleUsage(chunk.usage);
          if (u) {
            usage = u;
            options.onUsage?.(u);
          }
        }
        if (!Array.isArray(chunk.choices)) return;
        for (const choice of chunk.choices) {
          const delta = choice.delta ?? choice.message ?? {};
          if (typeof delta.content === "string" && delta.content) {
            content += delta.content;
            contentBytes += Buffer.byteLength(delta.content);
            if (contentBytes > resourceLimits.outputBytes) {
              throw new BackendError(
                "upstream_too_large",
                `${this.provider.name} output exceeds local memory protection`,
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
                `${this.provider.name} reasoning exceeds local memory protection`,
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
              const index = c.index ?? calls.size;
              if (!Number.isSafeInteger(index) || index < 0) continue;
              const item = calls.get(index) ?? {
                id: "",
                type: "function",
                function: { name: "", arguments: "" },
              };
              if (c.id) item.id = c.id;
              if (typeof c.function?.name === "string") {
                item.function.name += c.function.name;
                deadline.progress("body", c.function.name.length);
              }
              if (typeof c.function?.arguments === "string") {
                item.function.arguments += c.function.arguments;
                deadline.progress("body", c.function.arguments.length);
              }
              calls.set(index, item);
            }
          }
          if (
            choice.finish_reason !== undefined &&
            choice.finish_reason !== null
          ) {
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
          `Empty ${this.provider.name} response`,
          "openai_empty_response",
        );
      }
      const decoder = new TextDecoder("utf-8", { fatal: false });
      let buffer = "";
      const frame = (value: string) => {
        const data = value
          .split(/\r?\n/)
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5).trimStart())
          .join("\n");
        if (!data) return;
        if (data.trim() === "[DONE]") {
          done = true;
          return;
        }
        try {
          piece(JSON.parse(data));
        } catch (e) {
          if (e instanceof BackendError) throw e;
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
            `${this.provider.name} response exceeds local memory protection`,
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
        piece(JSON.parse(buffer));
        done = true;
      }

      if (!content.trim() && !calls.size) {
        throw new BackendError(
          "upstream_unavailable",
          `${this.provider.name} 未返回有效内容或工具调用。`,
          "openai_empty_response",
        );
      }
      if (!done && finish === null && !calls.size && !content.trim()) {
        throw new BackendError(
          "upstream_unavailable",
          `${this.provider.name} 流式响应中断。`,
          "openai_stream_incomplete",
        );
      }

      const nativeToolCalls = [...calls.entries()]
        .sort(([a], [b]) => a - b)
        .map(([, c], idx) => ({
          id: c.id || `call_${idx}`,
          type: "function",
          function: c.function,
        }));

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
      throw new BackendError(
        "upstream_unavailable",
        `${this.provider.name} 连接失败，请检查 Base URL 与网络连通性。`,
        "openai_connection_failed",
        { retryable: true },
      );
    } finally {
      clearInterval(watch);
      clearTimeout(headTimer);
      await reader?.cancel().catch(() => {});
    }
  }
}
