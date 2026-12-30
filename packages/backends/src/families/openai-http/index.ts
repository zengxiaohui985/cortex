import {
  CortexError,
  type AuthStatus,
  type Backend,
  type BackendAdmin,
  type CanonicalEvent,
  type ChannelDescriptor,
  type ChannelQuota,
  type ModelDescriptor,
  type ProbeResult,
  type ResolvedBackendRequest,
  type SecretStore,
} from "@cortex/contracts";
import { setBySafePath } from "@cortex/protocol";

const CONTEXT_OVERFLOW_RE =
  /(?:maximum context length is|context_length_exceeded|prompt is too long|exceeds (?:the )?(?:maximum )?context window)/i;

export interface OpenAIHttpConfig {
  id: string;
  name: string;
  baseUrl: string;
  keyRef: string | null;
  effortFieldPath: string;
  defaultContextTokens: number | null;
}

export class OpenAIHttpBackend implements Backend, BackendAdmin {
  readonly descriptor: ChannelDescriptor;
  private readonly cfg: OpenAIHttpConfig;
  private readonly secrets: SecretStore;

  constructor(cfg: OpenAIHttpConfig, secrets: SecretStore) {
    this.cfg = cfg;
    this.secrets = secrets;
    this.descriptor = {
      id: cfg.id,
      catalogId: "openai-custom",
      name: cfg.name,
      family: "OpenAI HTTP",
      singleton: false,
      supportedPresets: ["raw", "enhanced"],
      toolPolicies: ["nativeHttp"],
      hostExec: false,
      nativeHttp: true,
      checkinMode: "none",
      filterSelfSkills: false,
      icon: "openai-custom.svg",
    };
  }

  private async getApiKey(): Promise<string> {
    if (!this.cfg.keyRef) return "";
    return (await this.secrets.get(this.cfg.keyRef)) ?? "";
  }

  private endpoint(subpath: string): string {
    const base = this.cfg.baseUrl.replace(/\/+$/, "");
    return `${base}${subpath.startsWith("/") ? subpath : "/" + subpath}`;
  }

