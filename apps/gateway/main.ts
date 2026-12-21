import { handleAdminApi } from "./admin-api.ts";
import { handleChatCompletions } from "./chat-pipeline.ts";
import { handleBridgedProtocol } from "./protocol-bridge.ts";
import {
  sameKey,
  loopback,
  json,
  body,
  upsertEnvFileVar,
  sendGatewayError,
  rotateLogFile,
} from "./http-utils.ts";
export { rotateLogFile };
import { CheckinService } from "../../packages/core/checkin.ts";
import { checkinDrivers } from "../../packages/backend-adapters/checkin.ts";
import { MiniMaxAdapter } from "../../packages/backend-adapters/minimax.ts";
import {
  miniMaxModels,
  miniMaxClient,
} from "../../packages/backend-adapters/minimax-client.ts";
import { LobsterAIAdapter } from "../../packages/backend-adapters/lobsterai.ts";
import { lobsterAIModels } from "../../packages/backend-adapters/lobsterai-client.ts";
import { DoubaoAdapter } from "../../packages/backend-adapters/doubao.ts";
import { doubaoModels } from "../../packages/backend-adapters/doubao-client.ts";
import { QoderAdapter } from "../../packages/backend-adapters/qoder.ts";
import {
  qoderModels,
  disposeQoderSessions,
} from "../../packages/backend-adapters/qoder-client.ts";
import { TraeAdapter } from "../../packages/backend-adapters/trae.ts";
import {
  traeModels,
  sharedTraeServer,
} from "../../packages/backend-adapters/trae-client.ts";
import { WorkBuddyAdapter } from "../../packages/backend-adapters/workbuddy.ts";
import {
  codeBuddyIntlClient,
  workBuddyClient,
  disposeWorkBuddyRuntimes,
} from "../../packages/backend-adapters/workbuddy-client.ts";
import {
  executionBackendLimits,
  executionPolicies,
} from "../../packages/core/execution-policy.ts";
import { schedulingIdentity } from "../../packages/core/workloads.ts";
import { resourcePolicy } from "../../packages/core/resource-limits.ts";
import { requestTimeoutMs } from "../../packages/backend-adapters/deadline.ts";
import { ReadinessService } from "../../packages/core/readiness.ts";
import { QuotaService } from "../../packages/core/quota.ts";
import { RoutingPool } from "../../packages/core/routing-pool.ts";
import { ConversationTracker } from "../../packages/core/conversation-tracker.ts";
import {
  readCodexQuota,
  readAntigravityQuota,
  readPhanthyCredits,
  readWorkBuddyCredits,
  readCodeBuddyIntlCredits,
  readTraeQuota,
  readQoderQuota,
  readMiniMaxQuota,
  readLobsterAIQuota,
} from "../../packages/backend-adapters/quota.ts";
import { releaseVerification } from "../../packages/core/release.ts";
import { aliasModelLimits } from "../../packages/core/model-limits.ts";
import { KeyRegistry } from "../../packages/core/key-registry.ts";
import { ProgressRegistry } from "../../packages/core/progress.ts";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { SwrCache } from "../../packages/core/swr-cache.ts";
import {
  AntigravityAdapter,
  antigravityModels,
  BackendError,
} from "../../packages/backend-adapters/antigravity.ts";
import {
  CodexAdapter,
  codexModels,
  sharedCodexServer,
} from "../../packages/backend-adapters/codex.ts";
import { ToolLedger, Scheduler } from "../../packages/core/runtime.ts";
import {
  ConfigStore,
  DEFAULT_MODEL_LIMITS,
  type ProviderConfig,
} from "../../packages/core/config.ts";
import { RequestStore } from "../../packages/core/store.ts";
import { InferenceKeys } from "../../packages/core/keys.ts";
import { applyClientOverrides } from "../../packages/core/locator.ts";
import { OpenAICompatibleAdapter } from "../../packages/backend-adapters/openai-compatible.ts";
import {
  createPhanthyBackend,
} from "../../packages/backend-adapters/phanthy.ts";
const defaultAdapters: Record<string, any> = {
  "minimax-client": new MiniMaxAdapter(),
  "codex-client": new CodexAdapter(undefined, {
    server: sharedCodexServer,
    reuseThreads: true,
  }),
  "antigravity-client": new AntigravityAdapter({}, { reuseSessions: true }),
  "workbuddy-client": new WorkBuddyAdapter(undefined, { reuseSessions: true }),
  "codebuddy-intl-client": new WorkBuddyAdapter(undefined, {
    reuseSessions: true,
    region: "intl",
  }),
  "trae-client": new TraeAdapter(),
  "qoder-client": new QoderAdapter(),
  "lobsterai-client": new LobsterAIAdapter(),
  "doubao-client": new DoubaoAdapter(),
};
export function createGateway(
  configuration: any,
  key: string,
  options: any = {},
) {
  if (!key || key.length < 24)
    throw new Error("GATEWAY_API_KEY must contain at least 24 characters");
  if (options.adminKey && options.adminKey.length < 24)
    throw new Error("Management key must contain at least 24 characters");
  if (options.adminKey && options.adminKey === key)
    throw new Error("Management and inference keys must differ");
  const configs =
    options.configStore ?? new ConfigStore(configuration, options.configPath);
  const store = options.store ?? new RequestStore();
  const adapters: Record<string, any> = {
    ...(options.adapters ?? defaultAdapters),
  };
  const selectedEngine = () => configs.value.clients?.["phanthy-client"]?.engine ?? "codex";
  let phanthy = createPhanthyBackend(selectedEngine());
  if (!options.adapters) adapters["phanthy-client"] = phanthy.adapter;
  const newCatalogCache = () => new SwrCache<Record<string, any>>({
    freshTtlMs: 60_000,
    staleTtlMs: 5 * 60_000,
  });
  let catalogSwr = newCatalogCache();
  const syncPhanthy = () => {
    const engine = selectedEngine();
    if (engine === phanthy.engine) {
      phanthy.client.invalidate();
      catalogSwr.invalidate();
      return;
    }
    phanthy.adapter.retire();
    phanthy = createPhanthyBackend(engine);
    adapters["phanthy-client"] = phanthy.adapter;
    catalogSwr = newCatalogCache();
  };
  const loadCatalogSnapshot = (force = false) =>
    catalogSwr.get(
      async () => {
        const providerEntries = Object.entries(
          (configs.value.providers ?? {}) as Record<string, ProviderConfig>,
        );
        const results = await Promise.allSettled([
          codexModels(),
          antigravityModels(undefined, force),
          phanthy.client.models(force),
          workBuddyClient.adminModels(force),
          codeBuddyIntlClient.adminModels(force),
          traeModels(force),
          qoderModels(force),
          miniMaxModels(force),
          lobsterAIModels(force),
          doubaoModels(),
          ...providerEntries.map(([pid, p]) => {
            const adapter = adapters[`openai:${pid}`];
            if (!p.enabled || !adapter?.listModels) return Promise.resolve([]);
            return adapter.listModels();
          }),
        ]);
        const keys = [
          "codex-client",
          "antigravity-client",
          "phanthy-client",
          "workbuddy-client",
          "codebuddy-intl-client",
          "trae-client",
          "qoder-client",
          "minimax-client",
          "lobsterai-client",
          "doubao-client",
          ...providerEntries.map(([pid]) => `openai:${pid}`),
        ];
        return Object.fromEntries(
          keys.map((name, i) => [
            name,
            results[i].status === "fulfilled"
              ? { models: (results[i] as any).value }
              : {
                  models: [],
                  error:
                    (results[i] as any).reason?.code ?? "backend_unavailable",
                },
          ]),
        );
      },
      { force },
    );
  const syncProviderAdapters = () => {
    catalogSwr.invalidate();
    const providers: Record<string, ProviderConfig> =
      configs.value.providers ?? {};
    for (const key of Object.keys(adapters)) {
      if (
        key.startsWith("openai:") &&
        !(options.adapters && Object.hasOwn(options.adapters, key))
      ) {
        delete adapters[key];
      }
    }
    for (const [pid, provider] of Object.entries(providers)) {
      const adapterId = `openai:${pid}`;
      if (options.adapters && Object.hasOwn(options.adapters, adapterId)) {
        continue;
      }
      adapters[adapterId] = new OpenAICompatibleAdapter({
        id: pid,
        provider,
        fetchImpl: options.providerFetch,
      });
    }
  };
  syncProviderAdapters();
  if (!options.adapters && configs.value.clients) {
    applyClientOverrides(configs.value.clients);
  }
  const upsertEnvVar = (varName: string, value: string) =>
    upsertEnvFileVar(options.keyEnvPath, varName, value);
  const serializeProviders = () => {
    const providers: Record<string, ProviderConfig> =
      configs.value.providers ?? {};
    return Object.entries(providers).map(([id, p]) => {
      const val = p.apiKeyEnv ? process.env[p.apiKeyEnv]?.trim() : "";
      const models = Array.isArray(p.models)
        ? p.models
        : p.defaultModel
          ? [p.defaultModel]
          : [];
      return {
        id,
        adapter: `openai:${id}`,
        name: p.name,
        baseUrl: p.baseUrl,
        enabled: p.enabled,
        apiKeyEnv: p.apiKeyEnv || "",
        defaultModel: p.defaultModel || models[0] || "",
        models,
        hasApiKey: Boolean(val),
        apiKeyPreview: val ? "••••" + val.slice(-4) : null,
      };
    });
  };
  const readiness =
    options.readiness ??
    (!options.adapters ? new ReadinessService({
      useSharedPool: true,
      phanthyProbe: async (refresh = false) => ({ models: await phanthy.client.models(refresh) }),
    }) : null);
  // Read-only inspection: startup never performs model inference or changes login.
  if (options.reportStartup && readiness) void (readiness as ReadinessService)
    .report(configs.value.aliases)
    .then((report) =>
      console.log(
        "Startup checks: " +
          (report.ready ? "ready" : "needs attention") +
          "; no inference performed" +
          [...new Set(report.mappings.filter(m => !m.ready).map(m =>
            " [" + m.backend + ": " + m.code + "]"
          ))].join(""),
      ),
    )
    .catch(() =>
      console.log("Startup checks unavailable; see local management page"),
    );
  const quotas =
    options.quotas ??
    new QuotaService(
      options.adapters
        ? {}
        : {
            "codex-client": readCodexQuota,
            "antigravity-client": readAntigravityQuota,
            "phanthy-client": readPhanthyCredits,
            "workbuddy-client": readWorkBuddyCredits,
            "codebuddy-intl-client": readCodeBuddyIntlCredits,
            "trae-client": readTraeQuota,
            "qoder-client": readQoderQuota,
            "minimax-client": readMiniMaxQuota,
            "lobsterai-client": readLobsterAIQuota,
          },
    );
  const checkins =
    options.checkins ??
    new CheckinService(
      store.db,
      options.checkinDrivers ?? (options.adapters ? {} : checkinDrivers),
      Date.now,
      (backend) => {
        quotas.invalidate?.(backend);
      },
    );
  const routingPool: RoutingPool = options.routingPool ?? new RoutingPool({ db: store.db });
  const conversations: ConversationTracker =
    options.conversationTracker ?? new ConversationTracker();
  const projectRoot = fileURLToPath(new URL("../../", import.meta.url));
  let verification =
    options.verification ??
    releaseVerification(
      projectRoot,
      options.releaseReportPath ?? "data/release-verification.json",
    );
  // Short-lived browser session is bootstrapped only from the loopback page.
  // It is independent of both persistent inference and admin keys.
  const adminSession = randomBytes(32).toString("hex");
  const inferenceKeys =
    options.inferenceKeys ?? new InferenceKeys(key, options.keyEnvPath);
  const keyRegistry =
    options.keyRegistry ?? new KeyRegistry(inferenceKeys, store.db);
  const ledger = new ToolLedger(store.db);
  const progress = new ProgressRegistry();
  const requestBudgetMs = options.requestTimeoutMs ?? requestTimeoutMs;
  if (
    !Number.isSafeInteger(requestBudgetMs) ||
    requestBudgetMs < 1 ||
    requestBudgetMs > requestTimeoutMs
  )
    throw new Error("Invalid local request deadline");
  const concurrency = configuration.maxConcurrency ?? null;
  const scheduler = new Scheduler(concurrency, 24, {
    backendLimits: executionBackendLimits(),
    queueTimeoutMs: 120000,
  });
  const taskSalt = randomBytes(32);
  const configSnapshot = () => {
    const snapshot = configs.snapshot();
    const dynamicLimits = Object.fromEntries(
      Object.entries(snapshot.config.aliases).flatMap(
        ([alias, route]: [string, any]) => {
          const limits = adapters[route.adapter]?.modelLimits?.(route.model);
          return limits ? [[alias, limits]] : [];
        },
      ),
    );
    const customLimits = Object.fromEntries(
      Object.entries(snapshot.config.aliases).flatMap(
        ([alias, route]: [string, any]) => {
          if (
            route?.limits &&
            Number.isSafeInteger(route.limits.context) &&
            Number.isSafeInteger(route.limits.output)
          ) {
            return [
              [
                alias,
                {
                  limit: {
                    context: route.limits.context,
                    output: route.limits.output,
                  },
                  publishedContext: route.limits.context,
                  publishedSource: "",
                  runtimeSource: "Configured in Cortex model settings",
                  verifiedAt: "",
                },
              ],
            ];
          }
          return [];
        },
      ),
    );
    return {
      ...snapshot,
      modelLimits: {
        ...aliasModelLimits(snapshot.config.aliases),
        ...dynamicLimits,
        ...customLimits,
      },
      resourcePolicy,
      executionPolicies,
    };
  };
  const server = createServer(async (req, res) => {
    const id = "chatcmpl-" + randomUUID(),
      started = Date.now();
    try {
      let url: URL;
      try {
        url = new URL(req.url ?? "/", "http://localhost");
      } catch {
        throw new BackendError("invalid_request", "Malformed request URL");
      }
      if (url.pathname.startsWith("/v1/"))
        res.setHeader("x-cortex-request-id", id);
      if (req.method === "GET" && url.pathname === "/healthz")
        return json(res, 200, { status: "ok", version: "0.5.44" });
      if (
        url.pathname === "/admin" ||
        url.pathname === "/admin/" ||
        url.pathname === "/admin/style.css" ||
        url.pathname === "/admin/logo-light.png" ||
        url.pathname === "/admin/logo-dark.png" ||
        url.pathname.startsWith("/admin/api/")
      ) {
        const host = req.headers.host?.match(
          /^(localhost|127\.0\.0\.1|\[::1\])(?::([0-9]{1,5}))?$/i,
        );
        const address = server.address();
        const port =
          address && typeof address === "object" ? address.port : null;
        if (!loopback(req) || !host || Number(host[2] ?? 80) !== port)
          return json(res, 403, { error: { code: "local_admin_only" } });
      }
      if (url.pathname === "/admin/style.css") {
        if (!loopback(req))
          return json(res, 403, { error: { code: "local_admin_only" } });
        if (req.method !== "GET")
          return json(res, 405, { error: { code: "method_not_allowed" } });
        const css = await readFile(
          new URL("../admin/style.css", import.meta.url),
          "utf8",
        );
        res.writeHead(200, {
          "content-type": "text/css; charset=utf-8",
          "cache-control": "public, max-age=300",
        });
        return res.end(css);
      }
      if (
        url.pathname === "/admin/logo-light.png" ||
        url.pathname === "/admin/logo-dark.png"
      ) {
        if (!loopback(req))
          return json(res, 403, { error: { code: "local_admin_only" } });
        if (req.method !== "GET")
          return json(res, 405, { error: { code: "method_not_allowed" } });
        const file =
          url.pathname === "/admin/logo-dark.png"
            ? "../admin/logo-dark.png"
            : "../admin/logo-light.png";
        const png = await readFile(new URL(file, import.meta.url));
        res.writeHead(200, {
          "content-type": "image/png",
          "cache-control": "public, max-age=86400",
        });
        return res.end(png);
      }
      if (url.pathname === "/admin" || url.pathname === "/admin/") {
        if (!loopback(req))
          return json(res, 403, { error: { code: "local_admin_only" } });
        if (req.method !== "GET")
          return json(res, 405, { error: { code: "method_not_allowed" } });
        const html = (
          await readFile(
            new URL("../admin/index.html", import.meta.url),
            "utf8",
          )
        ).replace("__GATEWAY_ADMIN_SESSION__", adminSession);
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "content-security-policy":
            "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'",
        });
        return res.end(html);
      }
      if (url.pathname.startsWith("/admin/api/")) {
        return await handleAdminApi(req, res, url, {
          server,
          configuration,
          options,
          projectRoot,
          adminSession,
          configs,
          store,
          scheduler,
          concurrency,
          requestBudgetMs,
          readiness,
          quotas,
          checkins,
          routingPool,
          inferenceKeys,
          keyRegistry,
          getVerification: (refresh: boolean) => {
            if (refresh) {
              verification = releaseVerification(
                projectRoot,
                options.releaseReportPath ?? "data/release-verification.json",
              );
            }
            return verification;
          },
          configSnapshot,
          serializeProviders,
          syncProviderAdapters,
          syncPhanthy,
          upsertEnvVar,
          loadCatalogSnapshot,
          loopback,
          sameKey,
          json,
          body,
        });
      }
      const authHeader =
        req.headers.authorization ??
        (typeof req.headers["x-api-key"] === "string"
          ? `Bearer ${req.headers["x-api-key"]}`
          : undefined);
      const requestKey = keyRegistry.authenticate(authHeader);
      if (!requestKey)
        return json(res, 401, {
          error: { code: "unauthorized", message: "Invalid gateway key" },
        });
      const authenticatedOwner = requestKey.owner;
      const execution = schedulingIdentity(
        req.headers,
        authenticatedOwner,
        id,
        taskSalt,
      );
      const config = configs.snapshot().config;
      if (req.method === "GET" && url.pathname.startsWith("/v1/progress/")) {
        const value = progress.get(
          authenticatedOwner,
          url.pathname.slice("/v1/progress/".length),
        );
        return json(
          res,
          value ? 200 : 404,
          value ?? { error: { code: "progress_not_found" } },
        );
      }
      if (req.method === "GET" && url.pathname === "/v1/models")
        return json(res, 200, {
          object: "list",
          data: Object.entries(config.aliases)
            .filter(([, r]: any) => r.enabled)
            .map(([name, r]: any) => {
              const lim = r.limits ?? DEFAULT_MODEL_LIMITS;
              return {
                id: name,
                object: "model",
                owned_by: "cortex",
                context_length: lim.context,
                max_output_tokens: lim.output,
                capabilities: {
                  text: true,
                  image_input:
                    !!r.capabilities?.images &&
                    adapters[r.adapter]?.supportsImages !== false,
                  reasoning_summary:
                    r.capabilities?.reasoning !== false &&
                    adapters[r.adapter]?.supportsReasoningSummary !== false,
                  client_tools: !!r.capabilities?.tools,
                  tool_call_mode: r.capabilities?.tools
                    ? adapters[r.adapter]?.toolCallMode === "native"
                      ? "native"
                      : "text_protocol"
                    : "none",
                },
              };
            }),
        });
      const pipelineDeps = {
        id,
        started,
        config,
        requestKey,
        authenticatedOwner,
        execution,
        adapters,
        store,
        ledger,
        scheduler,
        progress,
        readiness,
        quotas,
        routingPool,
        conversations,
        requestBudgetMs,
      };
      if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
        return await handleChatCompletions(req, res, pipelineDeps);
      }
      if (req.method === "POST" && url.pathname === "/v1/messages") {
        return await handleBridgedProtocol(req, res, "anthropic", pipelineDeps);
      }
      if (req.method === "POST" && url.pathname === "/v1/responses") {
        return await handleBridgedProtocol(
          req,
          res,
          "openai-responses",
          pipelineDeps,
        );
      }
      return json(res, 404, { error: { code: "not_found" } });
    } catch (error) {
      sendGatewayError(res, id, error);
    }
  });
  server.requestTimeout = 30000;
  server.headersTimeout = 10000;
  server.on("listening", () => {
    checkins.start();
  });
  server.on("close", () => {
    phanthy.adapter.retire();
    checkins.stop();
    if (!options.store) store.close();
  });
  return server;
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await rotateLogFile(process.env.GATEWAY_LOG || "data/service.log");
  const path = process.env.GATEWAY_CONFIG || "config.example.json";
  const config = JSON.parse(await readFile(path, "utf8"));
  const store = new RequestStore(
    process.env.GATEWAY_DB || "data/gateway.sqlite",
  );
  const server = createGateway(config, process.env.GATEWAY_API_KEY || "", {
    store,
    adminKey: process.env.GATEWAY_ADMIN_KEY,
    configPath: path,
    keyEnvPath: ".env",
    reportStartup: true,
  });
  server.listen(config.port, config.host || "127.0.0.1", () =>
    console.log(
      `Cortex v0.5.44 — 多端归一，智路由你 (:${config.port}; http://127.0.0.1:${config.port}/admin)`,
    ),
  );
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.on(signal, () => {
      void disposeWorkBuddyRuntimes();
      void sharedTraeServer.dispose();
      void disposeQoderSessions();
      void miniMaxClient.dispose();
      (defaultAdapters["minimax-client"] as MiniMaxAdapter).dispose();
      void (defaultAdapters["antigravity-client"] as AntigravityAdapter).dispose();
      void (defaultAdapters["doubao-client"] as DoubaoAdapter).dispose();
      server.close(() => {
        store.close();
      });
      setTimeout(() => process.exit(0), 5000).unref();
    });
}
