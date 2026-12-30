import { CortexError } from "@cortex/contracts";
import { assertNotSelfLoopUrl } from "@cortex/privacy";
import { assertSafeEffortFieldPath } from "@cortex/protocol";
import {
  readJsonBody,
  sendJson,
  withSoftBudget,
  type AdminRouteHandler,
} from "./context.ts";

export const handleChannelRoutes: AdminRouteHandler = async ({
  req,
  res,
  deps,
  method,
  sub,
  searchParams,
}) => {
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
        const cd = deps.pipeline.getCooldown(row.channelId);
        const ci = deps.checkin.getStatusForChannel(row.channelId);
        const modelCount = deps.config.listModelOverrides(row.channelId).length;
        const oa = openAIById.get(row.channelId);
        const metrics = chMetrics.get(row.channelId);
        const cachedProbe = deps.probeCache.get(row.channelId);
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
      const displayName = rawName.startsWith("openai:") ? rawName.slice("openai:".length) || rawName : rawName;
      const keyRef = apiKey ? `${id}:apiKey` : null;
      if (keyRef && apiKey) {
        await deps.secrets.set(keyRef, apiKey);
      }
      try {
        deps.config.upsertOpenAIInstance({
          id,
          name: displayName,
          baseUrl,
          keyRef,
          effortFieldPath,
          enabled: true,
        });
        deps.config.upsertChannelSetting(id, { enabled: true, autoCheckin: false });
      } catch (err) {
        if (keyRef) await deps.secrets.delete(keyRef).catch(() => {});
        throw err;
      }
      deps.onRegisterOpenAI({
        id,
        name: displayName,
        baseUrl,
        keyRef,
        effortFieldPath,
        defaultContextTokens: null,
      });
      sendJson(res, 201, { id, name: displayName });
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
    const existingSetting = deps.config.getChannelSetting(chId);
    const existingBackend = deps.registry.get(chId);
    if (!existingSetting && !existingBackend) {
      throw new CortexError("not_found", `渠道不存在: ${chId}`);
    }
    const body = await readJsonBody(req);
    if (chId.startsWith("openai:")) {
      const oa = deps.config.listOpenAIInstances().find((x) => x.id === chId);
      const hasConfigUpdate =
        typeof body.baseUrl === "string" ||
        typeof body.apiKey === "string" ||
        typeof body.effortFieldPath === "string" ||
        typeof body.name === "string";
      if (oa && hasConfigUpdate) {
        const nextName =
          typeof body.name === "string" && body.name.trim() ? body.name.trim() : oa.name;
        const nextBaseUrl =
          typeof body.baseUrl === "string" && body.baseUrl.trim()
            ? body.baseUrl.trim()
            : oa.baseUrl;
        const nextEffortFieldPath =
          typeof body.effortFieldPath === "string" && body.effortFieldPath.trim()
            ? body.effortFieldPath.trim()
            : oa.effortFieldPath;
        assertNotSelfLoopUrl(nextBaseUrl, deps.listenPort);
        assertSafeEffortFieldPath(nextEffortFieldPath);
        let nextKeyRef = oa.keyRef;
        if (typeof body.apiKey === "string" && body.apiKey.trim()) {
          nextKeyRef = oa.keyRef || `${chId}:apiKey`;
          await deps.secrets.set(nextKeyRef, body.apiKey.trim());
        }
        deps.config.upsertOpenAIInstance({
          id: chId,
          name: nextName,
          baseUrl: nextBaseUrl,
          keyRef: nextKeyRef,
          effortFieldPath: nextEffortFieldPath,
          enabled: typeof body.enabled === "boolean" ? body.enabled : (existingSetting?.enabled ?? true),
        });
        deps.onRegisterOpenAI({
          id: chId,
          name: nextName,
          baseUrl: nextBaseUrl,
          keyRef: nextKeyRef,
          effortFieldPath: nextEffortFieldPath,
          defaultContextTokens: oa.defaultContextTokens,
        });
      }
    }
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
        deps.probeCache.set(id, { ok: r.ok, latencyMs: r.latencyMs, checkedAt: Date.now() });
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

  const cdMatch = /^\/cooldowns\/([^/]+)$/.exec(sub);
  if (method === "DELETE" && cdMatch) {
    const chId = decodeURIComponent(cdMatch[1]);
    deps.pipeline.clearCooldown(chId);
    sendJson(res, 200, { ok: true });
    return true;
  }

  return false;
};
