/**
 * Trae 直连后端（`trae-direct-client`）：单账号、可选开启、带自动续期。
 *
 * 与现有 `trae-client`（官方 CLI app-server）并行存在，默认关闭：
 * - 必须显式设置 `CORTEX_TRAE_DIRECT=1` 才启用；
 * - 读取 Trae CN 客户端登录态（只读），用 `Cloud-IDE-JWT` 直连云端
 *   `POST https://trae-api-cn.mchost.guru/api/agent/v3/llm_utils_chat`；
 * - 若 `llm_utils_chat` 被端点级 `403 4011 access_rejected` 拒绝，自动回退到
 *   `POST /api/agent/v3/create_agent_task`（AES-256-GCM 加封 + 任务事件流），
 *   并在一小时内优先走 v3；
 * - token 临期/被拒时用 refresh token + 设备密钥自动续期；
 * - 走 Cortex 现有文本工具协议（与 `trae-client` 一致），不向调用方暴露本机工具。
 *
 * 已知边界（一期）：
 * - 只支持 Trae CN（国内版），单账号（跟随客户端当前登录账号）；
 * - 暂不支持图片/音频/视频附件（llm_utils_chat / agent v3 的图片形态未验证）；
 * - 原生工具调用不在 v3 路径声明（文本工具协议足够）；v3 事件里的意外 tool_call 忽略。
 */
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { BackendError } from "./error.ts";
import { GenerationDeadline } from "./deadline.ts";
import { SwrCache } from "../core/swr-cache.ts";
import { resourceLimits } from "../core/resource-limits.ts";
import {
  TraeDirectAuthManager,
  traeDirectAuthorized,
  resolveTraeDirectApp,
  type TraeDirectAuth,
} from "./trae-direct-auth.ts";
import {
  readTraeModelListFromDb,
  type TraeDirectModelEntry,
} from "./trae-direct-catalog.ts";
import {
  ReasoningGate,
  SoloParser,
  aggregateV3Usage,
  buildTraeDirectPayload,
  classifyTraeDirectHttpError,
  classifyTraeDirectSseError,
  isMeaningfulUsage,
  mergeSoloUsage,
  toCortexUsage,
  type SoloEvent,
  type SoloUsage,
} from "./trae-direct-protocol.ts";
import {
  TRAE_V3_PATH,
  V3ToSoloTranslator,
  buildTraeDirectV3Body,
  buildV3Headers,
  sealV3,
} from "./trae-direct-agent-v3.ts";

export type TraeDirectClientOptions = {
  auth?: TraeDirectAuthManager;
  fetchImpl?: typeof fetch;
  authorized?: () => boolean;
  now?: () => number;
};

const V3_PREFERRED_TTL_MS = 60 * 60_000;

function hex32(): string {
  return randomUUID().replaceAll("-", "");
}

function traceId(): string {
  return `00-${hex32()}-${hex32()}-01`;
}

export class TraeDirectClient {
  readonly auth: TraeDirectAuthManager;
  private fetchImpl: typeof fetch;
  private authorized: () => boolean;
  private now: () => number;
  private catalog: SwrCache<TraeDirectModelEntry[]>;
  /** 账号 → v3 优先到期时间（命中 4011 后 1 小时内直接走 v3）。 */
  private v3Preferred = new Map<string, number>();

  constructor(options: TraeDirectClientOptions = {}) {
    this.now = options.now ?? Date.now;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.authorized = options.authorized ?? (() => traeDirectAuthorized());
    this.auth = options.auth ?? new TraeDirectAuthManager();
    this.catalog = new SwrCache<TraeDirectModelEntry[]>({
      freshTtlMs: 60_000,
      staleTtlMs: 15 * 60_000,
      now: this.now,
    });
  }

  private assertAuthorized() {
    if (!this.authorized())
      throw new BackendError(
        "trae_unavailable",
        "Trae 直连尚未授权：在 .env 设置 CORTEX_TRAE_DIRECT=1 并重启 Cortex 后可用。",
        "trae_direct_unauthorized",
      );
  }

