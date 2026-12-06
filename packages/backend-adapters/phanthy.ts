import { PhanthyClient, phanthyClient } from "./phanthy-client.ts";
import { BackendError } from "./error.ts";
import { normalizeChatUsage, runOpenAISseChat } from "./sse-chat.ts";

export function phanthyUsage(raw: any) {
  return normalizeChatUsage(raw, "phanthy-client");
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
        await response.body?.cancel();
        return new BackendError(
          "phanthy_rejected",
          `PhanthyWork 请求失败（HTTP ${response.status}），未自动重发。`,
          `phanthy_http_${response.status}`,
          { diagnostics: { upstream_status: response.status } },
        );
      },
      onConnectionError: () =>
        new BackendError(
          "phanthy_unavailable",
          "PhanthyWork 连接失败，请检查已登录的官方客户端；未自动重发。",
          "phanthy_connection_failed",
        ),
    });
  }
}