  async probe(signal?: AbortSignal): Promise<ProbeResult> {
    const start = Date.now();
    try {
      const key = await this.getApiKey();
      const res = await fetch(this.endpoint("/models"), {
        headers: key ? { authorization: `Bearer ${key}` } : {},
        signal: signal ?? AbortSignal.timeout(5_000),
      });
      return {
        ok: res.ok,
        latencyMs: Date.now() - start,
        message: res.ok ? "ok" : `HTTP ${res.status}`,
      };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Date.now() - start,
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async getAuthStatus(): Promise<AuthStatus> {
    const key = await this.getApiKey();
    return {
      authenticated: Boolean(key),
      accountLabel: key ? `Keychain · ${key.slice(0, 5)}****${key.slice(-4)}` : "未配置 API Key",
    };
  }

  async getQuota(): Promise<ChannelQuota> {
    return {
      type: "usage_only",
      label: "按量计费",
      detail: "见用量页估算",
    };
  }

  async listCatalogModels(signal?: AbortSignal): Promise<ModelDescriptor[]> {
    try {
      const key = await this.getApiKey();
      const res = await fetch(this.endpoint("/models"), {
        headers: key ? { authorization: `Bearer ${key}` } : {},
        signal: signal ?? AbortSignal.timeout(5_000),
      });
      if (!res.ok) return [];
      const json = (await res.json()) as { data?: Array<{ id?: string }> };
      const list = Array.isArray(json.data) ? json.data : [];
      return list
        .filter((item): item is { id: string } => typeof item?.id === "string" && item.id.length > 0)
        .map((item) => ({
          id: item.id,
          backendId: this.cfg.id,
          context: {
            contextTokens: this.cfg.defaultContextTokens,
            maxOutputTokens: null,
            source: this.cfg.defaultContextTokens ? "manual" : "unknown",
          },
          toolsHttp: true,
          effort: {
            mode: "none",
            nativeWords: [],
            cells: {
              low: { value: null, exact: false },
              medium: { value: null, exact: false },
              high: { value: null, exact: false },
              max: { value: null, exact: false },
              off: { value: null, exact: true },
            },
          },
          source: "catalog",
        }));
    } catch {
      return [];
    }
  }

  async *execute(resolved: ResolvedBackendRequest): AsyncIterable<CanonicalEvent> {
    const key = await this.getApiKey();
    const { request } = resolved;

    const payload: Record<string, unknown> = {
      model: resolved.actualModel,
      stream: request.stream,
      messages: request.messages.map((m) => ({
        role: m.role,
        content:
          typeof m.content === "string"
            ? m.content
            : m.content.map((p) =>
                p.type === "image_url"
                  ? { type: "image_url", image_url: { url: p.imageUrl } }
                  : { type: "text", text: p.text ?? "" },
              ),
        ...(m.toolCallId ? { tool_call_id: m.toolCallId } : {}),
        ...(m.name ? { name: m.name } : {}),
        ...(m.toolCalls
          ? {
              tool_calls: m.toolCalls.map((tc) => ({
                id: tc.id,
                type: "function",
                function: { name: tc.name, arguments: tc.arguments },
              })),
            }
          : {}),
      })),
    };

    if (request.tools && request.tools.length > 0) {
      payload.tools = request.tools.map((t) => ({
        type: "function",
        function: {
          name: t.name,
          ...(t.description ? { description: t.description } : {}),
          ...(t.parameters ? { parameters: t.parameters } : {}),
        },
      }));
      if (request.toolChoice !== undefined) payload.tool_choice = request.toolChoice;
    }
    if (request.maxTokens != null) payload.max_tokens = request.maxTokens;
    if (request.temperature != null) payload.temperature = request.temperature;
    if (request.topP != null) payload.top_p = request.topP;
    if (request.stream) payload.stream_options = { include_usage: true };

    if (resolved.resolvedEffortWord) {
      setBySafePath(
        payload,
        resolved.effortFieldPath || this.cfg.effortFieldPath || "reasoning_effort",
        resolved.resolvedEffortWord,
      );
    }

    const res = await fetch(this.endpoint("/chat/completions"), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(key ? { authorization: `Bearer ${key}` } : {}),
      },
      body: JSON.stringify(payload),
      signal: resolved.signal,
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      if (res.status === 429) {
        throw new CortexError("rate_limited", errText || "上游触发 429 速率限制", { httpStatus: 429 });
      }
      if (res.status === 401 || res.status === 403) {
        throw new CortexError("auth_required", errText || `上游鉴权失败 (${res.status})`, {
          httpStatus: 401,
          retryable: false,
        });
      }
      if (CONTEXT_OVERFLOW_RE.test(errText)) {
        throw new CortexError("context_overflow", errText || "上游返回上下文超限", {
          httpStatus: 400,
          retryable: true,
        });
      }
      throw new CortexError("upstream_error", errText || `上游错误 HTTP ${res.status}`, {
        httpStatus: res.status >= 500 ? 502 : res.status,
      });
    }

    if (!request.stream) {
      const json = (await res.json()) as {
        choices?: Array<{
          finish_reason?: string;
          message?: {
            content?: string | null;
            reasoning_content?: string | null;
            tool_calls?: Array<{
              id?: string;
              function?: { name?: string; arguments?: string };
            }>;
          };
        }>;
        usage?: {
          prompt_tokens?: number;
          completion_tokens?: number;
          total_tokens?: number;
          prompt_tokens_details?: { cached_tokens?: number };
        };
      };
      const choice = json.choices?.[0];
      if (choice?.message?.reasoning_content) {
        yield { type: "reasoning_delta", text: choice.message.reasoning_content };
      }
      if (choice?.message?.content) {
        yield { type: "text_delta", text: choice.message.content };
      }
      if (choice?.message?.tool_calls) {
        for (const tc of choice.message.tool_calls) {
          yield {
            type: "tool_call",
            call: {
              id: tc.id || `call_${Date.now()}`,
              name: tc.function?.name || "",
              arguments: tc.function?.arguments || "{}",
            },
          };
        }
      }
      if (json.usage) {
        const pt = json.usage.prompt_tokens ?? 0;
        const ct = json.usage.completion_tokens ?? 0;
        yield {
          type: "usage",
          usage: {
            promptTokens: pt,
            completionTokens: ct,
            totalTokens: json.usage.total_tokens ?? pt + ct,
            cachedTokens: json.usage.prompt_tokens_details?.cached_tokens ?? 0,
          },
        };
      }
      const fr = choice?.finish_reason === "tool_calls" ? "tool_calls" : choice?.finish_reason === "length" ? "length" : "stop";
      yield { type: "done", finishReason: fr };
      return;
    }

    // SSE Streaming parser
    if (!res.body) {
      throw new CortexError("upstream_error", "上游 SSE 响应体为空", { retryable: false });
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const toolAcc = new Map<number, { id: string; name: string; args: string }>();
    let finishReason: "stop" | "tool_calls" | "length" = "stop";
    let sawFinishReason = false;
    let sawDoneMarker = false;

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? "";

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith("data:")) continue;
          const dataStr = trimmed.slice(5).trim();
          if (!dataStr) continue;
          if (dataStr === "[DONE]") {
            sawDoneMarker = true;
            for (const tc of toolAcc.values()) {
              yield {
                type: "tool_call",
                call: { id: tc.id || `call_${Date.now()}`, name: tc.name, arguments: tc.args || "{}" },
              };
            }
            toolAcc.clear();
            yield { type: "done", finishReason };
            return;
          }
          let chunk: Record<string, unknown>;
          try {
            chunk = JSON.parse(dataStr) as Record<string, unknown>;
          } catch {
            continue;
          }
          const usage = chunk.usage as
            | {
                prompt_tokens?: number;
                completion_tokens?: number;
                total_tokens?: number;
                prompt_tokens_details?: { cached_tokens?: number };
              }
            | undefined;
          if (usage) {
            const pt = usage.prompt_tokens ?? 0;
            const ct = usage.completion_tokens ?? 0;
            yield {
              type: "usage",
              usage: {
                promptTokens: pt,
                completionTokens: ct,
                totalTokens: usage.total_tokens ?? pt + ct,
                cachedTokens: usage.prompt_tokens_details?.cached_tokens ?? 0,
              },
            };
          }
          const choices = chunk.choices as Array<Record<string, unknown>> | undefined;
          const c0 = choices?.[0];
          if (!c0) continue;
          if (typeof c0.finish_reason === "string" && c0.finish_reason) {
            sawFinishReason = true;
            if (c0.finish_reason === "tool_calls") finishReason = "tool_calls";
            else if (c0.finish_reason === "length") finishReason = "length";
            else finishReason = "stop";
          }
          const delta = c0.delta as Record<string, unknown> | undefined;
          if (!delta) continue;
          if (typeof delta.reasoning_content === "string" && delta.reasoning_content) {
            yield { type: "reasoning_delta", text: delta.reasoning_content };
          }
          if (typeof delta.content === "string" && delta.content) {
            yield { type: "text_delta", text: delta.content };
          }
          if (Array.isArray(delta.tool_calls)) {
            for (const rawTc of delta.tool_calls as Array<Record<string, unknown>>) {
              const idx = Number(rawTc.index ?? 0);
              const existing = toolAcc.get(idx) ?? { id: "", name: "", args: "" };
              if (typeof rawTc.id === "string" && rawTc.id) existing.id = rawTc.id;
              const fn = rawTc.function as { name?: string; arguments?: string } | undefined;
              if (fn?.name) existing.name += fn.name;
              if (fn?.arguments) existing.args += fn.arguments;
              toolAcc.set(idx, existing);
            }
          }
        }
      }
    } finally {
      reader.releaseLock();
    }

    if (!sawFinishReason && !sawDoneMarker) {
      throw new CortexError("upstream_error", "上游 SSE 流提前中断（未收到结束标记）", {
        retryable: false,
      });
    }

    for (const tc of toolAcc.values()) {
      yield {
        type: "tool_call",
        call: { id: tc.id || `call_${Date.now()}`, name: tc.name, arguments: tc.args || "{}" },
      };
    }
    yield { type: "done", finishReason };
  }
}
