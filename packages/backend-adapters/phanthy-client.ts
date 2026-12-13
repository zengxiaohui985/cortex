import { createTokenProvider } from "./phanthywork/auth.mjs";
import {
  createDesktopGatewayFetch,
  LOGICAL_BASE_URL,
} from "./phanthywork/gateway.mjs";
import { loadModelCatalog, toOpenCodeModels } from "./phanthywork/catalog.mjs";
import { createChatHeadersHook } from "./phanthywork/headers.mjs";
import {
  createClientIdentityProvider,
  createClientIdentityFetch,
} from "./phanthywork/identity.mjs";
import { createDeviceHeader } from "./phanthywork/device.mjs";
import { BackendError } from "./error.ts";
import { emitErrorEvent } from "../core/error-log.ts";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";

function cancellable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let abort: () => void = () => {};
  const stopped = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  return Promise.race([work, stopped]).finally(() =>
    signal.removeEventListener("abort", abort),
  );
}

/** Latest owned plugin modules, vendored locally: no dependency on the plugin service. */
export class PhanthyClient {
  private getToken: any;
  private gateway: any;
  private identity: any;
  private fetchModel: any;
  private headersHook: any;
  private catalog: any[] = [];
  private until = 0;
  private pending?: Promise<any[]>;
  private catalogFetch: typeof fetch;
  private cachePath: string;
  constructor(options: any = {}) {
    this.cachePath =
      options.cachePath ?? resolve("data/phanthywork-models.json");
    const logger = { log() {} }; // Plugin diagnostics must not write Aether account data elsewhere.
    this.getToken =
      options.getToken ??
      createTokenProvider({
        fetchImpl: (input: any, init: any) =>
          fetch(input, {
            ...init,
            redirect: "error",
            signal: AbortSignal.timeout(10000),
          }),
      });
    this.gateway = options.gateway ?? createDesktopGatewayFetch({ logger });
    this.identity =
      options.identity ?? createClientIdentityProvider({ logger });
    this.fetchModel =
      options.fetchModel ??
      createClientIdentityFetch({
        gatewayFetch: this.gateway,
        identity: this.identity,
        buildDeviceHeader: createDeviceHeader,
        logger,
      });
    this.headersHook = createChatHeadersHook({
      getToken: this.getToken,
      logger,
    });
    this.catalogFetch =
      options.catalogFetch ??
      ((input, init) =>
        fetch(input, {
          ...init,
          redirect: "error",
          signal: AbortSignal.timeout(10000),
        }));
  }
  async models(refresh = false): Promise<any[]> {
    if (this.pending) return this.pending;
    if (!refresh && this.until > Date.now()) return this.catalog;
    this.pending = (async () => {
      try {
        // A closed desktop must fail before accessing credentials or contacting the catalog.
        await this.gateway.resolveGateway();
        const identity = await this.identity.refresh();
        const { catalog, source } = await loadModelCatalog({
          getValidToken: this.getToken,
          fetchImpl: this.catalogFetch,
          cachePath: this.cachePath,
          ...(identity.version ? { clientVersion: identity.version } : {}),
        });
        const converted = toOpenCodeModels(catalog);
        this.catalog = catalog.models.map((m: any) => {
          const c = converted[m.id];
          const positive = (v: any) =>
            Number.isSafeInteger(v) && v > 0 ? v : undefined;
          const context =
            positive(m.context_window) ??
            positive(m.limits?.context_window) ??
            positive(m.limits?.max_input_tokens);
          const output =
            positive(m.max_output_tokens) ??
            positive(m.limits?.max_output_tokens);
          return {
            id: m.id,
            name: c.name,
            inputModalities: c.modalities.input,
            reasoningEfforts: Object.values(c.variants ?? {}).map((v: any) => ({
              reasoningEffort: v.reasoningEffort,
            })),
            reasoning: c.reasoning === true,
            source:
              source === "remote" ? "client_catalog" : "client_catalog_cache",
            verification: "declared",
            // Do not inherit the plugin's guessed fallback context/output limits.
            ...(context && output
              ? {
                  limits: {
                    limit: { context, output },
                    publishedContext: context,
                    publishedSource:
                      "https://code.phanthy.com/api/phanthy_code/models",
                    runtimeSource: "PhanthyWork account model catalog",
                    verifiedAt: new Date().toISOString().slice(0, 10),
                  },
                }
              : {}),
          };
        });
        this.until = Date.now() + 60000;
        return this.catalog;
      } catch (err: any) {
        this.catalog = [];
        this.until = 0;
        const code = err?.cause?.code ?? err?.code;
        const status = err?.statusCode ?? err?.status;
        const reason =
          code === "PHANTHY_GATEWAY_UNAVAILABLE"
            ? "phanthy_desktop_unavailable"
            : status === 401 || status === 403
              ? "phanthy_auth_rejected"
              : err?.name === "TimeoutError" ||
                  err?.name === "AbortError" ||
                  code === "ETIMEDOUT"
                ? "phanthy_catalog_timeout"
                : "phanthy_catalog_unavailable";
        emitErrorEvent({
          event: "catalog_failed",
          backend: "phanthy-client",
          stage: "catalog_load",
          error_code: "phanthy_unavailable",
          error_reason: reason,
          upstream_status: Number.isFinite(status) ? status : undefined,
        });
        throw new BackendError(
          "phanthy_unavailable",
          "无法读取 PhanthyWork 模型列表，请确认官方客户端已启动并登录。",
          reason,
        );
      }
    })();
    try {
      return await this.pending;
    } finally {
      this.pending = undefined;
    }
  }
  modelLimits(model: string) {
    return this.catalog.find((m) => m.id === model)?.limits ?? null;
  }
  async chat(
    body: any,
    signal: AbortSignal,
    options: any = {},
  ): Promise<Response> {
    await this.gateway.resolveGateway(signal);
    signal.throwIfAborted();
    await cancellable(this.identity.refresh(), signal);
    signal.throwIfAborted();
    options.onStage?.("client_ready_ms");
    const output = {
      headers: {
        "content-type": "application/json",
        accept: "text/event-stream",
      } as Record<string, string>,
    };
    await cancellable(
      this.headersHook(
        {
          model: { providerID: "phanthy", id: body.model },
          sessionID: options.execution?.taskId || "cortex_" + randomUUID(),
        },
        output,
      ),
      signal,
    );
    signal.throwIfAborted();
    return this.fetchModel(LOGICAL_BASE_URL + "/chat/completions", {
      method: "POST",
      headers: output.headers,
      body: JSON.stringify(body),
      signal,
    });
  }
}
export const phanthyClient = new PhanthyClient();
export const phanthyModels = (refresh = true) => phanthyClient.models(refresh);
export const inspectPhanthy = async () => ({
  models: await phanthyClient.models(),
});
