import {
  CortexError,
  ROUTE_EFFORT_TARGETS,
  type ProfilePreset,
  type RouteTarget,
  type SchedulingStrategy,
} from "@cortex/contracts";
import { syncConnectedCliClients } from "./clients.ts";
import { readJsonBody, sendJson, type AdminRouteHandler } from "./context.ts";

const VALID_STRATEGIES = new Set<string>(["smart", "order"]);
const VALID_POLICIES = new Set<string>(["raw", "enhanced", "host"]);
const VALID_EFFORTS = new Set<string>(ROUTE_EFFORT_TARGETS);
const SAFE_ROUTE_NAME_RE = /^[A-Za-z0-9._:/@-]{1,128}$/;

function assertValidRouteName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) {
    throw new CortexError("invalid_request", "请输入路由名称", { details: { param: "name" } });
  }
  if (trimmed.startsWith("route:")) {
    throw new CortexError("invalid_request", "路由名称不能以 route: 开头", {
      details: { param: "name" },
    });
  }
  if (
    !SAFE_ROUTE_NAME_RE.test(trimmed) ||
    trimmed === "." ||
    trimmed === ".." ||
    trimmed === "__proto__" ||
    trimmed === "constructor" ||
    trimmed === "prototype"
  ) {
    throw new CortexError(
      "invalid_request",
      "路由名称仅支持 1~128 位字母、数字或 . _ : / @ - 字符",
      { details: { param: "name" } },
    );
  }
  return trimmed;
}

function routeSupportsThinkingOff(
  deps: Parameters<AdminRouteHandler>[0]["deps"],
  targets: RouteTarget[],
): boolean {
  for (const t of targets) {
    const setting = deps.config.getChannelSetting(t.channelId);
    if (!setting || !setting.enabled) continue;
    if (!deps.registry.get(t.channelId) && !deps.registry.getAdmin(t.channelId)) continue;
    const m = deps.catalog.peekModel(t.channelId, t.model);
    if (m?.effort.mode === "mapped" && m.effort.cells.off?.exact && m.effort.cells.off.value !== null) {
      return true;
    }
  }
  return false;
}

function assertNoPinModel(body: Record<string, unknown>): void {
  if ("pinModel" in body && body.pinModel !== undefined) {
    throw new CortexError(
      "invalid_request",
      "已移除 pinModel，请使用路由候选顺序与固定思考档位配置",
      { details: { param: "pinModel" } },
    );
  }
}

function validateTargets(raw: unknown): RouteTarget[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new CortexError("invalid_request", "至少需要 1 个候选模型", {
      details: { param: "targets" },
    });
  }
  const targets: RouteTarget[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new CortexError("invalid_request", `候选模型 #${i + 1} 格式非法`, {
        details: { param: `targets[${i}]` },
      });
    }
    const rec = item as Record<string, unknown>;
    const channelId = typeof rec.channelId === "string" ? rec.channelId.trim() : "";
    const model = typeof rec.model === "string" ? rec.model.trim() : "";
    const effort = typeof rec.effort === "string" ? rec.effort.trim() : "";
    if (!channelId || !model) {
      throw new CortexError("invalid_request", `候选模型 #${i + 1} 缺少 channelId 或 model`, {
        details: { param: `targets[${i}]` },
      });
    }
    if (!VALID_EFFORTS.has(effort)) {
      throw new CortexError(
        "invalid_request",
        `候选模型 #${i + 1} 的 effort 必须为 low / medium / high / max / off`,
        { details: { param: `targets[${i}].effort` } },
      );
    }
    targets.push({ channelId, model, effort: effort as RouteTarget["effort"] });
  }
  return targets;
}

