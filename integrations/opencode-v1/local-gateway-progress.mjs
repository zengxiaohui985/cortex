import { randomUUID } from "node:crypto";
const wrapped = Symbol.for("local-ai-gateway.progress.fetch");
const labels = {
  queued: "请求已排队",
  connecting_client: "正在连接本机模型客户端",
  preparing_request: "本机客户端已连接，正在准备请求",
  waiting_model: "等待模型首段输出",
  receiving_summary: "已收到模型思考摘要",
  receiving_answer: "正在接收模型回答",
  succeeded: "模型请求已完成",
  failed: "模型请求失败，请查看网关日志",
  cancelled: "请求已取消",
};
/** OpenCode-owned status toasts; never alters model response or reasoning text. */
export default async function LocalGatewayProgress({ client }, options = {}) {
  return {
    config: async (config) => {
      const provider = config.provider?.["local-gateway"];
      if (!provider?.options?.baseURL) return;
      const base = new URL(
        provider.options.baseURL.endsWith("/")
          ? provider.options.baseURL
          : provider.options.baseURL + "/",
      );
      if (!["http:", "https:"].includes(base.protocol)) return;
      const original = provider.options.fetch ?? globalThis.fetch;
      if (original[wrapped]) return;
      const interval = Math.max(
        100,
        Math.min(5000, options.pollIntervalMs ?? 500),
      );
      const proxyFetch = async (input, init = {}) => {
        const url = new URL(
          input instanceof Request ? input.url : String(input),
        );
        const method = (
          init.method ?? (input instanceof Request ? input.method : "GET")
        ).toUpperCase();
        if (
          method !== "POST" ||
          url.origin !== base.origin ||
          url.pathname !== base.pathname + "chat/completions"
        )
          return original(input, init);
        const trace = randomUUID(),
          started = Date.now(),
          controller = new AbortController();
        const headers = new Headers(
          input instanceof Request ? input.headers : undefined,
        );
        new Headers(init.headers).forEach((value, name) =>
          headers.set(name, value),
        );
        headers.set("x-gateway-trace-id", trace);
        let lastNotice = "";
        const notice = (stage, message, variant = "info", terminal = false) => {
          const bucket = terminal
            ? ""
            : Math.floor((Date.now() - started) / 2000);
          const marker = stage + ":" + bucket;
          if (marker === lastNotice) return;
          lastNotice = marker;
          try {
            void Promise.resolve(
              client.tui.showToast({
                body: {
                  title: "系统进度（非模型思考）",
                  message:
                    message +
                    (terminal
                      ? ""
                      : ` · 请求已用时 ${Math.floor((Date.now() - started) / 1000)} 秒`),
                  variant,
                  duration: terminal ? 2500 : 120000,
                },
                signal: AbortSignal.timeout(1500),
              }),
            ).catch(() => {});
          } catch {}
        };
        notice("connecting", "正在连接本地网关");
        const poll = (async () => {
          while (!controller.signal.aborted && Date.now() - started < 720000) {
            try {
              const response = await original(
                new URL("progress/" + trace, base),
                {
                  redirect: "error",
                  headers: {
                    authorization: headers.get("authorization") ?? "",
                  },
                  signal: AbortSignal.any([
                    controller.signal,
                    AbortSignal.timeout(1500),
                  ]),
                },
              );
              if (response.ok) {
                const data = await response.json();
                if (!controller.signal.aborted && labels[data.stage])
                  notice(
                    data.stage,
                    labels[data.stage],
                    data.stage === "failed" ? "error" : "info",
                    ["succeeded", "failed", "cancelled"].includes(data.stage),
                  );
              }
            } catch {}
            if (!controller.signal.aborted)
              await new Promise((resolve) => setTimeout(resolve, interval));
          }
        })();
        try {
          const response = await original(input, { ...init, headers });
          notice(
            response.ok ? "first_output" : "failed",
            response.ok
              ? "已收到模型响应，正在交给 OpenCode 显示"
              : `请求失败（HTTP ${response.status}），请查看网关日志`,
            response.ok ? "success" : "error",
            true,
          );
          return response;
        } catch (error) {
          notice(
            "failed",
            error?.name === "AbortError"
              ? "请求已取消"
              : "请求连接中断，请查看网关日志",
            "warning",
            true,
          );
          throw error;
        } finally {
          controller.abort();
          void poll.catch(() => {});
        }
      };
      Object.defineProperty(proxyFetch, wrapped, { value: true });
      provider.options.fetch = proxyFetch;
    },
  };
}
