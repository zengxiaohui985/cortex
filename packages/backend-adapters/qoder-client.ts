import { QoderSdkHost } from "./qoder-sdk-host.ts";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { installedQoderSdk } from "./qoder-sdk.ts";
import { BackendError } from "./error.ts";

export function qoderError(error: any): BackendError {
  if (error instanceof BackendError) return error;
  const hint = String(error?.code ?? "") + " " + String(error?.message ?? "");
  if (/auth|login|sign.?in|credential/i.test(hint))
    return new BackendError(
      "qoder_login_required",
      "Qoder 运行时尚未登录，请使用官方客户端随附 Worker 的 login 命令。",
      "login_required",
    );
  return new BackendError(
    "qoder_unavailable",
    "Qoder 连接已中断或运行时不可用，本轮未自动重发。",
    "qoder_connection_failed",
  );
}
export type QoderSessionLike = {
  initialization: any;
  run(
    content: any[],
    onEvent: (event: any) => void,
    signal?: AbortSignal,
  ): Promise<any>;
  usageInfo(): Promise<any>;
  close(): Promise<void>;
  closed?: boolean;
};
const sessions = new Set<QoderSessionLike>();
/** Each conversation owns its official daemon; cancelling one cannot stop another. */
export class QoderSession implements QoderSessionLike {
  initialization: any;
  closed = false;
  private host?: QoderSdkHost;
  private cwd = "";
  private active?: {
    event: (message: any) => void;
    resolve: (result: any) => void;
    reject: (error: any) => void;
  };
  private closing?: Promise<void>;
  static async open(model?: string) {
    const session = new QoderSession();
    sessions.add(session);
    try {
      const installation = await installedQoderSdk();
      session.cwd = await mkdtemp(join(tmpdir(), "cortex-qoder-"));
      session.host = new QoderSdkHost(installation);
      session.host.onFailure = (error) => {
        session.active?.reject(error);
        session.active = undefined;
        void session.close().catch(() => {});
      };
      session.host.onEvent = (message) => {
        const active = session.active;
        if (!active) return;
        try {
          active.event(message);
          if (message.type === "result") {
            session.active = undefined;
            active.resolve(message);
          }
        } catch (error) {
          session.active = undefined;
          active.reject(qoderError(error));
          void session.close().catch(() => {});
        }
      };
      session.initialization = await session.host.request("initialize", {
        cwd: session.cwd,
        model,
        sessionId: randomUUID(),
      });
      return session;
    } catch (error) {
      await session.close();
      throw qoderError(error);
    }
  }
  async run(
    content: any[],
    onEvent: (event: any) => void,
    signal?: AbortSignal,
  ): Promise<any> {
    signal?.throwIfAborted();
    if (this.closed || this.active)
      throw new BackendError(
        "qoder_unavailable",
        "Qoder 会话已关闭或正在处理其他请求。",
        "qoder_session_busy",
      );
    return new Promise((resolve, reject) => {
      const aborted = () => {
        this.active = undefined;
        reject(signal?.reason ?? new BackendError("cancelled", "请求已取消。"));
        void this.close().catch(() => {});
      };
      const finish = (callback: (value: any) => void, value: any) => {
        signal?.removeEventListener("abort", aborted);
        callback(value);
      };
      this.active = {
        event: onEvent,
        resolve: (r) => finish(resolve, r),
        reject: (e) => finish(reject, e),
      };
      signal?.addEventListener("abort", aborted, { once: true });
      void this.host!.request("prompt", { content }, 10000).catch((error) => {
        const active = this.active;
        this.active = undefined;
        active?.reject(qoderError(error));
        void this.close().catch(() => {});
      });
      if (signal?.aborted) aborted();
    });
  }
  async usageInfo() {
    return this.host!.request("usage");
  }
  close(): Promise<void> {
    this.closing ??= (async () => {
      this.closed = true;
      this.active?.reject(
        new BackendError(
          "qoder_unavailable",
          "Qoder 会话已关闭。",
          "qoder_session_closed",
        ),
      );
      this.active = undefined;
      try {
        await this.host?.stop();
      } finally {
        if (this.cwd) await rm(this.cwd, { recursive: true, force: true });
        sessions.delete(this);
      }
    })();
    return this.closing;
  }
}
export function qoderCatalog(raw: any[]): any[] {
  return (Array.isArray(raw) ? raw : []).flatMap((model) => {
    if (
      typeof model?.modelId !== "string" ||
      !model.modelId ||
      model.modelId.length > 180 ||
      model.isEnabled === false
    )
      return [];
    const positive = (n: any) => Number.isSafeInteger(n) && n > 0;
    const context =
      positive(model.defaultContextWindow) && positive(model.maxInputTokens)
        ? Math.min(model.defaultContextWindow, model.maxInputTokens)
        : model.maxInputTokens;
    return [
      {
        id: model.modelId,
        displayName:
          typeof model.displayName === "string"
            ? model.displayName
            : model.modelId,
        inputModalities: model.isVl === true ? ["text", "image"] : ["text"],
        reasoningEfforts: [],
        ...(positive(context)
          ? {
              limits: {
                limit: { context, output: 0 },
                publishedContext: model.maxInputTokens,
                publishedSource:
                  "https://docs.qoder.com/cli/sdk/references-typescript",
                runtimeSource:
                  "Qoder installed model catalog: min(defaultContextWindow, maxInputTokens); output limit not provided",
                verifiedAt: new Date().toISOString().slice(0, 10),
              },
            }
          : {}),
      },
    ];
  });
}
export class QoderClient {
  private catalog: any[] = [];
  private until = 0;
  private pending?: Promise<any>;
  private open: (model?: string) => Promise<QoderSessionLike>;
  constructor(
    open: (model?: string) => Promise<QoderSessionLike> = QoderSession.open,
  ) {
    this.open = open;
  }
  private async snapshot() {
    this.pending ??= (async () => {
      const session = await this.open();
      try {
        this.catalog = qoderCatalog(session.initialization?.models);
        if (!this.catalog.length)
          throw new BackendError(
            "qoder_unavailable",
            "Qoder 未返回可用的模型目录。",
            "qoder_catalog_unavailable",
          );
        this.until = Date.now() + 60000;
        return await session.usageInfo();
      } finally {
        await session.close();
      }
    })();
    try {
      return await this.pending;
    } catch (error) {
      this.until = 0;
      throw error;
    } finally {
      this.pending = undefined;
    }
  }
  async models(refresh = false) {
    if (this.pending || refresh || Date.now() >= this.until || !this.catalog.length)
      await this.snapshot();
    return this.catalog;
  }
  modelLimits(model: string) {
    return this.catalog.find((m) => m.id === model)?.limits ?? null;
  }
  async usageInfo() {
    return this.snapshot();
  }
  async openSession(model: string) {
    return this.open(model);
  }
}
export const qoderClient = new QoderClient();
export const qoderModels = (refresh = true) => qoderClient.models(refresh);
export async function inspectQoder() {
  try {
    return { models: await qoderClient.models() };
  } catch (error) {
    if (error instanceof BackendError && error.code === "qoder_login_required")
      return { models: [], loginRequired: true };
    throw error;
  }
}
export async function disposeQoderSessions() {
  await Promise.allSettled([...sessions].map((session) => session.close()));
}
