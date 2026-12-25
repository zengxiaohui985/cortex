import { PhanthyClient, phanthyClient } from "./phanthy-http-client.ts";
export { phanthyClient };
import { BackendError, parseRetryAfterMs } from "./error.ts";
import { normalizeChatUsage, runOpenAISseChat } from "./sse-chat.ts";

export function phanthyUsage(raw: any) {
  return normalizeChatUsage(raw, "phanthy-client");
}

async function readErrorDetail(response: Response): Promise<string | undefined> {
  const reader = response.body?.getReader();
  if (!reader) return undefined;
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < 64 * 1024) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      chunks.push(value);
    }
  } catch {
  } finally {
    void reader.cancel().catch(() => {});
    try {
      reader.releaseLock();
    } catch {}
  }
  try {
    const bytes = new Uint8Array(Math.min(total, 64 * 1024));
    let offset = 0;
    for (const chunk of chunks) {
      const take = Math.min(chunk.byteLength, bytes.length - offset);
      if (take <= 0) break;
      bytes.set(chunk.subarray(0, take), offset);
      offset += take;
    }
    const parsed = JSON.parse(new TextDecoder("utf-8").decode(bytes));
    const raw =
      parsed?.error?.code ?? parsed?.error?.type ?? parsed?.code ?? undefined;
    if (typeof raw === "string" && /^[a-zA-Z0-9_.:-]{1,80}$/.test(raw))
      return raw;
  } catch {}
  return undefined;
}

function safeLeaseReason(response: Response): string | undefined {
  const raw = response.headers.get("x-phanthy-lease-reason");
  return raw && /^[a-zA-Z0-9_.:-]{1,80}$/.test(raw) ? raw : undefined;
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
    return runOpenAISseChat(model, signal, options, {
      displayName: "PhanthyWork",
      usageSource: "phanthy-client",
      errorPrefix: "phanthy",
      strict: true,
      extraFields: ["top_k"],
      send: (body, linked) => this.client.chat(body, linked, options),
      onHttpError: async (response) => {
        const status = response.status;
        // Only 403 carries useful rejection metadata; read a bounded body and
        // surface the safe allowlisted code/lease reason without echoing text.
        const detail =
          status === 403
            ? (await readErrorDetail(response).catch(() => undefined)) ??
              safeLeaseReason(response)
            : undefined;
        await response.body?.cancel().catch(() => {});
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
          `PhanthyWork 请求失败（HTTP ${status}${detail ? ` · ${detail}` : ""}），未自动重发。`,
          `phanthy_http_${status}`,
          {
            diagnostics: { upstream_status: status },
            retryAfterMs: parseRetryAfterMs(
              response.headers.get("retry-after"),
            ),
          },
        );
      },
      onConnectionError: (cause: any) => {
        if (cause instanceof BackendError) return cause;
        return new BackendError(
          "phanthy_unavailable",
          "PhanthyWork 连接失败，请检查已登录的官方客户端；未自动重发。",
          connectionReason(cause?.cause?.code ?? cause?.code),
        );
      },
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

export function createPhanthyBackend(client: PhanthyClient = phanthyClient) {
  return { client, adapter: new PhanthyAdapter(client) };
}

export async function inspectPhanthy(refresh = false) {
  return { models: await phanthyClient.models(refresh) };
}