  private isV3Preferred(uid: string): boolean {
    const until = this.v3Preferred.get(uid);
    if (!until) return false;
    if (until <= this.now()) {
      this.v3Preferred.delete(uid);
      return false;
    }
    return true;
  }

  private rememberV3Preferred(uid: string) {
    this.v3Preferred.set(uid, this.now() + V3_PREFERRED_TTL_MS);
  }

  private forgetV3Preferred(uid: string) {
    this.v3Preferred.delete(uid);
  }

  /** 模型目录（来自客户端 state.vscdb；只读、SWR 缓存）。 */
  async models(refresh = false): Promise<TraeDirectModelEntry[]> {
    this.assertAuthorized();
    return this.catalog.get(
      async () => {
        const auth = await this.auth.currentAuth();
        const dbPath = join(
          auth.app.dataDir,
          "User",
          "globalStorage",
          "state.vscdb",
        );
        const entries = readTraeModelListFromDb(dbPath, auth.app.line);
        if (!entries.length)
          throw new BackendError(
            "trae_unavailable",
            "Trae CN 客户端模型清单不可用，请先打开并登录 Trae CN 客户端刷新模型列表。",
            "trae_direct_catalog_unavailable",
          );
        return entries;
      },
      { force: refresh, canServeStale: (value) => value.length > 0 },
    );
  }

  modelLimits(model: string) {
    return (this.catalog.peek() ?? []).find((m) => m.id === model)?.limits ?? null;
  }

  async entry(model: string): Promise<TraeDirectModelEntry | undefined> {
    return (await this.models()).find((m) => m.id === model);
  }

  private chatHeaders(
    auth: TraeDirectAuth,
    jwt: string,
    trace: string,
    requestId: string,
  ): Record<string, string> {
    const app = auth.app;
    return {
      "content-type": "application/json",
      accept: "text/event-stream",
      "accept-encoding": "identity",
      "user-agent": `Trae/${app.ideVersion}`,
      authorization: `Cloud-IDE-JWT ${jwt}`,
      "x-ide-token": jwt,
      "x-cloudide-token": jwt,
      "x-uid": auth.uid,
      "x-plugin-channel": "icube-ai",
      "x-app-id": "6eefa01c-1036-4c7e-9ca5-d891f63bfcd8",
      "x-app-version": "default",
      "x-app-version-code": app.ideVersionCode,
      "x-ide-version": app.ideVersion,
      "x-ide-version-code": app.ideVersionCode,
      "x-ide-version-type": "stable",
      "x-device-type": "windows",
      "x-device-brand": "CREFG-XX",
      "x-device-cpu": "Intel",
      "x-device-id": auth.deviceId,
      "x-machine-id": auth.machineId,
      "x-os-version": "Windows 11 Home China",
      "request-traffic-type": "prod",
      "package-type": "stable_cn",
      "x-lgw-req-sdk-type": "3",
      "x-lscbd-aid": "787976",
      "x-lscbd-platform": "windows",
      "x-ss-dp": "787976",
      "app-version": app.ideVersion,
      "x-custom-trace-id": trace.slice(0, 16),
      "x-flow-traceparent": `04-${trace.slice(3, 35)}-${hex32()}-01`,
      "x-tt-trace-id": trace,
      "x-request-id": requestId,
      "x-trae-request-id": requestId,
    };
  }

