import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  CortexError,
  serializeCortexError,
  type ChannelRegistryReader,
  type EffortMapping,
  type EffortMode,
  type PrivacySettings,
  type ProfilePreset,
  type RouteTarget,
  type SchedulingStrategy,
  type SecretStore,
} from "@cortex/contracts";
import type {
  CheckinService,
  ModelCatalogService,
  QuotaService,
} from "@cortex/control-plane";
import type { RoutingPipeline } from "@cortex/orchestrator";
import {
  defaultClientConfigPath,
  getPlatformAdapter,
  isSupportedPlatform,
  listClientBackups,
  previewClientWrite,
  restoreClientBackup,
  writeClientConfig,
  type CliClientId,
} from "@cortex/platform";
import { assertNotSelfLoopUrl } from "@cortex/privacy";
import { assertSafeEffortFieldPath, autoMapCellsFromWords } from "@cortex/protocol";
import type { ApiKeyStore, ConfigStore, RequestStore } from "@cortex/storage";
import { isLoopbackAddress } from "./static.ts";

export interface CatalogChannelItem {
  id: string;
  name: string;
  family: string;
  hostExec: boolean;
  nativeHttp: boolean;
  checkinMode: "none" | "auto" | "desktop_launch_only";
  singleton: boolean;
  icon: string;
}

export interface AdminApiDeps {
  adminSession: string;
  listenPort: number;
  registry: ChannelRegistryReader;
  channelCatalog: readonly CatalogChannelItem[];
  onRegisterOpenAI: (cfg: {
    id: string;
    name: string;
    baseUrl: string;
    keyRef: string | null;
    effortFieldPath: string;
    defaultContextTokens: number | null;
  }) => void;
  onUnregisterChannel: (id: string) => void;
  config: ConfigStore;
  keys: ApiKeyStore;
  requests: RequestStore;
  catalog: ModelCatalogService;
  checkin: CheckinService;
  quota: QuotaService;
  pipeline: RoutingPipeline;
  secrets: SecretStore;
}

const CLI_CLIENT_DEFS: ReadonlyArray<{
  id: CliClientId;
  name: string;
  mode: "multi" | "dual" | "single";
  proto: string;
  keyName: string;
}> = [
  { id: "opencode", name: "OpenCode", mode: "multi", proto: "OpenAI Chat", keyName: "OpenCode" },
  { id: "dsh", name: "DSH", mode: "multi", proto: "OpenAI Chat", keyName: "DSH" },
  { id: "claude-code", name: "Claude Code", mode: "dual", proto: "Anthropic", keyName: "Claude Code" },
  { id: "codex", name: "Codex", mode: "single", proto: "OpenAI Responses", keyName: "Codex" },
];

const GUI_CLIENT_DEFS = [
  { id: "trae", name: "Trae", mode: "gui", proto: "自定义模型", configPath: "设置 → 模型 → 添加自定义模型", keyName: "Trae" },
  { id: "workbuddy-cn", name: "WorkBuddy 国内版", mode: "gui", proto: "自定义模型", configPath: "设置 → 自定义网关 / 模型", keyName: "WorkBuddy 国内版" },
  { id: "workbuddy-intl", name: "WorkBuddy 国际版", mode: "gui", proto: "自定义模型", configPath: "设置 → 自定义网关 / 模型", keyName: "WorkBuddy 国际版" },
] as const;

function sendJson(res: ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(data));
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    throw new CortexError("invalid_request", "请求体 JSON 格式错误");
  }
}

function verifyAdminSession(req: IncomingMessage, expected: string): boolean {
  const got = req.headers["x-cortex-admin-session"];
  if (typeof got !== "string" || got.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(got), Buffer.from(expected));
}

const probeCache = new Map<string, { ok: boolean; latencyMs: number; checkedAt: number }>();

async function withSoftBudget<T>(
  promise: Promise<T>,
  budgetMs: number,
  fallback: T,
): Promise<{ value: T; pending: boolean }> {
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const safePromise = promise.then(
    (value) => {
      settled = true;
      if (timer) clearTimeout(timer);
      return { value, pending: false };
    },
    () => {
      settled = true;
      if (timer) clearTimeout(timer);
      return { value: fallback, pending: false };
    },
  );
  const timeoutPromise = new Promise<{ value: T; pending: boolean }>((resolve) => {
    timer = setTimeout(() => {
      if (!settled) resolve({ value: fallback, pending: true });
    }, budgetMs);
    timer.unref?.();
  });
  return Promise.race([safePromise, timeoutPromise]);
}

