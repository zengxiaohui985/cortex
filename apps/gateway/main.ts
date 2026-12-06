import { handleAdminApi } from "./admin-api.ts";
import { CheckinService } from "../../packages/core/checkin.ts";
import { checkinDrivers } from "../../packages/backend-adapters/checkin.ts";
import { MiniMaxAdapter } from "../../packages/backend-adapters/minimax.ts";
import {
  miniMaxModels,
  miniMaxClient,
} from "../../packages/backend-adapters/minimax-client.ts";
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
  workBuddyModels,
  disposeWorkBuddyRuntimes,
} from "../../packages/backend-adapters/workbuddy-client.ts";
import {
  toolJsonDiagnosticKeys,
  toolJsonCorrectionHint,
} from "../../packages/core/tool-json.ts";
import {
  executionBackendLimits,
  executionPolicies,
} from "../../packages/core/execution-policy.ts";
import { schedulingIdentity } from "../../packages/core/workloads.ts";
import { codexDiagnosticKeys } from "../../packages/backend-adapters/codex-diagnostics.ts";
import {
  resourceLimits,
  resourcePolicy,
} from "../../packages/core/resource-limits.ts";
import { requestTimeoutMs } from "../../packages/backend-adapters/deadline.ts";
import { SseWriter } from "../../packages/core/sse-writer.ts";
import { ReadinessService } from "../../packages/core/readiness.ts";
import { QuotaService } from "../../packages/core/quota.ts";
import {
  RoutingPool,
  isFailoverEligibleError,
} from "../../packages/core/routing-pool.ts";
import {
  readCodexQuota,
  readAntigravityQuota,
  readPhanthyCredits,
  readWorkBuddyCredits,
  readTraeQuota,
  readQoderQuota,
  readMiniMaxQuota,
} from "../../packages/backend-adapters/quota.ts";
import { failureAdvice } from "../../packages/core/failure-advice.ts";
import { releaseVerification } from "../../packages/core/release.ts";
import {
  normalizeUsage,
  openAIUsage,
  sumKnownUsage,
  type TokenUsage,
} from "../../packages/core/usage.ts";
import { setTimeout as delay } from "node:timers/promises";
import { aliasModelLimits } from "../../packages/core/model-limits.ts";
import {
  KeyRegistry,
  type KeyIdentity,
} from "../../packages/core/key-registry.ts";
import { ProgressRegistry } from "../../packages/core/progress.ts";
import {
  compatibilityFields,
  negotiateParameters,
} from "../../packages/core/parameters.ts";
import {
  createServer,
  type ServerResponse,
  type IncomingMessage,
} from "node:http";
import { readFile, writeFile, stat, rename, unlink } from "node:fs/promises";
import { networkInterfaces } from "node:os";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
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
import { PhanthyAdapter } from "../../packages/backend-adapters/phanthy.ts";
import { phanthyModels } from "../../packages/backend-adapters/phanthy-client.ts";
import {
  normalizeMessages,
  nativeToolResult,
  DelimitedTextStream,
  requestProfile,
  compileTools,
  toolProtocol,
  digest,
  fail,
} from "../../packages/core/protocol.ts";
import { ToolLedger, Scheduler } from "../../packages/core/runtime.ts";
import {
  ConfigStore,
  type ProviderConfig,
} from "../../packages/core/config.ts";
import { RequestStore } from "../../packages/core/store.ts";
import { InferenceKeys } from "../../packages/core/keys.ts";
import {
  locateClients,
  applyClientOverrides,
} from "../../packages/core/locator.ts";
import { OpenAICompatibleAdapter } from "../../packages/backend-adapters/openai-compatible.ts";
const defaultAdapters: Record<string, any> = {
  "minimax-client": new MiniMaxAdapter(),
  "codex-client": new CodexAdapter(undefined, {
    server: sharedCodexServer,
    reuseThreads: true,
  }),
  "antigravity-client": new AntigravityAdapter({ reuseCascades: true }),
  "phanthy-client": new PhanthyAdapter(),
  "workbuddy-client": new WorkBuddyAdapter(undefined, { reuseSessions: true }),
  "trae-client": new TraeAdapter(),
  "qoder-client": new QoderAdapter(),
};
const sameKey = (given: string, expected: string) => {
  const a = Buffer.from(given),
    b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
};
const loopback = (req: IncomingMessage) =>
  ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(
    req.socket.remoteAddress ?? "",
  );