  /**
   * 执行一次直连模型调用。返回 `{ content, reasoning?, usage? }`，
   * 流式时通过 `options.onDelta / onReasoning / onUsage` 增量回调。
   */
  async complete(
    model: string,
    messages: any[],
    signal?: AbortSignal,
    options: any = {},
  ) {
    this.assertAuthorized();
    if (options.media?.length)
      throw new BackendError(
        "unsupported_media",
        "Trae 直连暂不支持音频、视频或 PDF 附件。",
        "trae_direct_media_unsupported",
      );
    if (options.images?.length)
      throw new BackendError(
        "unsupported_image",
        "Trae 直连暂未验证图片输入，请使用纯文本或改用官方 CLI 路由。",
        "trae_direct_image_unverified",
      );
    const entry = await this.entry(model);
    if (!entry)
      throw new BackendError(
        "model_unavailable",
        "所选模型不在 Trae CN 客户端当前模型清单中，请刷新目录后重试。",
        "trae_direct_model_missing",
      );
    const deadline = new GenerationDeadline();
    const controller = new AbortController();
    const linked = signal
      ? AbortSignal.any([signal, controller.signal])
      : controller.signal;
    linked.throwIfAborted();
    const watch = setInterval(() => {
      try {
        deadline.check("Trae 直连");
      } catch (error) {
        controller.abort(error);
      }
    }, 500);
    watch.unref?.();
    let activeReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const token = await this.auth.getToken();
      const auth = token.auth;
      let currentJwt = token.jwt;
      const payload = buildTraeDirectPayload({
        model,
        functionName: entry.traeDirect.function,
        messages,
        uid: auth.uid,
        deviceId: auth.deviceId,
        machineId: auth.machineId,
        sessionId: options.execution?.sessionId,
        effort: options.effort,
        declaredEfforts: entry.traeDirect.declaredEfforts,
        promptMaxTokens: entry.traeDirect.promptMaxTokens,
        isMaxMode: Boolean(
          entry.traeDirect.maxWindow &&
            entry.traeDirect.devWindow &&
            entry.traeDirect.maxWindow > entry.traeDirect.devWindow,
        ),
        ideVersion: auth.app.ideVersion,
        ideVersionCode: auth.app.ideVersionCode,
      });

      const withAuthRetry = async (
        send: (jwt: string) => Promise<Response>,
      ): Promise<Response> => {
        let response = await send(currentJwt);
        if (response.ok) return response;
        let bodyText = await response.text().catch(() => "");
        const sessionExpired =
          response.status === 403 &&
          !/access_rejected/i.test(bodyText) &&
          /(?:1001|20101)/.test(bodyText);
        if (response.status === 401 || sessionExpired) {
          // 登录态被上游拒绝：强制续期一次再试；续期失败会抛 login_required。
          currentJwt = (await this.auth.getToken({ force: true })).jwt;
          response = await send(currentJwt);
          if (response.ok) return response;
          bodyText = await response.text().catch(() => "");
        }
        throw classifyTraeDirectHttpError(response.status, bodyText);
      };

      let content = "";
      let reasoning = "";
      let usage: SoloUsage | null = null;
      let sawDone = false;
      let received = false;
      let v3UsageFrames: SoloUsage[] | null = null;
      const reasoningGate = new ReasoningGate();
      const consume = (event: SoloEvent) => {
        if (event.error) throw classifyTraeDirectSseError(event.error);
        if (event.usage) {
          if (v3UsageFrames) v3UsageFrames.push(event.usage);
          usage = mergeSoloUsage(usage, event.usage);
          if (isMeaningfulUsage(usage)) options.onUsage?.(toCortexUsage(usage));
        }
        if (
          event.bareDone ||
          event.event === "done" ||
          event.event === "turn_completion"
        ) {
          sawDone = true;
          return;
        }
        if (!event.response && !event.reasoning) return;
        received = true;
        if (event.response) {
          content += event.response;
          deadline.progress("body", event.response.length);
          options.onDelta?.(event.response);
        }
        const thinkDelta = reasoningGate.take(event.reasoning);
        if (thinkDelta) {
          reasoning += thinkDelta;
          deadline.progress("summary", thinkDelta.length);
          options.onReasoning?.(thinkDelta);
        }
      };

      const pump = async (
        response: Response,
        source: {
          feed(text: string): SoloEvent[];
          finish(): SoloEvent[];
        },
      ) => {
        if (!response.body)
          throw new BackendError(
            "upstream_unavailable",
            "Trae 直连响应体为空。",
            "trae_direct_empty_body",
          );
        activeReader = response.body.getReader();
        const decoder = new TextDecoder("utf-8");
        let bytes = 0;
        while (!sawDone) {
          const { done, value } = await activeReader.read();
          if (done) break;
          bytes += value.byteLength;
          if (bytes > resourceLimits.upstreamBytes)
            throw new BackendError(
              "upstream_too_large",
              "Trae 直连响应超过本机内存保护上限。",
              "output_size_limit",
            );
          for (const event of source.feed(decoder.decode(value, { stream: true })))
            consume(event);
        }
        if (!sawDone) {
          for (const event of source.feed(decoder.decode())) consume(event);
          for (const event of source.finish()) consume(event);
        }
        try {
          await activeReader.cancel();
        } catch {
          // ignore
        }
        try {
          activeReader.releaseLock();
        } catch {
          // ignore
        }
        activeReader = undefined;
        if (!sawDone)
          throw new BackendError(
            "upstream_unavailable",
            "Trae 上游连接在完成前中断（未收到 done 事件）。",
            "trae_stream_truncated",
          );
      };

      const runLlmChat = async () => {
        const response = await withAuthRetry(async (jwt) => {
          const trace = traceId();
          const requestId = `req_${hex32()}`;
          let headerTimer: ReturnType<typeof setTimeout> | undefined;
          headerTimer = setTimeout(
            () =>
              controller.abort(
                new BackendError(
                  "upstream_timeout",
                  "Trae 直连未在 90 秒内返回响应头。",
                  "trae_direct_header_timeout",
                ),
              ),
            90_000,
          );
          headerTimer.unref?.();
          try {
            return await this.fetchImpl(
              `${auth.app.agentHost}/api/agent/v3/llm_utils_chat`,
              {
                method: "POST",
                redirect: "error",
                headers: this.chatHeaders(auth, jwt, trace, requestId),
                body: JSON.stringify(payload),
                signal: linked,
              },
            );
          } finally {
            clearTimeout(headerTimer);
          }
        });
        await pump(response, new SoloParser());
      };

      const runV3 = async () => {
        let unsupported = false;
        const response = await withAuthRetry(async (jwt) => {
          const nowMs = this.now();
          const body = buildTraeDirectV3Body({
            messages,
            model,
            functionName: entry.traeDirect.function,
            conversationId: payload.conversation_id,
            effort: payload.model_info?.reasoning_effort_level,
            uid: auth.uid,
            deviceId: auth.deviceId,
            jwt,
            nowMs,
          });
          if (!body) {
            unsupported = true;
            throw new BackendError(
              "trae_unavailable",
              "当前请求不适用于 Trae agent v3 通道。",
              "trae_direct_v3_unsupported",
            );
          }
          const sealed = sealV3(
            JSON.stringify(body),
            Math.floor(nowMs / 1000),
          );
          const headers = buildV3Headers({
            jwt,
            uid: auth.uid,
            deviceId: auth.deviceId,
            machineId: auth.machineId,
            sealed,
            nowMs,
          });
          let headerTimer: ReturnType<typeof setTimeout> | undefined;
          headerTimer = setTimeout(
            () =>
              controller.abort(
                new BackendError(
                  "upstream_timeout",
                  "Trae 直连（agent v3）未在 90 秒内返回响应头。",
                  "trae_direct_header_timeout",
                ),
              ),
            90_000,
          );
          headerTimer.unref?.();
          try {
            return await this.fetchImpl(
              `${auth.app.agentHost}${TRAE_V3_PATH}`,
              {
                method: "POST",
                redirect: "error",
                headers,
                body: sealed.body,
                signal: linked,
              },
            );
          } finally {
            clearTimeout(headerTimer);
          }
        });
        if (unsupported) return;
        v3UsageFrames = [];
        try {
          await pump(response, new V3ToSoloTranslator());
        } finally {
          const aggregated = aggregateV3Usage(v3UsageFrames ?? []);
          v3UsageFrames = null;
          if (aggregated && isMeaningfulUsage(aggregated)) {
            usage = aggregated;
            options.onUsage?.(toCortexUsage(aggregated));
          }
        }
        if (!content && !reasoning)
          throw new BackendError(
            "upstream_unavailable",
            "Trae agent 任务未返回任何内容。",
            "trae_direct_empty_answer",
          );
      };

      const finish = () => {
        const cortexUsage =
          usage && isMeaningfulUsage(usage) ? toCortexUsage(usage) : undefined;
        return {
          content,
          ...(reasoning ? { reasoning } : {}),
          ...(cortexUsage ? { usage: cortexUsage } : {}),
        };
      };

      const emittedAny = () => received || content.length > 0 || reasoning.length > 0;
      if (this.isV3Preferred(auth.uid)) {
        try {
          await runV3();
          return finish();
        } catch (error) {
          if (
            error instanceof BackendError &&
            error.reason === "trae_direct_v3_unsupported"
          ) {
            // 回落 llm_utils_chat
          } else if (
            error instanceof BackendError &&
            error.reason === "trae_direct_access_rejected" &&
            !emittedAny()
          ) {
            this.forgetV3Preferred(auth.uid);
          } else {
            throw error;
          }
        }
      }
      try {
        await runLlmChat();
        return finish();
      } catch (error) {
        if (
          error instanceof BackendError &&
          error.reason === "trae_direct_access_rejected" &&
          !emittedAny()
        ) {
          // 端点级拒绝（且尚未输出任何内容）：改走 agent v3，并在 1 小时内记住偏好。
          await runV3();
          this.rememberV3Preferred(auth.uid);
          return finish();
        }
        throw error;
      }
    } catch (error) {
      if (
        controller.signal.aborted &&
        controller.signal.reason instanceof BackendError
      )
        throw controller.signal.reason;
      if (signal?.aborted) throw signal.reason ?? error;
      if (error instanceof BackendError) throw error;
      throw new BackendError(
        "upstream_unavailable",
        "Trae 直连请求失败，请检查网络连接后重试。",
        "trae_direct_connection_failed",
      );
    } finally {
      clearInterval(watch);
      try {
        await activeReader?.cancel();
      } catch {
        // ignore
      }
      try {
        activeReader?.releaseLock();
      } catch {
        // ignore
      }
    }
  }
}

