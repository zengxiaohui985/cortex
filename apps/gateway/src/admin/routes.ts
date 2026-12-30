import {
  CortexError,
  type ProfilePreset,
  type RouteTarget,
  type SchedulingStrategy,
} from "@cortex/contracts";
import { readJsonBody, sendJson, type AdminRouteHandler } from "./context.ts";

export const handleRouteAliasRoutes: AdminRouteHandler = async ({ req, res, deps, method, sub }) => {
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

  return false;
};
