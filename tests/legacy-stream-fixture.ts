// Offline SSE regression fixture. No live client, discovery or credentials.
type MockTransport = {
  chat(body: any, signal: AbortSignal, options?: any): Promise<Response>;
  modelLimits(model: string): any;
};
import {
  BackendError,
  parseRetryAfterMs,
} from "../packages/backend-adapters/error.ts";
import {
  normalizeChatUsage,
  runOpenAISseChat,
} from "../packages/backend-adapters/sse-chat.ts";

export function phanthyUsage(raw: any) {
  return normalizeChatUsage(raw, "phanthy-client");
}

export class LegacyStreamFixture {
  readonly id = "phanthy-client";
  readonly supportsImages = true;
  readonly supportsReasoningSummary = true;
  readonly toolCallMode = "native";
  private client: MockTransport;

  constructor(client: MockTransport) {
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
    return runOpenAISseChat(model, signal, options, {
      displayName: "PhanthyWork",
      usageSource: "phanthy-client",
      errorPrefix: "phanthy",
      strict: true,
      extraFields: ["top_k"],
      send: (body, linked) => this.client.chat(body, linked, options),
      onHttpError: async (response) => {
        await response.body?.cancel().catch(() => {});
        const status = response.status;
        const code =
          status === 429
            ? "rate_limited"
            : status === 402
              ? "quota_exceeded"
              : [500, 502, 503, 504].includes(status)
                ? "phanthy_transient"
                : "phanthy_rejected";
        return new BackendError(
          code,
          `PhanthyWork 请求失败（HTTP ${response.status}），未自动重发。`,
          `phanthy_http_${response.status}`,
          {
            diagnostics: { upstream_status: status },
            retryAfterMs: parseRetryAfterMs(
              response.headers.get("retry-after"),
            ),
          },
        );
      },
      onConnectionError: (cause: any) =>
        new BackendError(
          "phanthy_unavailable",
          "PhanthyWork 连接失败，请检查已登录的官方客户端；未自动重发。",
          connectionReason(cause?.cause?.code ?? cause?.code),
        ),
    });
  }
}

function connectionReason(code: unknown) {
  if (code === "PHANTHY_GATEWAY_UNAVAILABLE")
    return "phanthy_desktop_unavailable";
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return "phanthy_dns_failed";
  if (code === "ECONNREFUSED") return "phanthy_connection_refused";
  if (code === "ECONNRESET" || code === "UND_ERR_SOCKET")
    return "phanthy_connection_reset";
  if (code === "ETIMEDOUT" || code === "UND_ERR_CONNECT_TIMEOUT")
    return "phanthy_connect_timeout";
  return "phanthy_connection_failed";
}