function json(res: ServerResponse, status: number, value: any) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(value));
}
async function body(req: IncomingMessage, onSize?: (size: number) => void) {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    onSize?.(size);
    if (size > resourceLimits.requestBytes) {
      req.resume();
      fail(
        "request_too_large",
        `Request body exceeds the local ${resourceLimits.requestBytes / 1048576} MiB memory protection limit; reduce attachments or adjust GATEWAY_REQUEST_LIMIT_MIB`,
        "request_body_size_limit",
      );
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    fail("invalid_request", "Invalid JSON");
  }
}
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
  let catalogCache: { at: number; data: Record<string, any> } | null = null;
  let catalogInFlight: Promise<Record<string, any>> | null = null;
  const loadCatalogSnapshot = (force = false) => {
    const now = Date.now();
    if (!force && catalogCache && now - catalogCache.at < 60_000) {
      return Promise.resolve(catalogCache.data);
    }
    if (catalogInFlight) return catalogInFlight;
    const providerEntries = Object.entries(
      (configs.value.providers ?? {}) as Record<string, ProviderConfig>,
    );
    const work = Promise.allSettled([
      codexModels(),
      antigravityModels(undefined, true),
      phanthyModels(),
      workBuddyModels(),
      traeModels(),
      qoderModels(),
      miniMaxModels(),
      ...providerEntries.map(([pid, p]) => {
        const adapter = adapters[`openai:${pid}`];
        if (!p.enabled || !adapter?.listModels) return Promise.resolve([]);
        return adapter.listModels();
      }),
    ]).then((results) => {
      const keys = [
        "codex-client",
        "antigravity-client",
        "phanthy-client",
        "workbuddy-client",
        "trae-client",
        "qoder-client",
        "minimax-client",
        ...providerEntries.map(([pid]) => `openai:${pid}`),
      ];
      const data = Object.fromEntries(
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
      catalogCache = { at: Date.now(), data };
      return data;
    });
    catalogInFlight = work.finally(() => {
      if (catalogInFlight === work) catalogInFlight = null;
    });
    if (!force && catalogCache) return Promise.resolve(catalogCache.data);
    return catalogInFlight;
  };
  const syncProviderAdapters = () => {
    catalogCache = null;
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
  const upsertEnvVar = async (varName: string, value: string) => {
    if (!/^[A-Z0-9_]{2,80}$/.test(varName))
      fail("invalid_config", "Invalid environment variable name");
    if (value.includes("\n") || value.includes("\r"))
      fail("invalid_config", "API key cannot contain newlines");
    if (options.keyEnvPath) {
      let existing = "";
      try {
        existing = await readFile(options.keyEnvPath, "utf8");
      } catch {}
      const lines = existing ? existing.split(/\r?\n/) : [];
      const prefix = `${varName}=`;
      const idx = lines.findIndex((l) => l.startsWith(prefix));
      if (value) {
        if (idx >= 0) lines[idx] = `${prefix}${value}`;
        else {
          if (lines.length && lines[lines.length - 1] === "") {
            lines.splice(lines.length - 1, 0, `${prefix}${value}`);
          } else {
            lines.push(`${prefix}${value}`);
          }
        }
      } else if (idx >= 0) {
        lines.splice(idx, 1);
      }
      const temp = `${options.keyEnvPath}.${randomUUID()}.tmp`;
      try {
        await writeFile(
          temp,
          lines.join("\n") + (lines.at(-1) === "" ? "" : "\n"),
          {
            mode: 0o600,
            flag: "wx",
          },
        );
        await rename(temp, options.keyEnvPath);
      } finally {
        await unlink(temp).catch(() => {});
      }
    }
    if (value) process.env[varName] = value;
    else delete process.env[varName];
  };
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
    (!options.adapters ? new ReadinessService({ useSharedPool: true }) : null);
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
            "trae-client": readTraeQuota,
            "qoder-client": readQoderQuota,
            "minimax-client": readMiniMaxQuota,
          },
    );
  const checkins =
    options.checkins ??
    new CheckinService(
      store.db,
      options.checkinDrivers ?? (options.adapters ? {} : checkinDrivers),
      Date.now,
      (backend) => quotas.invalidate?.(backend),
    );
  const routingPool: RoutingPool = options.routingPool ?? new RoutingPool();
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
    return {
      ...snapshot,
      modelLimits: {
        ...aliasModelLimits(snapshot.config.aliases),
        ...dynamicLimits,
      },
      resourcePolicy,
      executionPolicies,
    };
  };
  const server = createServer(async (req, res) => {
    const id = "chatcmpl-" + randomUUID(),
      started = Date.now();
    let selected: any,
      alias: string | undefined,
      recorded = false;
    let firstContentMs: number | null = null;
    let firstReasoningMs: number | null = null;
    let reasoningText = "";
    let usage: TokenUsage | null = null;
    let attemptsStarted = 0;
    const previousAttempts: { usage: TokenUsage | null; complete: boolean }[] =
      [];
    let requestKey: KeyIdentity | null = null;
    let execution: ReturnType<typeof schedulingIdentity> | undefined;
    let executorId: string | null = null;
    let ignoredParameters: string[] = [];
    let reasoningEnabled: boolean | undefined;
    let progressId: string | null = null;
    const backendTimings: Record<string, number> = {};
    const requestShape: Record<string, number> = {};
    let consumed: string | null = null,
      dispatched = false,
      backendCompleted = false;
    const record = (
      status: string,
      errorCode?: string,
      errorReason?: string,
    ) => {
      if (recorded) return;
      recorded = true;
      progress.update(
        progressId,
        status === "succeeded"
          ? "succeeded"
          : status === "cancelled"
            ? "cancelled"
            : "failed",
        errorCode,
      );
      Object.assign(requestShape, {
        backend_dispatched: dispatched ? 1 : 0,
        backend_completed: backendCompleted ? 1 : 0,
        client_content_exposed: firstContentMs === null ? 0 : 1,
      });
      const meteredUsage = sumKnownUsage([
        ...previousAttempts.map((a) => a.usage),
        usage,
      ]);
      const meteringComplete =
        backendCompleted &&
        !!usage &&
        previousAttempts.every((a) => a.complete && a.usage);
      const extraUsage = sumKnownUsage(previousAttempts.map((a) => a.usage));
      requestShape.model_attempts = attemptsStarted;
      if (previousAttempts.length) {
        requestShape.additional_model_calls = previousAttempts.length;
        requestShape.additional_usage_missing = previousAttempts.filter(
          (a) => !a.usage || !a.complete,
        ).length;
        if (extraUsage)
          requestShape.additional_total_tokens = extraUsage.totalTokens;
      }
      store.record({
        id,
        alias,
        keyId: requestKey?.id,
        keyName: requestKey?.name,
        backend: selected?.adapter,
        model: selected?.model,
        status,
        errorCode,
        errorReason,
        durationMs: Date.now() - started,
        ignoredParameters,
        usage: meteredUsage,
        usageStatus: meteredUsage
          ? meteringComplete
            ? "reported"
            : "partial"
          : "unavailable",
        firstContentMs,
        firstReasoningMs,
        reasoningChars: Array.from(reasoningText).length,
        reasoningStatus: reasoningText
          ? "provided"
          : reasoningEnabled === false
            ? "disabled"
            : status === "succeeded" && reasoningEnabled === true
              ? "not_provided"
              : "unknown",
        backendTimings,
        requestShape,
        toolRoundId: consumed,
        executorId,
        taskId: execution?.task,
        workload: execution?.kind,
        workloadSource: execution?.source,
      });
    };
    const cancel = new AbortController();
    const responseCancel = new AbortController();
    let sse: SseWriter | undefined;
    let requestTimer: ReturnType<typeof setTimeout> | undefined;
    res.on("close", () => {
      if (!res.writableEnded) {
        cancel.abort();
        responseCancel.abort();
        if (alias) record("cancelled");
      }
    });
    try {
      let url: URL;
      try {
        url = new URL(req.url ?? "/", "http://localhost");
      } catch {
        throw new BackendError("invalid_request", "Malformed request URL");
      }
      if (url.pathname.startsWith("/v1/"))
        res.setHeader("x-aether-request-id", id);
      if (req.method === "GET" && url.pathname === "/healthz")
        return json(res, 200, { status: "ok", version: "0.5.2" });
      if (
        url.pathname === "/admin" ||
        url.pathname === "/admin/" ||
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
            "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'",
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
          upsertEnvVar,
          loadCatalogSnapshot,
          loopback,
          sameKey,
          json,
          body,
        });
      }
      requestKey = keyRegistry.authenticate(req.headers.authorization);
      if (!requestKey)
        return json(res, 401, {
          error: { code: "unauthorized", message: "Invalid gateway key" },
        });
      const authenticatedOwner = requestKey.owner;
      execution = schedulingIdentity(
        req.headers,
        authenticatedOwner,
        id,
        taskSalt,
      );
      Object.assign(requestShape, execution.numeric);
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
            .map(([name, r]: any) => ({
              id: name,
              object: "model",
              owned_by: "local-gateway",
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
            })),
        });
      if (req.method !== "POST" || url.pathname !== "/v1/chat/completions")
        return json(res, 404, { error: { code: "not_found" } });
      requestTimer = setTimeout(
        () =>
          cancel.abort(
            new BackendError(
              "upstream_timeout",
              "Local end-to-end request budget exceeded; automatic replay is disabled",
              "request_total_timeout",
              {
                diagnostics: {
                  request_elapsed_ms: Date.now() - started,
                  request_timeout_ms: requestBudgetMs,
                },
              },
            ),
          ),
        Math.max(1, requestBudgetMs - (Date.now() - started)),
      );
      requestTimer.unref();
      const value = await body(req, (size) => {
        requestShape.body_bytes = size;
      });
      Object.assign(requestShape, requestProfile(value));
      if (
        !value ||
        typeof value !== "object" ||
        Array.isArray(value) ||
        typeof value.model !== "string"
      )
        fail("invalid_request", "Expected an object with model");
      alias = value.model;
      selected = Object.hasOwn(config.aliases, alias!)
        ? config.aliases[alias!]
        : null;
      if (!selected?.enabled)
        fail("model_unavailable", "Alias is disabled or unknown");
      const allowed = new Set([
        "model",
        "messages",
        "stream",
        "stream_options",
        "tools",
        "tool_choice",
        "parallel_tool_calls",
        "reasoning_effort",
        "reasoning_summary",
        ...compatibilityFields,
      ]);
      for (const field of Object.keys(value))
        if (!allowed.has(field))
          fail("unsupported_parameter", `Unsupported parameter: ${field}`);
      ignoredParameters = negotiateParameters(
        value,
        config.parameterPolicy ?? "strict",
        selected.adapter === "phanthy-client"
          ? new Set(compatibilityFields)
          : undefined,
      );
      if (ignoredParameters.length) {
        res.setHeader(
          "x-gateway-ignored-parameters",
          ignoredParameters.join(","),
        );
        res.setHeader("x-gateway-parameter-policy", "compatible");
      }
      if (value.stream !== undefined && typeof value.stream !== "boolean")
        fail("invalid_request", "stream must be boolean");
      if (
        value.stream_options !== undefined &&
        (!value.stream_options ||
          Object.keys(value.stream_options).some(
            (k) => k !== "include_usage",
          ) ||
          typeof value.stream_options.include_usage !== "boolean")
      )
        fail(
          "unsupported_parameter",
          "Unsupported stream_options",
          "unsupported_stream_options",
        );
      if (
        value.parallel_tool_calls !== undefined &&
        typeof value.parallel_tool_calls !== "boolean"
      )
        fail("invalid_request", "parallel_tool_calls must be boolean");
      const normalized = normalizeMessages(value.messages);
      const routeBase = selected;
      const poolSessionKey =
        execution?.task && authenticatedOwner
          ? `${authenticatedOwner}:${alias}:${execution.task}`
          : undefined;
      if (routeBase.fallbackEnabled) {
        void quotas.report(false).catch(() => {});
      }
      const candidates = routingPool.selectCandidates(alias!, routeBase, {
        sessionKey: poolSessionKey,
        hasImages: normalized.images.length > 0,
        hasMedia: normalized.media.length > 0,
        quotaByBackend:
          typeof quotas.cachedSnapshot === "function"
            ? quotas.cachedSnapshot()
            : undefined,
        todayTokensByBackend: store.todayTokensByAliasBackend(alias!),
        adapters,
      });
      selected = {
        ...routeBase,
        adapter: candidates[0].adapter,
        model: candidates[0].model,
        effort: candidates[0].effort,
      };
      let nativeTools = adapters[selected.adapter]?.toolCallMode === "native";
      const tools = compileTools(value.tools);
      Object.assign(requestShape, {
        messages: normalized.messages.length,
        tools: tools.size,
        text_chars: normalized.messages.reduce(
          (n, m) => n + m.content.length,
          0,
        ),
      });
      if (
        normalized.images.length &&
        (!selected.capabilities?.images ||
          adapters[selected.adapter]?.supportsImages === false)
      )
        fail("unsupported_image", "Image input is disabled for this alias");
      if (
        selected.adapter === "antigravity-client" &&
        normalized.images.some(
          (image) => image.detail && image.detail !== "auto",
        )
      )
        fail(
          "unsupported_parameter",
          "Antigravity image detail control is unavailable; omit detail or use auto.",
          "image_detail_unsupported",
        );
      if (
        tools.size &&
        (!selected.capabilities?.tools ||
          (!nativeTools && config.experimentalToolProtocol !== true))
      )
        fail(
          "unsupported_tools",
          "Client tools require explicit text protocol capability",
        );
      if (
        value.reasoning_summary !== undefined &&
        !["auto", "none"].includes(value.reasoning_summary)
      )
        fail(
          "unsupported_parameter",
          "reasoning_summary must be auto or none",
          "invalid_reasoning_summary",
        );
      const reasoningSupported =
        adapters[selected.adapter]?.supportsReasoningSummary !== false;
      if (value.reasoning_summary === "auto" && !reasoningSupported)
        res.setHeader(
          "x-gateway-reasoning-status",
          "unavailable-for-client-transport",
        );
      const includeReasoning =
        reasoningSupported &&
        selected.capabilities?.reasoning !== false &&
        value.reasoning_summary !== "none";
      reasoningEnabled = includeReasoning;
      let effort = value.reasoning_effort ?? selected.effort;
      if (
        effort !== undefined &&
        !["codex-client", "phanthy-client"].includes(selected.adapter)
      )
        fail(
          "unsupported_parameter",
          "This route selects reasoning intensity by model tier; disable OpenCode reasoning-effort variants",
          "reasoning_effort_fixed_by_model",
        );
      if (
        effort !== undefined &&
        ![
          "none",
          "minimal",
          "low",
          "medium",
          "high",
          "xhigh",
          "max",
          "ultra",
        ].includes(effort)
      )
        fail(
          "unsupported_parameter",
          "Unsupported reasoning effort",
          "invalid_reasoning_effort",
        );
      let protocol = toolProtocol(
        tools,
        value.tool_choice ?? "auto",
        value.parallel_tool_calls ?? true,
      );
      const definitions = digest(
        [...tools.values()]
          .map((t) => t.spec)
          .sort((a, b) => a.function.name.localeCompare(b.function.name)),
      );
      const scopeData = routeBase.fallbackEnabled
        ? {
            owner: authenticatedOwner,
            alias,
            pool: true,
            capabilities: routeBase.capabilities,
          }
        : {
            owner: authenticatedOwner,
            alias,
            adapter: selected.adapter,
            model: selected.model,
            capabilities: selected.capabilities,
          };
      const scope = digest(scopeData);
      // Display-summary visibility does not change client tool authorization.
      // Keep key, alias, real model and executable/image capabilities bound.
      const displayEquivalentScopes = [true, false, undefined].map(
        (reasoning) =>
          digest({
            ...scopeData,
            capabilities: { ...selected.capabilities, reasoning },
          }),
      );
      consumed = ledger.consume(
        scope,
        definitions,
        normalized.messages,
        displayEquivalentScopes,
      );
      // Tool output is buffered until the entire negotiated protocol has been validated.
      const liveStream =
        !!value.stream &&
        (!protocol || (!nativeTools && protocol.canStreamText));
      const warnings: any[] = [];
      if (ignoredParameters.length)
        warnings.push({
          code: "parameters_not_applied",
          parameters: ignoredParameters,
        });
      if (value.reasoning_summary === "auto" && !reasoningSupported)
        warnings.push({
          code: "reasoning_summary_unavailable",
          reason: "client_transport_does_not_expose_summary",
        });
      const base = {
        id,
        created: Math.floor(Date.now() / 1000),
        model: alias,
        ...(warnings.length ? { gateway_warnings: warnings } : {}),
      };
      let streaming = false;
      const event = (delta: any, finish: any = null) => {
        if (res.destroyed) return;
        if (delta.content || delta.tool_calls?.length)
          firstContentMs ??= Date.now() - started;
        if (!streaming) {
          streaming = true;
          res.writeHead(200, {
            "content-type": "text/event-stream",
            "cache-control": "no-cache",
            "x-gateway-stream-mode":
              selected.adapter === "antigravity-client" &&
              !normalized.images.length &&
              !normalized.media.length &&
              !includeReasoning
                ? "buffered"
                : protocol
                  ? "incremental-text-buffered-tools"
                  : "incremental",
          });
        }
        sse ??= new SseWriter(res, responseCancel.signal, () => cancel.abort());
        sse.write(
          "data: " +
            JSON.stringify({
              ...base,
              object: "chat.completion.chunk",
              choices: [{ index: 0, delta, finish_reason: finish }],
            }) +
            "\n\n",
        );
      };
      let emitted = false;
      let textStream: DelimitedTextStream | undefined;
      let reasoningSent = 0;
      let receivedBodyBytes = 0;
      const flushReasoning = () => {
        if (!value.stream || reasoningSent === reasoningText.length) return;
        firstReasoningMs ??= Date.now() - started;
        const text = reasoningText.slice(reasoningSent);
        reasoningSent = reasoningText.length;
        event({ role: "assistant", reasoning_content: text });
      };
      const receiveReasoning = (text: string) => {
        if (cancel.signal.aborted) return;
        if (typeof text !== "string")
          fail("invalid_upstream_response", "Invalid display summary delta");
        if (!text) return;
        if (
          Buffer.byteLength(reasoningText) + Buffer.byteLength(text) >
          resourceLimits.summaryBytes
        )
          fail(
            "upstream_too_large",
            "Display summary exceeds the local memory protection limit",
            "summary_size_limit",
          );
        reasoningText += text;
        // Hold tool-turn summaries until a valid text envelope starts or the full
        // tool intent is validated, unless streamToolReasoning is explicitly enabled
        // to prioritize real-time thinking feedback over silent format repair.
        if (!protocol || emitted || config.streamToolReasoning)
          flushReasoning();
      };
      progressId = progress.begin(
        authenticatedOwner,
        req.headers["x-gateway-trace-id"],
        alias!,
      );
      const captureQueue = (stats: Record<string, number>) => {
        backendTimings.queue_ms = stats.queue_ms;
        for (const [key, value] of Object.entries(stats))
          if (Number.isFinite(value)) requestShape["scheduler_" + key] = value;
      };
      let correctionHint = "";
      const queuedAt = Date.now();
      let output!: { content: string; usage: unknown; reasoning?: string };
      let parsed!: { content: string; toolCalls: any[] };
      for (let candIdx = 0; candIdx < candidates.length; candIdx++) {
        const cand = candidates[candIdx];
        selected = {
          ...routeBase,
          adapter: cand.adapter,
          model: cand.model,
          effort: cand.effort,
        };
        nativeTools = adapters[selected.adapter]?.toolCallMode === "native";
        effort =
          value.reasoning_effort ??
          (["codex-client", "phanthy-client"].includes(selected.adapter)
            ? selected.effort
            : undefined);
        try {
          if (readiness) {
            const checking = Date.now();
            await readiness.assertRoute(selected, {
              images: normalized.images.length > 0,
              effort,
            });
            backendTimings.preflight_ms = Date.now() - checking;
            requestShape.preflight_passed = 1;
          }
          const runResult = await scheduler.run<{
            output: { content: string; usage: unknown; reasoning?: string };
            parsed: { content: string; toolCalls: any[] };
          }>(
            selected.adapter,
            cancel.signal,
            async () => {
              dispatched = true;
              backendTimings.queue_ms = Date.now() - queuedAt;
              for (let attempt = 0; attempt < 2; attempt++) {
                backendCompleted = false;
                usage = null;
                reasoningText = "";
                reasoningSent = 0;
                receivedBodyBytes = 0;
                firstReasoningMs = null;
                emitted = false;
                textStream = protocol?.textStream((text: string) => {
                  emitted = true;
                  flushReasoning();
                  event({ role: "assistant", content: text });
                });
                const messages = protocol
                  ? [
                      { role: "system", content: protocol.prefixInstruction },
                      ...normalized.messages,
                      {
                        role: "system",
                        content:
                          (attempt
                            ? "The previous model attempt failed before releasing any answer or function request. Return the intended answer using the exact current response-format control. Do not execute any function yourself. " +
                              correctionHint +
                              "\n"
                            : "") + protocol.instruction,
                      },
                    ]
                  : normalized.messages;
                try {
                  progress.update(progressId, "connecting_client");
                  backendTimings.backend_started_ms ??= Date.now() - started;
                  attemptsStarted++;
                  const output: {
                    content: string;
                    usage: unknown;
                    reasoning?: string;
                    nativeToolCalls?: any[];
                  } = await adapters[selected.adapter].complete(
                    selected.model,
                    messages,
                    cancel.signal,
                    {
                      ...(nativeTools
                        ? {
                            nativeChat: {
                              ...value,
                              messages: value.messages.map((m: any) => ({
                                role: m.role,
                                content: m.content,
                                ...(m.tool_calls
                                  ? { tool_calls: m.tool_calls }
                                  : {}),
                                ...(m.tool_call_id
                                  ? { tool_call_id: m.tool_call_id }
                                  : {}),
                                ...(typeof m.reasoning_content === "string"
                                  ? { reasoning_content: m.reasoning_content }
                                  : {}),
                              })),
                              tools: [...tools.values()].map((t) => t.spec),
                            },
                          }
                        : {}),
                      execution: {
                        executorId,
                        sessionId: execution!.conversation,
                        taskId: execution!.task,
                        kind: execution!.kind,
                        workload: execution!.workload,
                      },
                      images: normalized.images,
                      media: normalized.media,
                      responseProtocol: protocol
                        ? {
                            resultOpen: protocol.resultOpen,
                            textOpen: protocol.textOpen,
                            contextOpen: `<gateway_context_${digest(protocol.prefixInstruction).slice(0, 12)}>`,
                            prefixInstruction: protocol.prefixInstruction,
                            instruction: protocol.instruction,
                            repair: requestShape.format_repairs === 1,
                          }
                        : undefined,
                      onUsage: (value: any) => {
                        const measured = normalizeUsage(
                          value,
                          selected.adapter,
                        );
                        if (measured) usage = measured;
                      },
                      onStage: (stage: string) => {
                        const states: Record<string, any> = {
                          client_ready_ms: "preparing_request",
                          model_ready_ms: "waiting_model",
                          session_ready_ms: "waiting_model",
                          turn_ack_ms: "waiting_model",
                          first_summary_ms: "receiving_summary",
                          first_body_ms: "receiving_answer",
                        };
                        if (states[stage]) {
                          progress.update(progressId, states[stage]);
                          backendTimings[stage] ??= Date.now() - started;
                        }
                      },
                      onInputStats: (stats: Record<string, number>) => {
                        for (const key of [
                          ...codexDiagnosticKeys,
                          "images_received",
                          "images_forwarded",
                          "image_bytes_received",
                          "image_bytes_forwarded",
                          "codex_frame_peak_bytes",
                          "codex_frame_limit",
                          "codex_received_bytes",
                          "model_context_window",
                          "serialized_prompt_bytes",
                          "input_step_token_limit",
                          "model_elapsed_ms",
                          "model_idle_ms",
                          "model_progress_events",
                          "model_summary_chars",
                          "model_body_chars",
                          "timeout_first_progress_ms",
                          "timeout_idle_ms",
                          "timeout_total_ms",
                          "upstream_response_bytes",
                          "upstream_response_limit",
                          "raw_response_chars",
                          "modified_response_chars",
                          "raw_frame_present",
                          "modified_frame_present",
                        ])
                          if (Number.isFinite(stats[key]) && stats[key] >= 0)
                            requestShape[key] =
                              key === "upstream_response_bytes"
                                ? Math.max(requestShape[key] ?? 0, stats[key])
                                : stats[key];
                      },
                      effort,
                      reasoningSummary: includeReasoning ? "auto" : "none",
                      onReasoning: includeReasoning
                        ? receiveReasoning
                        : undefined,
                      onDelta: liveStream
                        ? (text: string) => {
                            receivedBodyBytes += Buffer.byteLength(text);
                            if (receivedBodyBytes > resourceLimits.outputBytes)
                              fail(
                                "upstream_too_large",
                                "Answer exceeds the local memory protection limit",
                                "output_size_limit",
                              );
                            if (protocol) textStream?.push(text);
                            else {
                              emitted = true;
                              flushReasoning();
                              event({ role: "assistant", content: text });
                            }
                          }
                        : undefined,
                    },
                  );
                  backendCompleted = true;
                  usage = normalizeUsage(output.usage, selected.adapter);
                  cancel.signal.throwIfAborted();
                  if (includeReasoning && output.reasoning !== undefined) {
                    if (
                      typeof output.reasoning !== "string" ||
                      !output.reasoning.startsWith(reasoningText)
                    )
                      fail(
                        "invalid_upstream_response",
                        "Display summary does not match the completed response",
                      );
                    receiveReasoning(
                      output.reasoning.slice(reasoningText.length),
                    );
                  }
                  if (
                    Buffer.byteLength(output.content) >
                    resourceLimits.outputBytes
                  )
                    fail(
                      "upstream_too_large",
                      "Answer exceeds the local memory protection limit",
                      "output_size_limit",
                    );
                  const parsed = nativeTools
                    ? nativeToolResult(
                        output,
                        tools,
                        value.tool_choice ?? "auto",
                        value.parallel_tool_calls ?? true,
                      )
                    : protocol
                      ? protocol.parse(output.content)
                      : { content: output.content, toolCalls: [] };
                  if (
                    emitted &&
                    protocol &&
                    (parsed.toolCalls.length ||
                      textStream?.emitted !== parsed.content)
                  )
                    fail(
                      "invalid_tool_response",
                      "Streamed text does not match the completed response",
                    );
                  return { output, parsed };
                } catch (error) {
                  if (error instanceof BackendError) {
                    for (const key of toolJsonDiagnosticKeys)
                      if (
                        Number.isFinite(error.diagnostics[key]) &&
                        error.diagnostics[key] >= 0
                      )
                        requestShape[key] = error.diagnostics[key];
                    if (error.reason === "invalid_json")
                      requestShape.tool_json_failures =
                        (requestShape.tool_json_failures ?? 0) + 1;
                  }
                  const formatFailure =
                    backendCompleted &&
                    error instanceof BackendError &&
                    error.code === "invalid_tool_response" &&
                    [
                      "unframed_tool_call",
                      "frame_mismatch",
                      "text_frame_invalid",
                      "invalid_json",
                      "invalid_structure",
                    ].includes(error.reason ?? "");
                  const terminalTransient =
                    error instanceof BackendError &&
                    error.code === "codex_turn_failed" &&
                    error.completionKnown &&
                    error.retryable;
                  const elapsedMs = Date.now() - started;
                  const correctionDelayMs = 250;
                  const canRepair =
                    attempt === 0 &&
                    !nativeTools &&
                    protocol &&
                    (!res.headersSent ||
                      (!!value.stream && firstContentMs === null)) &&
                    firstContentMs === null &&
                    !res.destroyed &&
                    !cancel.signal.aborted &&
                    elapsedMs + correctionDelayMs < requestBudgetMs &&
                    (formatFailure || elapsedMs < 45000);
                  if (!canRepair || (!formatFailure && !terminalTransient))
                    throw error;
                  correctionHint =
                    formatFailure && error instanceof BackendError
                      ? toolJsonCorrectionHint(error.diagnostics)
                      : "";
                  if (formatFailure) {
                    requestShape.format_repair_started_ms = elapsedMs;
                    requestShape.format_repair_remaining_ms =
                      requestBudgetMs - elapsedMs;
                  }
                  try {
                    await delay(correctionDelayMs, undefined, {
                      signal: cancel.signal,
                    });
                    cancel.signal.throwIfAborted();
                  } catch {
                    throw error;
                  } // Keep the known completed failure if cancelled before a second dispatch.
                  previousAttempts.push({ usage, complete: backendCompleted });
                  requestShape[
                    formatFailure ? "format_repairs" : "terminal_retries"
                  ] = 1;
                  protocol = toolProtocol(
                    tools,
                    value.tool_choice ?? "auto",
                    value.parallel_tool_calls ?? true,
                  );
                }
              }
              throw new BackendError(
                "internal_error",
                "Model attempt budget exhausted",
              );
            },
            {
              workload: execution!.workload,
              owner: execution!.owner,
              task: execution!.task,
              onWait: captureQueue,
              onDispatch: (stats) => {
                executorId = "exec_" + randomUUID();
                captureQueue(stats);
              },
            },
          );
          output = runResult.output;
          parsed = runResult.parsed;
          if (routeBase.fallbackEnabled) {
            routingPool.recordSessionStage(
              poolSessionKey,
              cand.stageIndex,
              { adapter: cand.adapter, model: cand.model },
              alias,
            );
            if (candIdx > 0 || cand.switchedFrom) {
              requestShape.fallback_switched = 1;
            }
          }
          break;
        } catch (candError) {
          const fo = isFailoverEligibleError(candError);
          if (
            routeBase.fallbackEnabled &&
            firstContentMs === null &&
            !cancel.signal.aborted &&
            candIdx + 1 < candidates.length &&
            fo.eligible
          ) {
            routingPool.markCooldown(
              cand.adapter,
              cand.model,
              fo.reason,
              fo.cooldownMs,
            );
            routingPool.clearSession(poolSessionKey);
            requestShape.fallback_attempts =
              (requestShape.fallback_attempts ?? 0) + 1;
            continue;
          }
          throw candError;
        }
      }
      if (res.destroyed) {
        ledger.finish(consumed);
        return;
      }
      ledger.register(
        scope,
        definitions,
        normalized.messages,
        parsed.content,
        parsed.toolCalls,
      );
      ledger.finish(consumed);
      flushReasoning();
      if (!value.stream && reasoningText)
        firstReasoningMs ??= Date.now() - started;
      const extraUsage = sumKnownUsage(previousAttempts.map((a) => a.usage));
      const extraFields = previousAttempts.length
        ? {
            gateway_usage_scope: "final_attempt",
            gateway_additional_usage: {
              attempts: previousAttempts.length,
              usage: openAIUsage(extraUsage),
              status: extraUsage
                ? previousAttempts.every((a) => a.complete && a.usage)
                  ? "reported"
                  : "partial"
                : "unavailable",
            },
          }
        : {};
      const finish = parsed.toolCalls.length ? "tool_calls" : "stop";
      if (value.stream) {
        if (parsed.toolCalls.length)
          event({
            role: "assistant",
            content: parsed.content || null,
            tool_calls: parsed.toolCalls.map((c: any, index: number) => ({
              index,
              ...c,
            })),
          });
        else if (!emitted)
          event({ role: "assistant", content: parsed.content });
        event({}, finish);
        if (value.stream_options?.include_usage === true && !res.destroyed)
          sse!.write(
            "data: " +
              JSON.stringify({
                ...base,
                object: "chat.completion.chunk",
                choices: [],
                usage: openAIUsage(usage),
                gateway_usage_status: usage ? "reported" : "unavailable",
                ...extraFields,
              }) +
              "\n\n",
          );
        sse!.write("data: [DONE]\n\n");
        await sse!.flush();
        sse!.dispose();
        res.end();
      } else {
        firstContentMs = Date.now() - started;
        json(res, 200, {
          ...base,
          object: "chat.completion",
          usage: openAIUsage(usage),
          gateway_usage_status: usage ? "reported" : "unavailable",
          ...extraFields,
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: parsed.content || null,
                ...(reasoningText ? { reasoning_content: reasoningText } : {}),
                ...(parsed.toolCalls.length
                  ? { tool_calls: parsed.toolCalls }
                  : {}),
              },
              finish_reason: finish,
            },
          ],
        });
      }
      record("succeeded");
    } catch (error: any) {
      if (
        error instanceof BackendError &&
        error.code === "codex_cleanup_failed"
      ) {
        requestShape.executor_cleanup_unconfirmed = 1;
      } else if (
        cancel.signal.reason instanceof BackendError &&
        cancel.signal.reason.reason === "request_total_timeout"
      )
        error = cancel.signal.reason;
      else if (sse?.error) error = sse.error;
      // Display summaries are not executable output. A known-completed invalid
      // response may release an identical continuation even after a summary.
      // Body/tool output or an uncertain backend outcome still blocks replay.
      const completedInvalidBeforeContent =
        backendCompleted &&
        firstContentMs === null &&
        error instanceof BackendError &&
        error.code === "invalid_tool_response";
      const completedTerminalBeforeContent =
        firstContentMs === null &&
        error instanceof BackendError &&
        error.code === "codex_turn_failed" &&
        error.completionKnown;
      if (error instanceof BackendError) {
        if (
          readiness &&
          selected?.adapter &&
          [
            "codex_unavailable",
            "local_rpc_unavailable",
            "local_auth_unavailable",
            "client_not_found",
            "phanthy_unavailable",
            "model_unavailable",
          ].includes(error.code)
        )
          readiness.invalidate(selected.adapter);
        requestShape.backend_terminal_failure = error.completionKnown ? 1 : 0;
        for (const key of [
          ...codexDiagnosticKeys,
          ...toolJsonDiagnosticKeys,
          "request_elapsed_ms",
          "request_timeout_ms",
          "codex_frame_bytes",
          "codex_frame_limit",
          "codex_exit_code",
          "codex_exit_signal",
          "upstream_status",
          "upstream_response_bytes",
          "upstream_response_limit",
          "model_elapsed_ms",
          "model_idle_ms",
          "model_progress_events",
          "model_summary_chars",
          "model_body_chars",
          "timeout_first_progress_ms",
          "timeout_idle_ms",
          "timeout_total_ms",
        ])
          if (Number.isFinite(error.diagnostics[key]))
            requestShape[key] = error.diagnostics[key];
      }
      if (
        !dispatched ||
        completedInvalidBeforeContent ||
        completedTerminalBeforeContent
      )
        ledger.release(consumed);
      else ledger.interrupt(consumed);
      const code =
        error instanceof BackendError
          ? error.code
          : cancel.signal.aborted
            ? "cancelled"
            : "internal_error";
      record(
        code === "cancelled" ? "cancelled" : "failed",
        code,
        error instanceof BackendError ? error.reason : undefined,
      );
      if (res.destroyed) return;
      const recovery = failureAdvice(
        code,
        error instanceof BackendError ? error.reason : undefined,
        { backendCompleted, clientContentExposed: firstContentMs !== null },
      );
      if (res.headersSent) {
        if (error instanceof BackendError && code !== "cancelled" && sse) {
          try {
            sse.write(
              "data: " +
                JSON.stringify({
                  error: {
                    code,
                    type: code,
                    reason: error.reason,
                    recovery,
                    message: completedInvalidBeforeContent
                      ? "Model returned an invalid client-tool envelope. No new client tool was dispatched. Retry the same turn manually."
                      : completedTerminalBeforeContent
                        ? "Upstream model turn failed. No new client tool was dispatched. Retry the same turn manually."
                        : error.message,
                  },
                  request_id: id,
                }) +
                "\n\n",
            );
            await sse.flush();
            sse.dispose();
            res.end();
          } catch {
            sse.dispose();
            res.destroy();
          }
          return;
        }
        sse?.dispose();
        res.destroy();
        return;
      }
      sse?.dispose();
      // OpenCode v1 treats every HTTP 413 as model context overflow and compacts.
      // These are local transport/media limits, not model token-window failures.
      const status =
        code === "request_too_large"
          ? 400
          : [
                "invalid_tool_response",
                "codex_turn_failed",
                "backend_not_ready",
                "upstream_too_large",
                "downstream_too_large",
                "downstream_timeout",
                "queue_timeout",
                "codex_cleanup_failed",
                "upstream_timeout",
                "codex_disconnected",
              ].includes(code)
            ? 422
            : code === "model_unavailable" || code === "key_not_found"
              ? 404
              : code.endsWith("_conflict")
                ? 409
                : code === "queue_full" || code === "resource_limit"
                  ? 429
                  : ["upstream_timeout", "queue_timeout"].includes(code)
                    ? 504
                    : /^(invalid_request|invalid_config|unsupported_)/.test(
                          code,
                        )
                      ? 400
                      : 502;
      json(res, status, {
        error: {
          code,
          ...(error instanceof BackendError && error.reason
            ? { reason: error.reason }
            : {}),
          recovery,
          message:
            error instanceof BackendError
              ? code === "invalid_tool_response"
                ? "Model returned an invalid client-tool envelope. No new client tool was dispatched. Retry the same turn manually."
                : error.message
              : "Gateway request failed",
        },
        request_id: id,
      });
    } finally {
      clearTimeout(requestTimer);
    }
  });
  server.requestTimeout = 30000;
  server.headersTimeout = 10000;
  server.on("listening", () => checkins.start());
  server.on("close", () => {
    checkins.stop();
    if (!options.store) store.close();
  });
  return server;
}
export async function rotateLogFile(
  logPath: string,
  maxBytes = 10 * 1024 * 1024,
  maxFiles = 7,
) {
  try {
    const info = await stat(logPath);
    if (info.size < maxBytes) return false;
    await unlink(`${logPath}.${maxFiles}`).catch(() => {});
    for (let i = maxFiles - 1; i >= 1; i--) {
      await rename(`${logPath}.${i}`, `${logPath}.${i + 1}`).catch(() => {});
    }
    await rename(logPath, `${logPath}.1`).catch(() => {});
    return true;
  } catch {
    return false;
  }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await rotateLogFile(process.env.GATEWAY_LOG || "data/service.log");
  const path = process.env.GATEWAY_CONFIG || "config.example.json";
  const config = JSON.parse(await readFile(path, "utf8"));
  const store = new RequestStore(
    process.env.GATEWAY_DB || "data/gateway.sqlite",
  );
  const startupReadiness = new ReadinessService({ useSharedPool: true });
  const server = createGateway(config, process.env.GATEWAY_API_KEY || "", {
    store,
    adminKey: process.env.GATEWAY_ADMIN_KEY,
    configPath: path,
    keyEnvPath: ".env",
    readiness: startupReadiness,
  });
  // Read-only inspection: startup never performs model inference or changes login.
  void startupReadiness
    .report(config.aliases)
    .then((report) =>
      console.log(
        "Startup checks: " +
          (report.ready ? "ready" : "needs attention") +
          "; no inference performed",
      ),
    )
    .catch(() =>
      console.log("Startup checks unavailable; see local management page"),
    );
  server.listen(config.port, config.host || "127.0.0.1", () =>
    console.log(
      `Cortex :${config.port}; management http://127.0.0.1:${config.port}/admin`,
    ),
  );
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.on(signal, () => {
      void disposeWorkBuddyRuntimes();
      void sharedTraeServer.dispose();
      void disposeQoderSessions();
      void miniMaxClient.dispose();
      (defaultAdapters["minimax-client"] as MiniMaxAdapter).dispose();
      server.close(() => {
        store.close();
      });
      setTimeout(() => process.exit(0), 5000).unref();
    });
}