export const handleRouteAliasRoutes: AdminRouteHandler = async ({ req, res, deps, method, sub }) => {
  if (method === "GET" && sub === "/routes") {
    const routes = deps.config.listRoutes();
    const hitCounts = deps.requests.countByAlias();
    const items = routes.map((r) => {
      const limits = deps.catalog.computeRouteAdvertisedLimits(r);
      return {
        ...r,
        effectiveContext: limits.context_window ?? null,
        maxOutputTokens: limits.max_output_tokens ?? null,
        reasoning: limits.reasoning,
        reasoningEfforts: limits.reasoning_efforts,
        supportsThinkingOff: routeSupportsThinkingOff(deps, r.targets),
        hits: hitCounts.get(r.name) ?? 0,
      };
    });
    sendJson(res, 200, { items });
    return true;
  }

  if (method === "POST" && sub === "/routes") {
    const body = await readJsonBody(req);
    assertNoPinModel(body);
    const name = assertValidRouteName(String(body.name || ""));
    if (deps.config.getRoute(name)) {
      throw new CortexError("invalid_request", `路由已存在: ${name}`, {
        httpStatus: 409,
        details: { param: "name" },
      });
    }
    if (body.strategy !== undefined && !VALID_STRATEGIES.has(String(body.strategy))) {
      throw new CortexError("invalid_request", `不支持的调度策略: ${String(body.strategy)}`, {
        details: { param: "strategy" },
      });
    }
    if (body.toolPolicy !== undefined && !VALID_POLICIES.has(String(body.toolPolicy))) {
      throw new CortexError("invalid_request", `不支持的运行模式: ${String(body.toolPolicy)}`, {
        details: { param: "toolPolicy" },
      });
    }
    const targets = validateTargets(body.targets);
    const saved = deps.config.saveRoute({
      name,
      strategy: (body.strategy === "order" ? "order" : "smart") as SchedulingStrategy,
      toolPolicy: (body.toolPolicy ? String(body.toolPolicy) : "enhanced") as ProfilePreset,
      targets,
      enabled: body.enabled !== false,
    });
    const limits = deps.catalog.computeRouteAdvertisedLimits(saved);
    const clientSync = await syncConnectedCliClients(deps);
    sendJson(res, 201, {
      ...saved,
      effectiveContext: limits.context_window ?? null,
      maxOutputTokens: limits.max_output_tokens ?? null,
      reasoning: limits.reasoning,
      reasoningEfforts: limits.reasoning_efforts,
      supportsThinkingOff: routeSupportsThinkingOff(deps, saved.targets),
      clientSync,
    });
    return true;
  }

  const routeMatch = /^\/routes\/([^/]+)$/.exec(sub);
  if (method === "PUT" && routeMatch) {
    const routeId = decodeURIComponent(routeMatch[1]);
    const existing = deps.config.getRoute(routeId);
    if (!existing) throw new CortexError("not_found", "路由不存在");
    const body = await readJsonBody(req);
    assertNoPinModel(body);
    if (body.strategy !== undefined && !VALID_STRATEGIES.has(String(body.strategy))) {
      throw new CortexError("invalid_request", `不支持的调度策略: ${String(body.strategy)}`, {
        details: { param: "strategy" },
      });
    }
    if (body.toolPolicy !== undefined && !VALID_POLICIES.has(String(body.toolPolicy))) {
      throw new CortexError("invalid_request", `不支持的运行模式: ${String(body.toolPolicy)}`, {
        details: { param: "toolPolicy" },
      });
    }
    const targets = body.targets !== undefined ? validateTargets(body.targets) : existing.targets;
    const nextName =
      typeof body.name === "string" ? assertValidRouteName(body.name) : existing.name;
    const saved = deps.config.saveRoute({
      previousAlias: existing.name,
      name: nextName,
      strategy: (body.strategy !== undefined ? String(body.strategy) : existing.strategy) as SchedulingStrategy,
      toolPolicy: (body.toolPolicy !== undefined ? String(body.toolPolicy) : existing.toolPolicy) as ProfilePreset,
      targets,
      enabled: typeof body.enabled === "boolean" ? body.enabled : existing.enabled,
    });
    const limits = deps.catalog.computeRouteAdvertisedLimits(saved);
    const clientSync = await syncConnectedCliClients(
      deps,
      existing.name !== saved.name ? { renamedRoute: { from: existing.name, to: saved.name } } : undefined,
    );
    sendJson(res, 200, {
      ...saved,
      effectiveContext: limits.context_window ?? null,
      maxOutputTokens: limits.max_output_tokens ?? null,
      reasoning: limits.reasoning,
      reasoningEfforts: limits.reasoning_efforts,
      supportsThinkingOff: routeSupportsThinkingOff(deps, saved.targets),
      clientSync,
    });
    return true;
  }

  if (method === "DELETE" && routeMatch) {
    const rawRouteName = decodeURIComponent(routeMatch[1]);
    const existing = deps.config.getRoute(rawRouteName);
    const removedName = existing?.name ?? rawRouteName;
    deps.config.deleteRoute(rawRouteName);
    const clientSync = await syncConnectedCliClients(deps, { removedRoute: removedName });
    sendJson(res, 200, { ok: true, clientSync });
    return true;
  }

  return false;
};