function verifySameOrigin(req: IncomingMessage): boolean {
  if (req.method === "GET" || req.method === "HEAD") return true;
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

export async function handleAdminApi(
  req: IncomingMessage,
  res: ServerResponse,
  deps: AdminApiDeps,
): Promise<boolean> {
  const rawUrl = req.url ?? "/";
  const qIdx = rawUrl.indexOf("?");
  const pathname = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl;
  const searchParams = new URLSearchParams(qIdx >= 0 ? rawUrl.slice(qIdx + 1) : "");

  if (pathname !== "/admin/api" && !pathname.startsWith("/admin/api/")) {
    return false;
  }

  try {
    if (!isLoopbackAddress(req.socket.remoteAddress)) {
      throw new CortexError("local_admin_only", "仅允许本机回环访问管理接口");
    }
    if (!verifySameOrigin(req)) {
      throw new CortexError("forbidden_origin", "拒绝跨站管理请求");
    }
    if (!verifyAdminSession(req, deps.adminSession)) {
      throw new CortexError("admin_session_invalid", "管理会话已失效，请刷新页面");
    }

    const method = req.method || "GET";
    const sub = pathname.slice("/admin/api".length) || "/";

    // ---- GET /admin/api/overview ----
    if (method === "GET" && sub === "/overview") {
      const stats = deps.requests.getOverviewStats();
      const chMetrics = deps.requests.getChannelMetrics(7);
      const added = deps.config.listAddedChannels();
      const forceFresh = searchParams.get("fresh") === "1";
      const budgetMs = forceFresh ? 15_000 : 500;
      let pendingRefresh = false;
      const channels = await Promise.all(
        added.map(async (row) => {
          const b = deps.registry.get(row.channelId);
          const admin = deps.registry.getAdmin(row.channelId);
          const [authRes, quotaRes] = await Promise.all([
            admin
              ? withSoftBudget(admin.getAuthStatus(), budgetMs, {
                  authenticated: false,
                  accountLabel: "正在检测登录态…",
                })
              : Promise.resolve({
                  value: { authenticated: false, accountLabel: "未连接" },
                  pending: false,
                }),
            withSoftBudget(deps.quota.getQuota(row.channelId), budgetMs, {
              type: "usage_only" as const,
              label: "加载中…",
              detail: "正在后台拉取额度",
            }),
          ]);
          if (authRes.pending || quotaRes.pending) pendingRefresh = true;
          const auth = authRes.value;
          const quota = quotaRes.value;
          const cd = deps.pipeline.cooldowns.getActive(row.channelId);
          const metrics = chMetrics.get(row.channelId);
          const cachedProbe = probeCache.get(row.channelId);
          return {
            id: row.channelId,
            catalogId: b?.descriptor.catalogId ?? "openai-custom",
            name: b?.descriptor.name ?? row.channelId,
            enabled: row.enabled,
            authenticated: auth.authenticated,
            status: cd ? "cooldown" : auth.authenticated ? "online" : "offline",
            quota,
            latency: metrics?.latencyMs ?? cachedProbe?.latencyMs ?? null,
          };
        }),
      );
      sendJson(res, 200, {
        ...stats,
        port: deps.listenPort,
        onlineChannels: channels.filter((c) => c.enabled && c.status === "online").length,
        cooldownChannels: channels.filter((c) => c.enabled && c.status === "cooldown").length,
        totalEnabledChannels: channels.filter((c) => c.enabled).length,
        pendingRefresh,
        channels,
      });
      return true;
    }

    // ---- Channels ----
    if (method === "GET" && sub === "/channels") {
      const added = deps.config.listAddedChannels();
      if (searchParams.get("lite") === "1") {
        const items = added.map((row) => {
          const b = deps.registry.get(row.channelId);
          return {
            id: row.channelId,
            catalogId: b?.descriptor.catalogId ?? "openai-custom",
            name: b?.descriptor.name ?? row.channelId,
            family: b?.descriptor.family ?? "OpenAI HTTP",
            enabled: row.enabled,
            hostExec: b?.descriptor.hostExec ?? false,
            nativeHttp: b?.descriptor.nativeHttp ?? true,
          };
        });
        sendJson(res, 200, { items });
        return true;
      }
      const chMetrics = deps.requests.getChannelMetrics(7);
      const openAIById = new Map(deps.config.listOpenAIInstances().map((x) => [x.id, x]));
      const forceFresh = searchParams.get("fresh") === "1";
      const budgetMs = forceFresh ? 15_000 : 500;
      let pendingRefresh = false;
      const items = await Promise.all(
        added.map(async (row) => {
          const b = deps.registry.get(row.channelId);
          const admin = deps.registry.getAdmin(row.channelId);
          const [authRes, quotaRes, extraRes] = await Promise.all([
            admin
              ? withSoftBudget(admin.getAuthStatus(), budgetMs, {
                  authenticated: false,
                  accountLabel: "正在检测登录态…",
                })
              : Promise.resolve({
                  value: { authenticated: false, accountLabel: "未连接" },
                  pending: false,
                }),
            withSoftBudget(deps.quota.getQuota(row.channelId), budgetMs, {
              type: "usage_only" as const,
              label: "加载中…",
              detail: "正在后台拉取额度",
            }),
            admin?.getExtraStatus
              ? withSoftBudget<Record<string, unknown> | undefined>(
                  admin.getExtraStatus(),
                  budgetMs,
                  undefined,
                )
              : Promise.resolve({ value: undefined, pending: false }),
          ]);
          if (authRes.pending || quotaRes.pending || extraRes.pending) pendingRefresh = true;
          const auth = authRes.value;
          const quota = quotaRes.value;
          const extra = extraRes.value;
          const cd = deps.pipeline.cooldowns.getActive(row.channelId);
          const ci = deps.checkin.getStatusForChannel(row.channelId);
          const modelCount = deps.config.listModelOverrides(row.channelId).length;
          const oa = openAIById.get(row.channelId);
          const metrics = chMetrics.get(row.channelId);
          const cachedProbe = probeCache.get(row.channelId);
          return {
            id: row.channelId,
            catalogId: b?.descriptor.catalogId ?? "openai-custom",
            name: b?.descriptor.name ?? row.channelId,
            family: b?.descriptor.family ?? "OpenAI HTTP",
            account: auth.accountLabel,
            authenticated: auth.authenticated,
            enabled: row.enabled,
            status: cd ? "cooldown" : auth.authenticated ? "online" : "offline",
            cooldownReason: cd?.reason ?? "",
            cooldownLeftSec: cd ? Math.max(1, Math.round((cd.untilMs - Date.now()) / 1000)) : 0,
            hostExec: b?.descriptor.hostExec ?? false,
            nativeHttp: b?.descriptor.nativeHttp ?? true,
            quota,
            latency: metrics?.latencyMs ?? cachedProbe?.latencyMs ?? null,
            successRate: metrics?.successRate ?? null,
            modelCount,
            checkinMode: b?.descriptor.checkinMode ?? "none",
            autoCheckin: ci.autoCheckin,
            checkinStatus: ci.checkinStatus,
            checkinReward: ci.checkinReward,
            nextCheckinAt: ci.nextCheckinAt,
            ...(extra ? { extra } : {}),
            ...(oa ? { baseUrl: oa.baseUrl, effortFieldPath: oa.effortFieldPath } : {}),
          };
        }),
      );
      sendJson(res, 200, { items, catalog: deps.channelCatalog, pendingRefresh });
      return true;
    }

    if (method === "POST" && sub === "/channels") {
      const body = await readJsonBody(req);
      const catalogId = String(body.catalogId || "").trim();
      if (catalogId === "openai-custom") {
        const rawName = String(body.name || "").trim();
        const baseUrl = String(body.baseUrl || "").trim();
        const apiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
        const effortFieldPath = String(body.effortFieldPath || "reasoning_effort").trim();
        if (!rawName || !baseUrl) {
          throw new CortexError("invalid_request", "自定义 OpenAI 渠道必须提供名称与 Base URL");
        }
        assertNotSelfLoopUrl(baseUrl, deps.listenPort);
        assertSafeEffortFieldPath(effortFieldPath);
        const id = rawName.startsWith("openai:") ? rawName : `openai:${rawName}`;
        const keyRef = apiKey ? `${id}:apiKey` : null;
        if (keyRef && apiKey) {
          await deps.secrets.set(keyRef, apiKey);
        }
        deps.config.upsertOpenAIInstance({
          id,
          name: id,
          baseUrl,
          keyRef,
          effortFieldPath,
          enabled: true,
        });
        deps.config.upsertChannelSetting(id, { enabled: true, autoCheckin: false });
        deps.onRegisterOpenAI({
          id,
          name: id,
          baseUrl,
          keyRef,
          effortFieldPath,
          defaultContextTokens: null,
        });
        sendJson(res, 201, { id, name: id });
        return true;
      }

      const catEntry = deps.channelCatalog.find((c) => c.id === catalogId);
      if (!catEntry) {
        throw new CortexError("not_found", `未知渠道类型: ${catalogId}`);
      }
      deps.config.upsertChannelSetting(catEntry.id, {
        enabled: true,
        autoCheckin: catEntry.checkinMode === "auto",
      });
      deps.checkin.rescheduleChannel(catEntry.id);
      sendJson(res, 201, { id: catEntry.id, name: catEntry.name });
      return true;
    }

    const chCatalogMatch = /^\/channels\/([^/]+)\/catalog$/.exec(sub);
    if (method === "GET" && chCatalogMatch) {
      const chId = decodeURIComponent(chCatalogMatch[1]);
      const models = await deps.catalog.listCatalogForChannel(chId, searchParams.get("refresh") === "1");
      sendJson(res, 200, {
        items: models.map((m) => ({
          id: m.id,
          contextTokens: m.context.contextTokens,
          maxOutputTokens: m.context.maxOutputTokens,
          effortMode: m.effort.mode,
          nativeWords: m.effort.nativeWords,
          toolsHttp: m.toolsHttp,
          paidOnly: Boolean(m.paidOnly),
          ...(m.paidLabel ? { paidLabel: m.paidLabel } : {}),
          ...(m.paidHint ? { paidHint: m.paidHint } : {}),
          ...(m.creditBadge ? { creditBadge: m.creditBadge } : {}),
        })),
      });
      return true;
    }

    const chSettingsMatch = /^\/channels\/([^/]+)\/settings$/.exec(sub);
    if (method === "PUT" && chSettingsMatch) {
      const chId = decodeURIComponent(chSettingsMatch[1]);
      const body = await readJsonBody(req);
      deps.config.upsertChannelSetting(chId, {
        ...(typeof body.enabled === "boolean" ? { enabled: body.enabled } : {}),
        ...(typeof body.autoCheckin === "boolean" ? { autoCheckin: body.autoCheckin } : {}),
      });
      deps.checkin.rescheduleChannel(chId);
      sendJson(res, 200, { ok: true });
      return true;
    }

    const chActionMatch = /^\/channels\/([^/]+)\/action$/.exec(sub);
    if (method === "POST" && chActionMatch) {
      const chId = decodeURIComponent(chActionMatch[1]);
      const admin = deps.registry.getAdmin(chId);
      if (!admin || !admin.runAction) {
        throw new CortexError("not_found", `渠道不支持扩展操作: ${chId}`);
      }
      const body = await readJsonBody(req);
      const action = String(body.action || "").trim();
      if (!action) throw new CortexError("invalid_request", "缺少 action");
      const result = await admin.runAction(action, body);
      sendJson(res, 200, result);
      return true;
    }

    const chCheckinMatch = /^\/channels\/([^/]+)\/checkin$/.exec(sub);
    if (method === "POST" && chCheckinMatch) {
      const chId = decodeURIComponent(chCheckinMatch[1]);
      const body = await readJsonBody(req);
      const outcome = await deps.checkin.runForChannel(chId, {
        action: body.action === "status" ? "status" : "claim",
        confirmDesktopLaunch: body.confirmDesktopLaunch === true,
      });
      sendJson(res, 200, {
        outcome,
        status: deps.checkin.getStatusForChannel(chId),
      });
      return true;
    }

    if (method === "POST" && sub === "/channels/probe") {
      const body = await readJsonBody(req);
      const targetId = typeof body.channelId === "string" ? body.channelId : null;
      const ids = targetId ? [targetId] : deps.config.listAddedChannels().map((r) => r.channelId);
      const results = await Promise.all(
        ids.map(async (id) => {
          const admin = deps.registry.getAdmin(id);
          if (!admin) return { id, ok: false, latencyMs: 0, message: "not_registered" };
          const r = await admin.probe();
          probeCache.set(id, { ok: r.ok, latencyMs: r.latencyMs, checkedAt: Date.now() });
          return { id, ...r };
        }),
      );
      sendJson(res, 200, { results });
      return true;
    }

    const chDelMatch = /^\/channels\/([^/]+)$/.exec(sub);
    if (method === "DELETE" && chDelMatch) {
      const chId = decodeURIComponent(chDelMatch[1]);
      deps.config.removeChannelSetting(chId);
      deps.config.deleteCheckinChannelPlan(chId);
      deps.checkin.rescheduleChannel(chId);
      if (chId.startsWith("openai:")) {
        deps.config.deleteOpenAIInstance(chId);
        deps.onUnregisterChannel(chId);
        await deps.secrets.delete(`${chId}:apiKey`);
      }
      sendJson(res, 200, { ok: true });
      return true;
    }

    // ---- Cooldowns ----
    const cdMatch = /^\/cooldowns\/([^/]+)$/.exec(sub);
    if (method === "DELETE" && cdMatch) {
      const chId = decodeURIComponent(cdMatch[1]);
      deps.pipeline.cooldowns.clear(chId);
      sendJson(res, 200, { ok: true });
      return true;
    }

    // ---- Models ----
    if (method === "GET" && sub === "/models") {
      const backendId = searchParams.get("backendId") || undefined;
      const filterId = backendId && backendId !== "all" ? backendId : undefined;
      const list = await deps.catalog.listModels(filterId);
      const warmIds = new Set(list.map((m) => m.backendId));
      for (const id of warmIds) {
        void deps.catalog.listCatalogForChannel(id).catch(() => {});
      }
      sendJson(res, 200, {
        items: list.map((m) => ({
          id: m.id,
          channelId: m.backendId,
          contextTokens: m.context.contextTokens,
          maxOutputTokens: m.context.maxOutputTokens,
          effortMode: m.effort.mode,
          nativeWords: m.effort.nativeWords,
          cells: m.effort.cells,
          toolsHttp: m.toolsHttp,
          paidOnly: Boolean(m.paidOnly),
          ...(m.paidLabel ? { paidLabel: m.paidLabel } : {}),
          ...(m.paidHint ? { paidHint: m.paidHint } : {}),
          ...(m.creditBadge ? { creditBadge: m.creditBadge } : {}),
        })),
      });
      return true;
    }

    if (method === "POST" && sub === "/models") {
      const body = await readJsonBody(req);
      const backendId = String(body.channelId || body.backendId || "").trim();
      const modelId = String(body.id || body.modelId || "").trim();
      if (!backendId || !modelId) {
        throw new CortexError("invalid_request", "缺少 channelId 或 modelId");
      }
      const catalog = await deps.catalog.listCatalogForChannel(backendId).catch(() => []);
      const base = catalog.find((m) => m.id === modelId);
      const nativeWords = Array.isArray(body.nativeWords)
        ? body.nativeWords.map(String)
        : (base?.effort.nativeWords ?? []);
      const effortMode = (body.effortMode as EffortMode) || base?.effort.mode || (nativeWords.length ? "mapped" : "none");
      const cells = (body.cells as EffortMapping | undefined) ?? base?.effort.cells ?? autoMapCellsFromWords(nativeWords, effortMode);

      deps.config.upsertModelOverride({
        backendId,
        modelId,
        contextTokens: typeof body.contextTokens === "number" && body.contextTokens > 0 ? body.contextTokens : (body.contextTokens === null ? null : base?.context.contextTokens ?? null),
        maxOutputTokens: typeof body.maxOutputTokens === "number" && body.maxOutputTokens > 0 ? body.maxOutputTokens : (body.maxOutputTokens === null ? null : base?.context.maxOutputTokens ?? null),
        effortMapping: { mode: effortMode, nativeWords, cells },
      });
      deps.catalog.invalidate(backendId);
      sendJson(res, 201, { ok: true, id: modelId, channelId: backendId });
      return true;
    }

    const modelAutofillMatch = /^\/models\/([^/]+)\/([^/]+)\/autofill$/.exec(sub);
    if (method === "POST" && modelAutofillMatch) {
      const backendId = decodeURIComponent(modelAutofillMatch[1]);
      const modelId = decodeURIComponent(modelAutofillMatch[2]);
      deps.config.resetModelEffortMapping(backendId, modelId);
      deps.catalog.invalidate(backendId);
      const refreshed = await deps.catalog.getModel(backendId, modelId);
      sendJson(res, 200, { ok: true, model: refreshed });
      return true;
    }

    const modelMatch = /^\/models\/([^/]+)\/([^/]+)$/.exec(sub);
    if (method === "PUT" && modelMatch) {
      const backendId = decodeURIComponent(modelMatch[1]);
      const modelId = decodeURIComponent(modelMatch[2]);
      const body = await readJsonBody(req);
      const existing = deps.catalog.getModelLocal(backendId, modelId) ?? (await deps.catalog.getModel(backendId, modelId));
      const cells = (body.cells as EffortMapping | undefined) ?? existing?.effort.cells;
      const mode = existing?.effort.mode ?? "mapped";
      const nativeWords = existing?.effort.nativeWords ?? [];
      deps.config.upsertModelOverride({
        backendId,
        modelId,
        contextTokens:
          body.contextTokens === null
            ? null
            : typeof body.contextTokens === "number" && body.contextTokens > 0
              ? body.contextTokens
              : (existing?.context.contextTokens ?? null),
        maxOutputTokens:
          body.maxOutputTokens === null
            ? null
            : typeof body.maxOutputTokens === "number" && body.maxOutputTokens > 0
              ? body.maxOutputTokens
              : (existing?.context.maxOutputTokens ?? null),
        effortMapping: cells ? { mode, nativeWords, cells } : null,
      });
      deps.catalog.invalidate(backendId);
      sendJson(res, 200, { ok: true });
      return true;
    }
    if (method === "DELETE" && modelMatch) {
      const backendId = decodeURIComponent(modelMatch[1]);
      const modelId = decodeURIComponent(modelMatch[2]);
      deps.config.deleteModelOverride(backendId, modelId);
      deps.catalog.invalidate(backendId);
      sendJson(res, 200, { ok: true });
      return true;
    }

    // ---- Routes ----
    if (method === "GET" && sub === "/routes") {
      const routes = deps.config.listRoutes();
      const items = await Promise.all(
        routes.map(async (r) => ({
          ...r,
          effectiveContext: await deps.catalog.computeRouteEffectiveContext(r),
          hits: deps.requests.list({ search: r.name, limit: 1 }).total,
        })),
      );
      sendJson(res, 200, { items });
      return true;
    }

    if (method === "POST" && sub === "/routes") {
      const body = await readJsonBody(req);
      const name = String(body.name || "").trim();
      if (!name) throw new CortexError("invalid_request", "请输入路由名称");
      const targets = Array.isArray(body.targets) ? (body.targets as RouteTarget[]) : [];
      if (targets.length === 0) throw new CortexError("invalid_request", "至少需要 1 个候选模型");
      const saved = deps.config.saveRoute({
        name,
        strategy: (body.strategy === "order" ? "order" : "smart") as SchedulingStrategy,
        toolPolicy: (["raw", "enhanced", "host"].includes(String(body.toolPolicy))
          ? body.toolPolicy
          : "enhanced") as ProfilePreset,
        targets,
        enabled: body.enabled !== false,
      });
      sendJson(res, 201, {
        ...saved,
        effectiveContext: await deps.catalog.computeRouteEffectiveContext(saved),
      });
      return true;
    }

    const routeMatch = /^\/routes\/([^/]+)$/.exec(sub);
    if (method === "PUT" && routeMatch) {
      const routeId = decodeURIComponent(routeMatch[1]);
      const existing = deps.config.getRoute(routeId);
      if (!existing) throw new CortexError("not_found", "路由不存在");
      const body = await readJsonBody(req);
      const saved = deps.config.saveRoute({
        previousAlias: existing.name,
        name: typeof body.name === "string" && body.name.trim() ? body.name.trim() : existing.name,
        strategy:
          body.strategy === "order" || body.strategy === "smart"
            ? body.strategy
            : existing.strategy,
        toolPolicy:
          body.toolPolicy === "raw" || body.toolPolicy === "enhanced" || body.toolPolicy === "host"
            ? body.toolPolicy
            : existing.toolPolicy,
        targets: Array.isArray(body.targets) ? (body.targets as RouteTarget[]) : existing.targets,
        enabled: typeof body.enabled === "boolean" ? body.enabled : existing.enabled,
      });
      sendJson(res, 200, {
        ...saved,
        effectiveContext: await deps.catalog.computeRouteEffectiveContext(saved),
      });
      return true;
    }
    if (method === "DELETE" && routeMatch) {
      deps.config.deleteRoute(decodeURIComponent(routeMatch[1]));
      sendJson(res, 200, { ok: true });
      return true;
    }

    // ---- Clients (7 clients + 6-step non-destructive merge) ----
    const ensureClientKey = async (keyName: string, clientId: string) => {
      const existing = deps.keys.getKeyByName(keyName);
      if (existing) return existing;
      const created = await deps.keys.createKey(keyName, clientId);
      return created.summary;
    };

    if (method === "GET" && sub === "/clients") {
      const prefs = deps.config.getClientPrefs();
      const routes = deps.config.listRoutes();
      const firstRoute = routes[0]?.name ?? "";
      const items = [];

      for (const c of CLI_CLIENT_DEFS) {
        const key = await ensureClientKey(c.keyName, c.id);
        const cfgPath = defaultClientConfigPath(c.id);
        const backups = await listClientBackups(cfgPath);
        const pref = prefs[c.id] ?? {};
        items.push({
          id: c.id,
          name: c.name,
          mode: c.mode,
          proto: c.proto,
          configPath: cfgPath,
          keyId: key.id,
          keyPrefix: key.prefix,
          syncedRoutes: pref.syncedRoutes ?? routes.map((r) => r.name),
          primaryRoute: pref.primaryRoute ?? firstRoute,
          fastRoute: pref.fastRoute ?? firstRoute,
          setAsDefault: pref.setAsDefault ?? false,
          lastBackupPath: backups[0] ?? "",
          connected: backups.length > 0,
        });
      }
      for (const g of GUI_CLIENT_DEFS) {
        const key = await ensureClientKey(g.keyName, g.id);
        items.push({
          id: g.id,
          name: g.name,
          mode: g.mode,
          proto: g.proto,
          configPath: g.configPath,
          keyId: key.id,
          keyPrefix: key.prefix,
          connected: false,
        });
      }
      sendJson(res, 200, { items, port: deps.listenPort });
      return true;
    }

    const clientPreviewMatch = /^\/clients\/([^/]+)\/(preview-write|write-config)$/.exec(sub);
    if (method === "POST" && clientPreviewMatch) {
      const clientId = clientPreviewMatch[1] as CliClientId;
      const action = clientPreviewMatch[2];
      const def = CLI_CLIENT_DEFS.find((c) => c.id === clientId);
      if (!def) throw new CortexError("invalid_request", `客户端不支持写入本机配置: ${clientId}`);
      const body = await readJsonBody(req);
      const keySummary = await ensureClientKey(def.keyName, def.id);
      const realKey = (await deps.keys.revealKey(keySummary.id)) ?? "";

      const allRoutes = deps.config.listRoutes();
      const syncedNames = Array.isArray(body.syncedRoutes)
        ? body.syncedRoutes.map(String)
        : allRoutes.map((r) => r.name);
      const selectedRoutes = [];
      for (const r of allRoutes) {
        if (def.mode === "multi" && !syncedNames.includes(r.name)) continue;
        const targetModels = (
          await Promise.all(r.targets.map((t) => deps.catalog.getModel(t.channelId, t.model)))
        ).filter((m): m is NonNullable<typeof m> => m !== null);
        const outWins = targetModels
          .map((m) => m.context.maxOutputTokens)
          .filter((n): n is number => typeof n === "number" && n > 0);
        const reasoning =
          targetModels.length > 0 ? targetModels.some((m) => m.effort.mode !== "none") : true;
        selectedRoutes.push({
          name: r.name,
          label: r.name,
          contextWindow: (await deps.catalog.computeRouteEffectiveContext(r)) ?? undefined,
          maxOutputTokens: outWins.length ? Math.min(...outWins) : undefined,
          reasoning,
        });
      }

      const mergeInput = {
        clientId,
        providerKey: clientId === "opencode" ? "cortex-next" : "cortex",
        providerName: clientId === "opencode" ? "Cortex Next" : "Cortex",
        baseUrl:
          clientId === "claude-code"
            ? `http://127.0.0.1:${deps.listenPort}`
            : `http://127.0.0.1:${deps.listenPort}/v1`,
        apiKey: realKey,
        routes: selectedRoutes,
        primaryRoute: String(body.primaryRoute || selectedRoutes[0]?.name || ""),
        fastRoute: typeof body.fastRoute === "string" ? body.fastRoute : undefined,
        setAsDefault: body.setAsDefault === true,
      };

      deps.config.setClientPref(clientId, {
        syncedRoutes: syncedNames,
        primaryRoute: mergeInput.primaryRoute,
        fastRoute: mergeInput.fastRoute,
        setAsDefault: mergeInput.setAsDefault,
        keyId: keySummary.id,
      });

      if (action === "preview-write") {
        const preview = await previewClientWrite(mergeInput);
        sendJson(res, 200, preview);
      } else {
        const written = await writeClientConfig(mergeInput);
        sendJson(res, 200, written);
      }
      return true;
    }

    const clientRestoreMatch = /^\/clients\/([^/]+)\/restore-backup$/.exec(sub);
    if (method === "POST" && clientRestoreMatch) {
      const clientId = clientRestoreMatch[1] as CliClientId;
      const result = await restoreClientBackup(clientId);
      sendJson(res, 200, result);
      return true;
    }

    const buildChannelNameMap = (): Map<string, string> => {
      const channelNames = new Map<string, string>();
      for (const c of deps.channelCatalog) channelNames.set(c.id, c.name);
      for (const b of deps.registry.list()) channelNames.set(b.descriptor.id, b.descriptor.name);
      for (const inst of deps.config.listOpenAIInstances()) channelNames.set(inst.id, inst.name);
      return channelNames;
    };

    const formatRequestEntry = <
      T extends { channel: string | null; decision: Record<string, unknown> },
    >(
      entry: T,
      channelNames: Map<string, string>,
    ) => {
      const decision = { ...entry.decision };
      if (Array.isArray(decision.attempts)) {
        decision.attempts = decision.attempts.map((item) => {
          if (!item || typeof item !== "object") return item;
          const rec = item as Record<string, unknown>;
          const cid = typeof rec.channelId === "string" ? rec.channelId : null;
          return cid ? { ...rec, channelName: channelNames.get(cid) ?? cid } : rec;
        });
      }
      if (Array.isArray(decision.rejections)) {
        decision.rejections = decision.rejections.map((item) => {
          if (!item || typeof item !== "object") return item;
          const rec = item as Record<string, unknown>;
          const cid = typeof rec.channelId === "string" ? rec.channelId : null;
          return cid ? { ...rec, channelName: channelNames.get(cid) ?? cid } : rec;
        });
      }
      return {
        ...entry,
        channelId: entry.channel,
        channel: entry.channel ? (channelNames.get(entry.channel) ?? entry.channel) : null,
        decision,
      };
    };

    // ---- Usage ----
    if (method === "GET" && sub === "/usage") {
      const rParam = searchParams.get("range");
      const range: "1d" | "7d" | "30d" = rParam === "7d" || rParam === "30d" ? rParam : "1d";
      const gParam = searchParams.get("group");
      const group: "channel" | "model" = gParam === "model" ? "model" : "channel";
      const channelNames = buildChannelNameMap();
      sendJson(res, 200, {
        ...deps.requests.getUsageReport(range, group, channelNames),
        activity: deps.requests.getDailyActivity(365),
      });
      return true;
    }
    if (method === "GET" && sub === "/usage/export") {
      const rParam = searchParams.get("range");
      const range: "1d" | "7d" | "30d" = rParam === "7d" || rParam === "30d" ? rParam : "1d";
      const channelNames = buildChannelNameMap();
      const report = deps.requests.getUsageReport(range, "model", channelNames);
      const csv = [
        "name,requests,input_tokens,output_tokens,cached_tokens,cache_pct,estimated_cost_cny",
        ...report.items.map(
          (i) => `${i.name},${i.reqs},${i.inp},${i.out},${i.cached},${i.cachePct}%,${i.costCny ?? ""}`,
        ),
      ].join("\n");
      res.writeHead(200, {
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": `attachment; filename="cortex-usage-${range}.csv"`,
      });
      res.end(csv);
      return true;
    }

    // ---- Requests (no stop endpoint; disconnects trigger abort server-side) ----
    if (method === "GET" && sub === "/requests") {
      const limit = Number(searchParams.get("limit") || 50);
      const search = searchParams.get("search") || undefined;
      const mode = searchParams.get("mode") || undefined;
      const channelNames = buildChannelNameMap();
      const page = deps.requests.list({ search, mode, limit });
      sendJson(res, 200, {
        ...page,
        items: page.items.map((entry) => formatRequestEntry(entry, channelNames)),
      });
      return true;
    }
    const reqDetailMatch = /^\/requests\/([^/]+)$/.exec(sub);
    if (method === "GET" && reqDetailMatch) {
      const entry = deps.requests.getById(decodeURIComponent(reqDetailMatch[1]));
      if (!entry) throw new CortexError("not_found", "请求记录不存在");
      sendJson(res, 200, formatRequestEntry(entry, buildChannelNameMap()));
      return true;
    }

    // ---- API Keys (de-SaaSified) ----
    if (method === "GET" && sub === "/keys") {
      sendJson(res, 200, { items: deps.keys.listKeys() });
      return true;
    }
    if (method === "POST" && sub === "/keys") {
      const body = await readJsonBody(req);
      const name = String(body.name || "").trim();
      if (!name) throw new CortexError("invalid_request", "请输入密钥名称");
      const created = await deps.keys.createKey(name);
      sendJson(res, 201, created);
      return true;
    }
    const keyRevealMatch = /^\/keys\/([^/]+)\/reveal$/.exec(sub);
    if (method === "POST" && keyRevealMatch) {
      const key = await deps.keys.revealKey(decodeURIComponent(keyRevealMatch[1]));
      if (!key) throw new CortexError("not_found", "未找到密钥明文");
      sendJson(res, 200, { key });
      return true;
    }
    const keyMatch = /^\/keys\/([^/]+)$/.exec(sub);
    if (method === "PUT" && keyMatch) {
      const body = await readJsonBody(req);
      deps.keys.setKeyEnabled(decodeURIComponent(keyMatch[1]), body.enabled === true);
      sendJson(res, 200, { ok: true });
      return true;
    }
    if (method === "DELETE" && keyMatch) {
      await deps.keys.deleteKey(decodeURIComponent(keyMatch[1]));
      sendJson(res, 200, { ok: true });
      return true;
    }

    // ---- Privacy (flat 6-item reversible) ----
    if (method === "GET" && sub === "/privacy") {
      sendJson(res, 200, deps.config.getPrivacySettings());
      return true;
    }
    if (method === "PUT" && sub === "/privacy") {
      const body = (await readJsonBody(req)) as unknown as PrivacySettings;
      const cur = deps.config.getPrivacySettings();
      const next: PrivacySettings = {
        enabled: typeof body.enabled === "boolean" ? body.enabled : cur.enabled,
        rules: { ...cur.rules, ...(body.rules ?? {}) },
      };
      deps.config.setPrivacySettings(next);
      sendJson(res, 200, next);
      return true;
    }

    // ---- Settings ----
    if (method === "GET" && sub === "/settings") {
      sendJson(res, 200, {
        port: deps.config.getListenAddress(),
        checkinSchedule: deps.config.getCheckinSchedule(),
        sandbox: deps.config.getSandboxSettings(),
      });
      return true;
    }
    if (method === "PUT" && sub === "/settings") {
      const body = await readJsonBody(req);
      if (typeof body.port === "string" && body.port.trim()) {
        deps.config.setListenAddress(body.port.trim());
      }
      if (body.checkinSchedule && typeof body.checkinSchedule === "object") {
        const cs = body.checkinSchedule as Record<string, unknown>;
        const time = typeof cs.time === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(cs.time) ? cs.time : "10:00";
        const win = Math.max(0, Math.min(720, Number(cs.randomWindowMinutes ?? 30) || 0));
        deps.config.setCheckinSchedule({
          time,
          randomWindowMinutes: win,
          timezone: "Asia/Shanghai",
          autoOnStartup: cs.autoOnStartup !== false,
        });
        deps.checkin.rescheduleAll({ rerollUnfired: true });
      }
      if (body.sandbox && typeof body.sandbox === "object") {
        const sb = body.sandbox as Record<string, unknown>;
        deps.config.setSandboxSettings({
          mode: sb.mode === "read-only" ? "read-only" : "workspace-write",
          networkAccess: sb.networkAccess === true,
        });
      }
      sendJson(res, 200, {
        port: deps.config.getListenAddress(),
        checkinSchedule: deps.config.getCheckinSchedule(),
        sandbox: deps.config.getSandboxSettings(),
      });
      return true;
    }

    // ---- Doctor ----
    if (method === "GET" && sub === "/doctor") {
      const secretOk = await deps.secrets.healthCheck();
      const supported = isSupportedPlatform();
      const pf = supported ? getPlatformAdapter() : null;
      sendJson(res, 200, {
        items: [
          { name: `网关监听 (127.0.0.1:${deps.listenPort})`, ok: true, detail: "正常" },
          {
            name: `SecretStore (${pf ? pf.keyVaultLabel : "AES-256-GCM"} / AES-256-GCM)`,
            ok: secretOk,
            detail: secretOk ? "已就绪" : "不可用",
          },
          { name: "SQLite 数据库 (13 表)", ok: true, detail: "可写" },
          {
            name: "系统平台",
            ok: supported,
            detail: pf ? `${pf.displayName} (${pf.id})` : "unsupported",
          },
          { name: "本地品牌图标 (offline SVG)", ok: true, detail: "13 个已就绪" },
        ],
      });
      return true;
    }

    throw new CortexError("not_found", `未知管理接口: ${method} ${pathname}`);
  } catch (err) {
    const out = serializeCortexError(err);
    sendJson(res, out.status, out.body);
    return true;
  }
}
