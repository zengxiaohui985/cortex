import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { CortexError, serializeCortexError } from "@cortex/contracts";
import { handleChannelRoutes } from "./admin/channels.ts";
import { handleClientRoutes } from "./admin/clients.ts";
import {
  sendJson,
  type AdminApiDeps,
  type AdminRouteHandler,
  type CatalogChannelItem,
} from "./admin/context.ts";
import { handleModelRoutes } from "./admin/models.ts";
import { handleOverviewRoutes } from "./admin/overview.ts";
import { handleRouteAliasRoutes } from "./admin/routes.ts";
import { handleSystemRoutes } from "./admin/system.ts";
import { handleUsageAndRequestRoutes } from "./admin/usage-requests.ts";
import { isAllowedAdminHost, isLoopbackAddress } from "./static.ts";

export type { AdminApiDeps, CatalogChannelItem };

const ADMIN_ROUTE_HANDLERS: readonly AdminRouteHandler[] = [
  handleOverviewRoutes,
  handleChannelRoutes,
  handleModelRoutes,
  handleRouteAliasRoutes,
  handleClientRoutes,
  handleUsageAndRequestRoutes,
  handleSystemRoutes,
];

function verifyAdminSession(req: IncomingMessage, expected: string): boolean {
  const got = req.headers["x-cortex-admin-session"];
  if (typeof got !== "string") return false;
  const gotBuf = Buffer.from(got, "utf8");
  const expBuf = Buffer.from(expected, "utf8");
  if (gotBuf.length !== expBuf.length) return false;
  return timingSafeEqual(gotBuf, expBuf);
}

function isMatchingSameOrigin(rawUrl: string, hostHeader: string | undefined, expectedPort: number): boolean {
  if (!hostHeader) return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:") return false;
    return (
      parsed.host.toLowerCase() === hostHeader.trim().toLowerCase() &&
      isAllowedAdminHost(parsed.host, expectedPort)
    );
  } catch {
    return false;
  }
}

function verifySameOrigin(req: IncomingMessage, expectedPort: number): boolean {
  if (req.method === "GET" || req.method === "HEAD") return true;
  const origin = req.headers.origin;
  if (origin) {
    return isMatchingSameOrigin(origin, req.headers.host, expectedPort);
  }
  const referer = req.headers.referer;
  if (referer) {
    return isMatchingSameOrigin(referer, req.headers.host, expectedPort);
  }
  return true;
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
    if (!isAllowedAdminHost(req.headers.host, deps.listenPort)) {
      throw new CortexError("forbidden_origin", "拒绝非本机 Host 访问管理接口");
    }
    if (!verifySameOrigin(req, deps.listenPort)) {
      throw new CortexError("forbidden_origin", "拒绝跨站管理请求");
    }
    if (!verifyAdminSession(req, deps.adminSession)) {
      throw new CortexError("admin_session_invalid", "管理会话已失效，请刷新页面");
    }

    const ctx = {
      req,
      res,
      deps,
      method: req.method || "GET",
      sub: pathname.slice("/admin/api".length) || "/",
      searchParams,
    };

    for (const handler of ADMIN_ROUTE_HANDLERS) {
      if (await handler(ctx)) return true;
    }

    throw new CortexError("not_found", `未知管理接口: ${ctx.method} ${pathname}`);
  } catch (err) {
    const out = serializeCortexError(err);
    sendJson(res, out.status, out.body);
    return true;
  }
}
