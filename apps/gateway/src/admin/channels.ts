import { CortexError } from "@cortex/contracts";
import { assertNotSelfLoopUrl } from "@cortex/privacy";
import { assertSafeEffortFieldPath } from "@cortex/protocol";
import {
  hydrateChannels,
  readJsonBody,
  sendJson,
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

    const { items, pendingRefresh } = await hydrateChannels(deps, {
      forceFresh: searchParams.get("fresh") === "1",
      includeDetails: true,
    });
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
      const suffix = (rawName.startsWith("openai:") ? rawName.slice("openai:".length) : rawName).trim();
      if (!suffix) {
        throw new CortexError("invalid_request", "自定义 OpenAI 渠道名称不能为空");
      }
      assertNotSelfLoopUrl(baseUrl, deps.listenPort);
      assertSafeEffortFieldPath(effortFieldPath);
      const id = `openai:${suffix}`;
      if (deps.config.listOpenAIInstances().some((x) => x.id === id)) {
        throw new CortexError("invalid_request", `渠道已存在: ${id}`, { httpStatus: 409 });
      }
      const displayName = suffix;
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
        body.clearApiKey === true ||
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
        const prevOrigin = new URL(oa.baseUrl).origin;
        const nextOrigin = new URL(nextBaseUrl).origin;
        const originChanged = prevOrigin !== nextOrigin;
        let nextKeyRef = oa.keyRef;
        if (typeof body.apiKey === "string" && body.apiKey.trim()) {
          nextKeyRef = oa.keyRef || `${chId}:apiKey`;
          await deps.secrets.set(nextKeyRef, body.apiKey.trim());
        } else if (body.clearApiKey === true || (originChanged && body.apiKey === "")) {
          if (oa.keyRef) await deps.secrets.delete(oa.keyRef).catch(() => {});
          nextKeyRef = null;
        } else if (originChanged && oa.keyRef) {
          throw new CortexError(
            "invalid_request",
            "修改上游域名（origin）时出于安全原因必须重新提供 API Key（或传空/clearApiKey=true 清空）",
          );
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
        deps.catalog.invalidate(chId);
        deps.pipeline.clearCooldown(chId);
        deps.probeCache.delete(chId);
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
    deps.probeCache.delete(chId);
    deps.catalog.invalidate(chId);
    deps.pipeline.clearCooldown(chId);
    deps.config.removeChannelSetting(chId);
    deps.config.deleteCheckinChannelPlan(chId);
    deps.checkin.rescheduleChannel(chId);
    if (chId.startsWith("openai:")) {
      deps.config.deleteOpenAIInstance(chId);
      deps.config.deleteModelOverridesByBackend(chId);
      deps.onUnregisterChannel(chId);
      await deps.secrets.delete(`${chId}:apiKey`).catch(() => {});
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
