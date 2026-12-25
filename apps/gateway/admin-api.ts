import type { IncomingMessage, ServerResponse, Server } from "node:http";
import { networkInterfaces } from "node:os";
import {
  normalizePrivacyPolicy,
  resolvePrivacyPolicy,
  VALID_ADAPTERS,
} from "../../packages/core/config.ts";
import {
  createPrivacySession,
  PrivacyKeyring,
  assertSivSupport,
} from "../../packages/privacy/index.ts";
import { executionPolicies } from "../../packages/core/execution-policy.ts";
import { failureAdvice } from "../../packages/core/failure-advice.ts";
import { fail } from "../../packages/core/protocol.ts";
import { isSelfGatewayUrl } from "../../packages/core/loop-guard.ts";
import {
  locateClients,
  applyClientOverrides,
} from "../../packages/core/locator.ts";
import { miniMaxClient } from "../../packages/backend-adapters/minimax-client.ts";
import { lobsterAIClient } from "../../packages/backend-adapters/lobsterai-client.ts";
import { doubaoClient } from "../../packages/backend-adapters/doubao-client.ts";
import { clearAntigravityCache } from "../../packages/backend-adapters/antigravity.ts";
import { isStandaloneCodeBuddyCliPath } from "../../packages/backend-adapters/workbuddy-client.ts";
import {
  getCodeBuddyOAuthStatus,
  revokeCodeBuddyOAuth,
  startCodeBuddyOAuth,
} from "../../packages/backend-adapters/codebuddy-cloud.ts";
import { traeDirectStatus } from "../../packages/backend-adapters/trae-direct-client.ts";

export type AdminApiDeps = {
  server: Server;
  configuration: any;
  options: any;
  projectRoot: string;
  adminSession: string;
  configs: any;
  store: any;
  scheduler: any;
  concurrency: number | null;
  requestBudgetMs: number;
  readiness: any;
  quotas: any;
  checkins: any;
  routingPool: any;
  inferenceKeys: any;
  keyRegistry: any;
  getVerification: (refresh: boolean) => Promise<any>;
  configSnapshot: () => any;
  serializeProviders: () => any[];
  syncProviderAdapters: () => void;
  syncPhanthy?: () => void;
  upsertEnvVar: (varName: string, value: string) => Promise<void>;
  loadCatalogSnapshot: (force: boolean, only?: string) => Promise<Record<string, any>>;
  loopback: (req: IncomingMessage) => boolean;
  sameKey: (a: string, b: string) => boolean;
  json: (res: ServerResponse, status: number, value: unknown) => void;
  body: (req: IncomingMessage) => Promise<any>;
};

const PRIVACY_POLICY_FIELDS = new Set([
  "enabled",
  "preset",
  "rules",
  "customKeywords",
  "whitelist",
]);
const PRIVACY_KEY_FIELDS = new Set([
  "key",
  "keys",
  "keyring",
  "keyStore",
  "keyStorePath",
  "keyStoreId",
  "masterKey",
  "secretKey",
  "cryptoKey",
  "allowFileKeyStore",
]);

function privacyPolicyView(policy: any) {
  return {
    enabled: Boolean(policy?.enabled),
    preset: policy?.preset,
    rules: Array.isArray(policy?.rules) ? [...policy.rules] : [],
    customKeywords: Array.isArray(policy?.customKeywords)
      ? [...policy.customKeywords]
      : [],
    whitelist: Array.isArray(policy?.whitelist) ? [...policy.whitelist] : [],
  };
}

function privacyEngineStatus() {
  try {
    assertSivSupport();
    return { supported: true };
  } catch (error: any) {
    return {
      supported: false,
      code:
        typeof error?.code === "string"
          ? error.code
          : "privacy_engine_unavailable",
      message: "当前运行环境缺少 AES-256-SIV，隐私保护无法启用。",
    };
  }
}

function privacyLegacyActive(config: any): boolean {
  return (
    config?.privacy === undefined && config?.privacyMasking !== undefined
  );
}

const PRIVACY_PREVIEW_ERRORS: Record<string, string> = {
  privacy_value_too_large: "预览内容中的单个敏感值超过长度上限，请缩短后重试。",
  privacy_engine_unavailable:
    "当前运行环境不支持所需的加密算法，预览与启用都会被阻断。",
  privacy_invalid_config: "预览策略无效，请检查预设与规则。",
  privacy_security_block: "预览触发了安全阻断，未返回任何明文。",
};

