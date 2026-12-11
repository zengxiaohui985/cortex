import { BackendError, parseRetryAfterMs } from "./error.ts";
import { CORTEX_HOP_HEADER, buildOutboundHopHeader } from "../core/loop-guard.ts";
import { normalizeChatUsage, runOpenAISseChat } from "./sse-chat.ts";
import type { ProviderConfig } from "../core/config.ts";

export type OpenAICompatibleOptions = {
  id: string;
  provider: ProviderConfig;
  fetchImpl?: typeof fetch;
};

export function openAICompatibleUsage(raw: any) {
  return normalizeChatUsage(raw, "upstream");
}

function classifyHttpError(
  status: number,
  providerName: string,
  detail: string,
  retryAfterMs?: number,
): BackendError {
  const suffix = detail ? `：${detail.slice(0, 180)}` : "";
  if (status === 401 || status === 403)
    return new BackendError(
      "openai_auth_error",
      `${providerName} 鉴权失败（HTTP ${status}），请检查 API Key${suffix}`,
      `openai_http_${status}`,
      { diagnostics: { upstream_status: status } },
    );
  if (status === 402)
    return new BackendError(
      "quota_exceeded",
      `${providerName} 额度不足（HTTP 402）${suffix}`,
      "openai_http_402",
      { diagnostics: { upstream_status: status } },
    );
  if (status === 429)
    return new BackendError(
      "rate_limited",
      `${providerName} 触发限流或配额耗尽（HTTP 429）${suffix}`,
      "openai_http_429",
      { retryAfterMs, diagnostics: { upstream_status: status } },
    );
  if (status === 404)
    return new BackendError(
      "model_unavailable",
      `${providerName} 未找到目标模型（HTTP 404）${suffix}`,
      "openai_http_404",
      { diagnostics: { upstream_status: status } },
    );
  if (status >= 500)
    return new BackendError(
      "upstream_unavailable",
      `${providerName} 上游服务暂时不可用（HTTP ${status}）${suffix}`,
      `openai_http_${status}`,
      { retryable: true, retryAfterMs, diagnostics: { upstream_status: status } },
    );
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
      [CORTEX_HOP_HEADER]: buildOutboundHopHeader(),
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
      const unique = [
        ...new Set<string>(
          rows
            .map((r: any) => (typeof r === "string" ? r : r?.id || r?.name))
            .filter(
              (x: any): x is string =>
                typeof x === "string" && x.trim().length > 0,
            ),
        ),
      ];
      return unique.length
        ? unique.slice(0, 200).map((id) => ({
            id,
            label: id,
            images: true,
            tools: true,
            reasoning: true,
          }))
        : fallback;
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
    return runOpenAISseChat(model, signal, options, {
      displayName: this.provider.name,
      usageSource: "upstream",
      errorPrefix: "openai",
      strict: false,
      send: (body, linked) =>
        this.fetchImpl(`${this.baseUrl()}/chat/completions`, {
          method: "POST",
          headers: this.authHeaders(),
          body: JSON.stringify(body),
          signal: linked,
        }),
      onHttpError: async (response) => {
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
        return classifyHttpError(response.status, this.provider.name, detail, parseRetryAfterMs(response.headers.get("retry-after")));
      },
      onConnectionError: () =>
        new BackendError(
          "upstream_unavailable",
          `${this.provider.name} 连接失败，请检查 Base URL 与网络连通性。`,
          "openai_connection_failed",
          { retryable: true },
        ),
    });
  }
}