export class TraeDirectAdapter {
  readonly id = "trae-direct-client";
  /** 图片输入在 llm_utils_chat / agent v3 上未验证，一期显式声明不支持。 */
  readonly supportsImages = false;
  readonly supportsReasoningSummary = true;
  private client: TraeDirectClient;

  constructor(options: TraeDirectClientOptions = {}) {
    this.client = new TraeDirectClient(options);
  }

  modelLimits(model: string) {
    return this.client.modelLimits(model);
  }

  async complete(
    model: string,
    messages: any[],
    signal?: AbortSignal,
    options: any = {},
  ) {
    return this.client.complete(model, messages, signal, options);
  }

  async dispose() {}
}

export const traeDirectClient = new TraeDirectClient();

export const traeDirectModels = (refresh = false) =>
  traeDirectClient.models(refresh);

/** 就绪检查探针：只读登录态与客户端模型清单，不发起推理。 */
export async function inspectTraeDirect(refresh = false) {
  return { models: await traeDirectClient.models(refresh) };
}

/** 管理台「渠道管理」展示用：安装/授权/模型数量（不返回任何凭据）。 */
export async function traeDirectStatus() {
  const authorized = traeDirectAuthorized();
  let app = null as Awaited<ReturnType<typeof resolveTraeDirectApp>> | null;
  let error: string | null = null;
  try {
    app = await resolveTraeDirectApp();
  } catch {
    app = null;
  }
  let modelCount = 0;
  if (authorized && app) {
    try {
      modelCount = (await traeDirectClient.models()).length;
    } catch (err) {
      error =
        err instanceof BackendError ? err.reason ?? err.code : "unavailable";
    }
  }
  return {
    installed: Boolean(app),
    authorized,
    modelCount,
    error,
    appVersion: app?.appVersion ?? null,
    line: app?.line ?? null,
  };
}
