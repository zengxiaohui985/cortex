import { BackendError } from "./error.ts";
import {
  LobsterAIClient,
  lobsterAIClient,
} from "./lobsterai-client.ts";
import { normalizeChatUsage, runOpenAISseChat } from "./sse-chat.ts";

export function lobsterAIUsage(raw: any) {
  return normalizeChatUsage(raw, "upstream");
}

export class LobsterAIAdapter {
  readonly id = "lobsterai-client";
  readonly supportsImages = true;
  readonly supportsReasoningSummary = true;
  readonly toolCallMode = "native";
  private client: Pick<
    LobsterAIClient,
    "chat" | "modelLimits" | "resolveThinkingOptions"
  >;

  constructor(
    client: Pick<
      LobsterAIClient,
      "chat" | "modelLimits" | "resolveThinkingOptions"
    > = lobsterAIClient,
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
      displayName: "LobsterAI",
      usageSource: "upstream",
      errorPrefix: "lobsterai",
      strict: false,
      send: (body, linked) => {
        // Never blindly forward reasoning_effort to LobsterAI.
        delete body.reasoning_effort;
        const thinkingOptions = this.client.resolveThinkingOptions(
          model,
          options.effort,
        );
        if (thinkingOptions) {
          body.lobsterai_options = thinkingOptions;
        }
        return this.client.chat(body, linked, options);
      },
      onHttpError: async (response) => {
        await response.body?.cancel?.();
        if (response.status === 401) {
          return new BackendError(
            "lobsterai_login_required",
            "LobsterAI 本地鉴权失效，请确认官方桌面客户端已登录并运行。",
            "lobsterai_http_401",
            { diagnostics: { upstream_status: 401 } },
          );
        }
        if (response.status === 402) {
          return new BackendError(
            "quota_exhausted",
            "LobsterAI 账号积分不足。",
            "lobsterai_http_402",
            { diagnostics: { upstream_status: 402 } },
          );
        }
        if (response.status === 429) {
          return new BackendError(
            "rate_limited",
            "LobsterAI 请求频率受限，请稍后重试。",
            "lobsterai_http_429",
            { diagnostics: { upstream_status: 429 } },
          );
        }
        if (response.status >= 500) {
          return new BackendError(
            "lobsterai_unavailable",
            `LobsterAI 服务端暂时不可用（HTTP ${response.status}）。`,
            `lobsterai_http_${response.status}`,
            { diagnostics: { upstream_status: response.status } },
          );
        }
        return new BackendError(
          "lobsterai_rejected",
          `LobsterAI 请求失败（HTTP ${response.status}），未自动重发。`,
          `lobsterai_http_${response.status}`,
          { diagnostics: { upstream_status: response.status } },
        );
      },
      onConnectionError: () =>
        new BackendError(
          "lobsterai_unavailable",
          "LobsterAI 本地 Token Proxy 连接失败，请检查官方桌面客户端是否运行。",
          "lobsterai_connection_failed",
        ),
    });
  }
}