function privacyPreviewError(code: string) {
  return PRIVACY_PREVIEW_ERRORS[code] ?? "预览失败，请检查策略或稍后重试。";
}

function privacyPolicyPayloadError(value: any) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return {
      code: "invalid_privacy_policy",
      message: "privacy 必须是对象",
    };
  const extra = Object.keys(value).filter(
    (key) => !PRIVACY_POLICY_FIELDS.has(key),
  );
  if (extra.length === 0) return null;
  if (extra.some((key) => PRIVACY_KEY_FIELDS.has(key)))
    return {
      code: "privacy_key_import_forbidden",
      message: "管理 API 不允许导入密钥或指定本地密钥存储路径",
    };
  return {
    code: "invalid_privacy_policy",
    message: "privacy 仅支持 enabled、preset、rules",
  };
}

function privacyStatsFor(store: any) {
  if (store && typeof store.privacyStats === "function")
    return store.privacyStats();
  const empty = () => ({ requests: 0, hits: 0, blocked: 0, byRule: {} });
  return { today: empty(), week: empty() };
}

export async function handleAdminApi(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: AdminApiDeps,
) {
  const {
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
    getVerification,
    configSnapshot,
    serializeProviders,
    syncProviderAdapters,
    upsertEnvVar,
    loadCatalogSnapshot,
    loopback,
    sameKey,
    json,
    body,
  } = deps;

  if (!loopback(req))
    return json(res, 403, { error: { code: "local_admin_only" } });
  if (
    req.headers["sec-fetch-site"] === "cross-site" ||
    (req.headers.origin && req.headers.origin !== `http://${req.headers.host}`)
  )
    return json(res, 403, { error: { code: "origin_denied" } });

  const browserSession = req.headers["x-gateway-admin-session"];
  const browserAuthorized =
    typeof browserSession === "string" && sameKey(browserSession, adminSession);
  const keyAuthorized =
    options.adminKey &&
    sameKey(req.headers.authorization ?? "", `Bearer ${options.adminKey}`);
  if (!browserAuthorized && !keyAuthorized)
    return json(res, 401, { error: { code: "admin_unauthorized" } });

  const path = url.pathname;
  const method = req.method;

  // --- Checkins ---
  if (path === "/admin/api/checkins" && method === "GET") {
    const page = Number(url.searchParams.get("page") ?? 1);
    const pageSize = Number(url.searchParams.get("pageSize") ?? 10);
    if (
      !Number.isSafeInteger(page) ||
      page < 1 ||
      ![10, 20, 50].includes(pageSize)
    )
      return json(res, 400, {
        error: { code: "invalid_checkin_pagination", message: "分页参数无效" },
      });
    return json(
      res,
      200,
      await checkins.report(url.searchParams.get("refresh") === "1", {
        page,
        pageSize,
      }),
    );
  }
  if (path === "/admin/api/checkins/settings" && method === "PUT") {
    try {
      return json(res, 200, checkins.updateSettings(await body(req)));
    } catch {
      return json(res, 400, {
        error: {
          code: "invalid_checkin_settings",
          message: "签到设置无效或已被更新，请刷新后再保存。",
        },
      });
    }
  }
  const checkinMatch = path.match(/^\/admin\/api\/checkins\/([a-z-]+)\/claim$/);
  if (checkinMatch && method === "POST") {
    const input = await body(req);
    if (input?.confirm !== true)
      return json(res, 400, {
        error: {
          code: "confirmation_required",
          message: "请通过签到按钮明确发起领取。",
        },
      });
    try {
      await checkins.claim(checkinMatch[1]);
      return json(res, 200, await checkins.report());
    } catch {
      return json(res, 400, {
        error: {
          code: "checkin_unavailable",
          message: "无法提交签到，请刷新状态后查看原因。",
        },
      });
    }
  }

  // --- Connection ---
  const connectionPayload = () => {
    const address = server.address();
    const port =
      address && typeof address === "object"
        ? address.port
        : configuration.port;
    const host =
      address && typeof address === "object" ? address.address : "127.0.0.1";
    const localURL = `http://${host === "::1" ? "[::1]" : "127.0.0.1"}:${port}/v1`;
    const lanActive = host === "0.0.0.0" || host === "::";
    const configuredHost = configs.value.host ?? "127.0.0.1";
    const lanConfigured = configuredHost === "0.0.0.0";
    const lanURLs = lanActive
      ? [
          ...new Set(
            Object.values(networkInterfaces()).flatMap((entries) =>
              (entries ?? [])
                .filter((e) => e.family === "IPv4" && !e.internal)
                .map((e) => `http://${e.address}:${port}/v1`),
            ),
          ),
        ]
      : [];
    return {
      localURL,
      lanURLs,
      listenAddress: `${host}:${port}`,
      lanActive,
      lanConfigured,
      restartRequired: lanActive !== lanConfigured,
      revision: configs.revision,
    };
  };
  if (path === "/admin/api/connection" && method === "GET") {
    return json(res, 200, connectionPayload());
  }
  if (path === "/admin/api/connection/lan" && method === "PUT") {
    const payload = await body(req);
    if (typeof payload?.enabled !== "boolean")
      fail("invalid_request", "enabled boolean is required");
    const expectedRevision = Number.isInteger(payload.revision)
      ? payload.revision
      : configs.revision;
    await configs.updateHost(
      payload.enabled ? "0.0.0.0" : "127.0.0.1",
      expectedRevision,
    );
    return json(res, 200, connectionPayload());
  }

  // --- Keys ---
  if (path === "/admin/api/keys" && method === "GET")
    return json(res, 200, { keys: keyRegistry.list() });
  if (path === "/admin/api/keys" && method === "POST")
    return json(res, 201, keyRegistry.create(await body(req)));
  const keyRoute = path.match(
    /^\/admin\/api\/keys\/(default|key_[a-f0-9-]{36})(?:\/(rotate|revoke|reveal))?$/,
  );
  if (keyRoute) {
    const [, keyId, action] = keyRoute;
    if (method === "PATCH" && !action)
      return json(res, 200, keyRegistry.update(keyId, await body(req)));
    if (method === "POST" && action) {
      const value = await body(req);
      return json(
        res,
        200,
        action === "rotate"
          ? await keyRegistry.rotate(keyId, value)
          : action === "revoke"
            ? keyRegistry.revoke(keyId, value)
            : keyRegistry.reveal(keyId, value),
      );
    }
  }
  if (path === "/admin/api/key" && method === "GET")
    return json(res, 200, inferenceKeys.metadata());
  if (path === "/admin/api/key/reveal" && method === "POST") {
    const value = await body(req);
    if (value?.reveal !== true)
      fail("invalid_request", "需要明确的查看密钥操作");
    return json(res, 200, {
      key: inferenceKeys.reveal(),
      ...inferenceKeys.metadata(),
    });
  }
  if (path === "/admin/api/key/rotate" && method === "POST") {
    const value = await body(req);
    if (value?.confirm !== true || !Number.isInteger(value.revision))
      fail("invalid_request", "请确认重置并提供当前密钥版本");
    return json(res, 200, await keyRegistry.rotateLegacy(value.revision));
  }

  // --- Config, Quotas, Readiness, Catalog ---
  if (path === "/admin/api/config" && method === "GET")
    return json(res, 200, configSnapshot());
  if (path === "/admin/api/config" && method === "PUT") {
    const value = await body(req);
    await configs.update(value?.aliases, value?.revision);
    return json(res, 200, configSnapshot());
  }
  if (path === "/admin/api/quotas" && method === "GET")
    return json(
      res,
      200,
      await quotas.report(url.searchParams.get("refresh") === "1"),
    );
  if (path === "/admin/api/readiness" && method === "GET") {
    const refresh = url.searchParams.get("refresh") === "1";
    const report = readiness
      ? await readiness.report(configs.value.aliases, refresh)
      : {
          ready: true,
          inferencePerformed: false,
          backends: [],
          mappings: [],
          warnings: [],
          versions: {},
        };
    return json(res, 200, {
      ...report,
      release: await getVerification(refresh),
    });
  }
  if (path === "/admin/api/catalog" && method === "GET") {
    return json(
      res,
      200,
      await loadCatalogSnapshot(url.searchParams.get("refresh") === "1", url.searchParams.get("backend") || undefined),
    );
  }

  // --- Clients ---
  const CLIENT_AUTH_ENV: Record<string, string[]> = {
    "trae-client": ["CORTEX_TRAE_CHECKIN", "CORTEX_TRAE_CREDITS"],
    "trae-direct-client": ["CORTEX_TRAE_DIRECT"],
    "qoder-client": ["CORTEX_QODER_CHECKIN"],
    "workbuddy-client": ["CORTEX_WORKBUDDY_BOOTSTRAP_CONSENT"],
    "lobsterai-client": ["CORTEX_LOBSTERAI_CHECKIN"],
    "doubao-client": ["CORTEX_DOUBAO_EXECUTION", "CORTEX_DOUBAO_IMAGE"],
  };
  const invalidateClientState = (clientId: string) => {
    readiness?.invalidate(clientId);
    quotas?.invalidate?.(clientId);
    checkins?.invalidate?.(clientId);
  };
  const clientsPayload = async () => {
    const [cloudOAuthCn, cloudOAuthIntl, traeDirect] = await Promise.all([
      getCodeBuddyOAuthStatus(undefined, "cn"),
      getCodeBuddyOAuthStatus(undefined, "intl"),
      traeDirectStatus().catch(() => null),
    ]);
    const clients: any[] = locateClients(configs.value.clients ?? {}, {
      rootDir: projectRoot,
    }).map((c) => {
      if (c.id === "workbuddy-client" || c.id === "codebuddy-intl-client") {
        return {
          ...c,
          standaloneCli: Boolean(c.path && isStandaloneCodeBuddyCliPath(c.path)),
          cloudOAuth: c.id === "codebuddy-intl-client" ? cloudOAuthIntl : cloudOAuthCn,
        };
      }
      const envVars = CLIENT_AUTH_ENV[c.id];
      return envVars
        ? {
            ...c,
            authRequired: true,
            authorized: envVars.every((k) => process.env[k] === "1"),
          }
        : c;
    });
    // 可选直连后端：不是可执行文件，但复用渠道管理卡片展示授权状态。
    clients.push({
      id: "trae-direct-client",
      name: "Trae 直连",
      platform: process.platform,
      supportedPlatforms: ["darwin", "win32"],
      found: traeDirect?.installed === true,
      path: null,
      source: traeDirect?.installed ? "auto" : "not_found",
      envVar: "CORTEX_TRAE_DIRECT",
      overridePath: null,
      hint: "可选直连后端：读取 Trae CN 客户端登录态并自动续期，直接调用云端 llm_utils_chat；需显式授权（CORTEX_TRAE_DIRECT=1），当前仅支持国内版单账号、纯文本。",
      authRequired: true,
      authorized: traeDirect?.authorized === true,
      modelCount: traeDirect?.modelCount ?? 0,
      error: traeDirect?.error ?? null,
    });
    return {
      revision: configs.revision,
      platform: process.platform,
      clients,
    };
  };
  const oauthMatch = path.match(
    /^\/admin\/api\/clients\/(workbuddy-client|codebuddy-intl-client)\/oauth\/(status|start|revoke)$/,
  );
  if (oauthMatch) {
    const clientId = oauthMatch[1];
    const action = oauthMatch[2];
    const region = clientId === "codebuddy-intl-client" ? "intl" : "cn";
    if (action === "status" && method === "GET") {
      return json(res, 200, await getCodeBuddyOAuthStatus(undefined, region));
    }
    if (action === "start" && method === "POST") {
      const started = await startCodeBuddyOAuth({
        region,
        onAuthorized: () => {
          invalidateClientState(clientId);
        },
      });
      return json(res, 200, started);
    }
    if (action === "revoke" && method === "POST") {
      await revokeCodeBuddyOAuth(undefined, region);
      invalidateClientState(clientId);
      return json(res, 200, await clientsPayload());
    }
  }
  const clientAuthMatch = path.match(
    /^\/admin\/api\/clients\/([a-z-]+)\/authorize$/,
  );
  if (clientAuthMatch && method === "POST") {
    const input = await body(req);
    if (input?.confirm !== true)
      return json(res, 400, {
        error: {
          code: "client_authorization_confirmation_required",
          message: "请点击按钮确认授权此客户端的本机访问。",
        },
      });
    const envVars = CLIENT_AUTH_ENV[clientAuthMatch[1]];
    if (!envVars)
      return json(res, 404, {
        error: {
          code: "client_authorization_unsupported",
          message: "该客户端无需额外授权或不支持。",
        },
      });
    for (const envVar of envVars) {
      await upsertEnvVar(envVar, "1");
      process.env[envVar] = "1";
    }
    if (clientAuthMatch[1] === "doubao-client") {
      doubaoClient.invalidate();
    }
    invalidateClientState(clientAuthMatch[1]);
    return json(res, 200, await clientsPayload());
  }
  if (path === "/admin/api/clients" && method === "GET") {
    return json(res, 200, await clientsPayload());
  }
  if (path === "/admin/api/clients" && method === "PUT") {
    const payload = await body(req);
    if (
      !payload ||
      typeof payload !== "object" ||
      !payload.clients ||
      typeof payload.clients !== "object" ||
      Array.isArray(payload.clients)
    )
      fail("invalid_request", "clients object is required");
    const expectedRevision = Number.isInteger(payload.revision)
      ? payload.revision
      : configs.revision;
    const cleaned: Record<string, { path?: string }> = {};
    for (const [cid, entry] of Object.entries(payload.clients) as [
      string,
      any,
    ][]) {
      const p = typeof entry?.path === "string" ? entry.path.trim() : "";
      if (p) cleaned[cid] = { path: p };
      if (entry?.engine !== undefined)
        fail(
          "invalid_request",
          "PhanthyWork 已改为 HTTP 直连，不再支持 engine 配置",
        );
    }
    await configs.updateClients(cleaned, expectedRevision);
    if (!options.adapters) {
      applyClientOverrides(configs.value.clients);
      miniMaxClient.invalidate();
      lobsterAIClient.invalidate();
      doubaoClient.invalidate();
      deps.syncPhanthy?.();
      clearAntigravityCache();
      invalidateClientState("minimax-client");
      invalidateClientState("lobsterai-client");
      invalidateClientState("doubao-client");
      invalidateClientState("antigravity-client");
      invalidateClientState("workbuddy-client");
      invalidateClientState("codebuddy-intl-client");
      invalidateClientState("trae-client");
      invalidateClientState("qoder-client");
      invalidateClientState("phanthy-client");
    }
    return json(res, 200, await clientsPayload());
  }

  // --- Providers ---
  if (path === "/admin/api/providers/probe-models" && method === "POST") {
    const payload = await body(req);
    const baseUrl =
      typeof payload?.baseUrl === "string"
        ? payload.baseUrl.trim().replace(/\/+$/, "")
        : "";
    if (!baseUrl) fail("invalid_request", "请先填写 Base URL");
    let parsed: URL;
    try {
      parsed = new URL(baseUrl);
    } catch {
      fail("invalid_request", "Base URL 格式不正确");
    }
    if (parsed!.protocol !== "http:" && parsed!.protocol !== "https:")
      fail("invalid_request", "Base URL 必须以 http:// 或 https:// 开头");
    if (isSelfGatewayUrl(baseUrl, configs.value.port))
      fail("invalid_config", "不能将 Cortex 自身地址配置为上游服务商");
    let apiKey =
      typeof payload?.apiKey === "string" ? payload.apiKey.trim() : "";
    if (!apiKey && typeof payload?.id === "string" && payload.id.trim()) {
      const existing = configs.value.providers?.[payload.id.trim()];
      if (existing?.apiKeyEnv)
        apiKey = process.env[existing.apiKeyEnv]?.trim() || "";
    }
    const headers: Record<string, string> = {};
    if (apiKey) headers.authorization = `Bearer ${apiKey}`;
    const fetchFn = options.providerFetch ?? fetch;
    let upstream: Response;
    try {
      upstream = await fetchFn(`${baseUrl}/models`, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(8000),
      });
    } catch {
      fail(
        "upstream_unavailable",
        "无法连接到服务商 /models 接口，请检查 Base URL 与网络",
      );
    }
    if (!upstream!.ok) {
      fail(
        "upstream_unavailable",
        `获取模型列表失败（HTTP ${upstream!.status}），请检查 Base URL 或 API Key`,
      );
    }
    const data: any = await upstream!.json().catch(() => null);
    const rows = Array.isArray(data?.data)
      ? data.data
      : Array.isArray(data?.models)
        ? data.models
        : [];
    const models = [
      ...new Set<string>(
        rows
          .map((r: any) => (typeof r === "string" ? r : r?.id || r?.name))
          .filter(
            (x: any): x is string =>
              typeof x === "string" && x.trim().length > 0,
          ),
      ),
    ].slice(0, 200);
    return json(res, 200, { models });
  }
  if (path === "/admin/api/providers" && method === "GET") {
    return json(res, 200, {
      revision: configs.revision,
      providers: serializeProviders(),
    });
  }
  if (path === "/admin/api/providers" && method === "PUT") {
    const payload = await body(req);
    const id =
      typeof payload?.id === "string" ? payload.id.trim().toLowerCase() : "";
    if (!/^[a-z0-9][a-z0-9_-]{0,47}$/.test(id))
      fail(
        "invalid_config",
        "渠道 ID 仅允许小写字母、数字、下划线或连字符（最长 48 位）",
      );
    const name = typeof payload?.name === "string" ? payload.name.trim() : "";
    const baseUrl =
      typeof payload?.baseUrl === "string" ? payload.baseUrl.trim() : "";
    if (baseUrl && isSelfGatewayUrl(baseUrl, configs.value.port))
      fail("invalid_config", "不能将 Cortex 自身地址配置为上游服务商");
    const enabled = payload?.enabled !== false;
    const rawModels = Array.isArray(payload?.models)
      ? [
          ...new Set<string>(
            payload.models
              .filter((m: any) => typeof m === "string")
              .map((m: string) => m.trim())
              .filter(Boolean),
          ),
        ]
      : null;
    const defaultModel =
      (typeof payload?.defaultModel === "string" &&
        payload.defaultModel.trim()) ||
      (rawModels?.length ? rawModels[0] : "");
    const existing = configs.value.providers?.[id];
    const apiKeyEnv =
      (typeof payload?.apiKeyEnv === "string" && payload.apiKeyEnv.trim()) ||
      existing?.apiKeyEnv ||
      `CORTEX_PROVIDER_${id.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_KEY`;
    if (typeof payload?.apiKey === "string" && payload.apiKey.trim()) {
      await upsertEnvVar(apiKeyEnv, payload.apiKey.trim());
    } else if (payload?.clearApiKey === true) {
      await upsertEnvVar(apiKeyEnv, "");
    }
    const nextProviders = {
      ...(configs.value.providers ?? {}),
      [id]: {
        name,
        baseUrl,
        enabled,
        apiKeyEnv,
        ...(defaultModel ? { defaultModel } : {}),
        ...(rawModels !== null
          ? { models: rawModels }
          : existing?.models
            ? { models: existing.models }
            : {}),
      },
    };
    const expectedRevision = Number.isInteger(payload?.revision)
      ? payload.revision
      : configs.revision;
    await configs.updateProviders(nextProviders, expectedRevision);
    syncProviderAdapters();
    return json(res, 200, {
      revision: configs.revision,
      providers: serializeProviders(),
    });
  }
  if (path.startsWith("/admin/api/providers/") && method === "DELETE") {
    const id = decodeURIComponent(
      path.slice("/admin/api/providers/".length),
    ).trim();
    const currentProviders = { ...(configs.value.providers ?? {}) };
    if (!Object.hasOwn(currentProviders, id))
      fail("model_unavailable", "未找到对应的直连渠道");
    const adapterId = `openai:${id}`;
    for (const [alias, route] of Object.entries(
      configs.value.aliases ?? {},
    ) as [string, any][]) {
      if (
        route.adapter === adapterId ||
        (Array.isArray(route.stages) &&
          route.stages.some((st: any) => st.adapter === adapterId))
      ) {
        fail(
          "provider_conflict",
          `渠道「${id}」正被模型「${alias}」引用，请先修改或删除相关模型映射`,
        );
      }
    }
    delete currentProviders[id];
    const revParam = Number(url.searchParams.get("revision"));
    const expectedRevision =
      Number.isInteger(revParam) && revParam > 0 ? revParam : configs.revision;
    await configs.updateProviders(currentProviders, expectedRevision);
    syncProviderAdapters();
    return json(res, 200, {
      revision: configs.revision,
      deleted: id,
      providers: serializeProviders(),
    });
  }

  // --- Telemetry: Requests, Stats, Analytics, Routing ---
  if (path === "/admin/api/requests" && method === "GET") {
    return json(res, 200, {
      requests: store.recent().map((request: any) => ({
        ...request,
        ...(request.error_code
          ? {
              recovery: failureAdvice(
                request.error_code,
                request.error_reason,
                (() => {
                  try {
                    const shape = JSON.parse(request.request_shape || "{}");
                    return {
                      backendCompleted: shape.backend_completed === 1,
                      clientContentExposed: shape.client_content_exposed !== 0,
                    };
                  } catch {
                    return undefined;
                  }
                })(),
              ),
            }
          : {}),
      })),
    });
  }
  if (path === "/admin/api/stats" && method === "GET") {
    const rangeParam = url.searchParams.get("range") || "30d";
    const now = new Date();
    const startOfToday = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate(),
    );
    const range: { from?: string; to?: string } =
      rangeParam === "today"
        ? { from: startOfToday.toISOString() }
        : rangeParam === "yesterday"
          ? {
              from: new Date(startOfToday.getTime() - 86400000).toISOString(),
              to: startOfToday.toISOString(),
            }
          : rangeParam === "7d"
            ? {
                from: new Date(
                  startOfToday.getTime() - 6 * 86400000,
                ).toISOString(),
              }
            : { from: new Date(Date.now() - 30 * 86400000).toISOString() };
    const stats = store.stats(range);
    return json(res, 200, {
      ...stats,
      range: ["today", "yesterday", "7d", "30d"].includes(rangeParam)
        ? rangeParam
        : "30d",
      active: scheduler.active,
      queued: scheduler.queue.length,
      scheduling: {
        ...scheduler.snapshot(),
        totalLimit: concurrency,
        backendLimits: Object.fromEntries(
          VALID_ADAPTERS.map((id) => [id, concurrency]),
        ),
        backendPolicies: executionPolicies,
        queueTimeoutMs: concurrency === null ? null : 120000,
        requestTimeoutMs: requestBudgetMs,
      },
      usageStatus: stats.usage_reported_requests
        ? "reported"
        : stats.usage_partial_requests
          ? "partial"
          : "unavailable",
    });
  }
  if (path === "/admin/api/usage-analytics" && method === "GET") {
    const daysParam = Number(url.searchParams.get("days") || "365");
    return json(res, 200, store.usageAnalytics(daysParam));
  }
  if (path === "/admin/api/routing-status" && method === "GET") {
    return json(res, 200, routingPool.snapshot());
  }
  if (path === "/admin/api/routing/decisions" && method === "GET") {
    const limitParam = Number(url.searchParams.get("limit") || "50");
    const limit = Number.isFinite(limitParam) ? limitParam : 50;
    return json(res, 200, {
      decisions:
        typeof routingPool.getRecentDecisions === "function"
          ? routingPool.getRecentDecisions(limit)
          : [],
      snapshot: routingPool.snapshot(),
    });
  }
  if (path === "/admin/api/privacy" && method === "GET") {
    const snapshot = configs.snapshot();
    return json(res, 200, {
      privacy: privacyPolicyView(resolvePrivacyPolicy(snapshot.config)),
      revision: snapshot.revision,
      legacy: privacyLegacyActive(snapshot.config),
      engine: privacyEngineStatus(),
      stats: privacyStatsFor(store),
    });
  }
  if (path === "/admin/api/privacy" && method === "PUT") {
    const payload = await body(req);
    if (!payload || typeof payload !== "object" || Array.isArray(payload))
      return json(res, 400, {
        error: {
          code: "invalid_privacy_policy",
          message: "请求体必须是对象",
        },
      });
    const extraTop = Object.keys(payload).filter(
      (key) => key !== "privacy" && key !== "revision",
    );
    if (extraTop.length)
      return json(res, 400, {
        error: {
          code: extraTop.some((key) => PRIVACY_KEY_FIELDS.has(key))
            ? "privacy_key_import_forbidden"
            : "invalid_privacy_policy",
          message: "请求体仅支持 privacy、revision",
        },
      });
    const policyError = privacyPolicyPayloadError(payload.privacy);
    if (policyError) return json(res, 400, { error: policyError });
    if (!Number.isSafeInteger(payload.revision))
      return json(res, 400, {
        error: {
          code: "invalid_revision",
          message: "保存隐私策略必须携带当前 revision，请刷新后重试",
        },
      });
    let normalized: any;
    try {
      normalized = normalizePrivacyPolicy(
        payload.privacy,
        configs.value?.privacyMasking,
      );
    } catch {
      return json(res, 400, {
        error: {
          code: "invalid_privacy_policy",
          message: "隐私配置无效",
        },
      });
    }
    const expectedRevision = payload.revision;
    try {
      const updated = await configs.updatePrivacy(normalized, expectedRevision);
      return json(res, 200, {
        privacy: privacyPolicyView(resolvePrivacyPolicy(updated.config)),
        revision: updated.revision,
      });
    } catch (error: any) {
      const conflict = error?.code === "config_conflict";
      return json(res, conflict ? 409 : 400, {
        error: {
          code: conflict ? "config_conflict" : "invalid_privacy_policy",
          message: conflict
            ? "配置已被其他操作更新，请重新加载后再保存"
            : "隐私配置无效",
        },
      });
    }
  }
  if (path === "/admin/api/privacy/preview" && method === "POST") {
    const payload = await body(req);
    if (!payload || typeof payload !== "object" || Array.isArray(payload))
      return json(res, 400, {
        error: { code: "invalid_request", message: "请求体必须是对象" },
      });
    const extraTop = Object.keys(payload).filter(
      (key) => key !== "privacy" && key !== "text",
    );
    if (extraTop.length)
      return json(res, 400, {
        error: {
          code: extraTop.some((key) => PRIVACY_KEY_FIELDS.has(key))
            ? "privacy_key_import_forbidden"
            : "invalid_request",
          message: "请求体仅支持 privacy、text",
        },
      });
    const policyError = privacyPolicyPayloadError(payload.privacy);
    if (policyError) return json(res, 400, { error: policyError });
    if (typeof payload.text !== "string")
      return json(res, 400, {
        error: { code: "invalid_preview_text", message: "text 必须是字符串" },
      });
    if (payload.text.length > 200_000)
      return json(res, 400, {
        error: {
          code: "privacy_preview_too_large",
          message: "预览文本过长",
        },
      });
    let normalized: any;
    try {
      normalized = normalizePrivacyPolicy(payload.privacy);
    } catch {
      return json(res, 400, {
        error: {
          code: "invalid_privacy_policy",
          message: "隐私配置无效",
        },
      });
    }
    try {
      const tempKeyring = PrivacyKeyring.generate(1);
      const session = await createPrivacySession(
        { ...normalized, keyring: tempKeyring },
        "admin-preview",
        false,
      );
      const masked = session.mask(payload.text);
      const restored = session.restore(masked, "text");
      return json(res, 200, {
        masked,
        restored,
        counts: { ...session.counts },
        restore: {
          highRiskRestored: true,
          note: "发往上游前自动加密脱敏，模型返回（正文与工具参数）时全部自动还原。",
        },
        attachmentsBlocked: Boolean(normalized.enabled),
      });
    } catch (error: any) {
      const code =
        typeof error?.code === "string" ? error.code : "privacy_preview_failed";
      return json(res, code === "privacy_engine_unavailable" ? 503 : 400, {
        error: {
          code,
          message: privacyPreviewError(code),
        },
      });
    }
  }
  if (path === "/admin/api/privacy-masking" && method === "PUT") {
    const payload = await body(req);
    if (!payload || typeof payload !== "object" || Array.isArray(payload))
      return json(res, 400, {
        error: { code: "invalid_request", message: "请求体必须是对象" },
      });
    const extra = Object.keys(payload).filter(
      (key) => key !== "enabled" && key !== "revision",
    );
    if (extra.length)
      return json(res, 400, {
        error: {
          code: "invalid_request",
          message: "请求体仅支持 enabled、revision",
        },
      });
    if (typeof payload.enabled !== "boolean")
      return json(res, 400, {
        error: { code: "invalid_request", message: "enabled 必须是布尔值" },
      });
    if (!Number.isSafeInteger(payload.revision))
      return json(res, 400, {
        error: {
          code: "invalid_revision",
          message: "修改开关必须携带当前 revision，请刷新后重试",
        },
      });
    let updated: any;
    try {
      updated = await configs.updatePrivacyMasking(
        payload.enabled,
        payload.revision,
      );
    } catch (error: any) {
      const conflict = error?.code === "config_conflict";
      return json(res, conflict ? 409 : 400, {
        error: {
          code: conflict ? "config_conflict" : "invalid_privacy_policy",
          message: conflict
            ? "配置已被其他操作更新，请重新加载后再保存"
            : "隐私配置无效，无法切换开关",
        },
      });
    }
    return json(res, 200, {
      privacyMasking: Boolean(updated.config.privacyMasking),
      revision: updated.revision,
    });
  }
  return json(res, 404, { error: { code: "not_found" } });
}
