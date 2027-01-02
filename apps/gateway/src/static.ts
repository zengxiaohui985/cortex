import { createReadStream } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};

export const ADMIN_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
  "img-src 'self' data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";

export function isLoopbackAddress(addr: string | undefined): boolean {
  if (!addr) return false;
  return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
}

export function isAllowedAdminHost(
  hostHeader: string | undefined,
  expectedPort?: number,
): boolean {
  if (!hostHeader || typeof hostHeader !== "string") return false;
  const trimmed = hostHeader.trim().toLowerCase();
  if (!trimmed) return false;

  let hostname: string;
  let portStr: string | undefined;
  if (trimmed.startsWith("[")) {
    const closeIdx = trimmed.indexOf("]");
    if (closeIdx === -1) return false;
    hostname = trimmed.slice(0, closeIdx + 1);
    const rest = trimmed.slice(closeIdx + 1);
    if (rest.startsWith(":")) portStr = rest.slice(1);
    else if (rest.length > 0) return false;
  } else {
    const colonIdx = trimmed.lastIndexOf(":");
    if (colonIdx !== -1) {
      hostname = trimmed.slice(0, colonIdx);
      portStr = trimmed.slice(colonIdx + 1);
    } else {
      hostname = trimmed;
    }
  }

  if (hostname !== "localhost" && hostname !== "127.0.0.1" && hostname !== "[::1]") {
    return false;
  }
  if (portStr !== undefined) {
    if (!/^\d{1,5}$/.test(portStr)) return false;
    const p = Number(portStr);
    if (p < 1 || p > 65535) return false;
    if (expectedPort && expectedPort > 0 && p !== expectedPort) return false;
  } else if (expectedPort && expectedPort > 0 && expectedPort !== 80) {
    return false;
  }
  return true;
}

export async function handleAdminStatic(
  req: IncomingMessage,
  res: ServerResponse,
  adminRootAbs: string,
  adminSession: string,
  listenPort?: number,
): Promise<boolean> {
  const rawUrl = req.url ?? "/";
  const pathname = rawUrl.split("?", 1)[0];
  if (pathname !== "/admin" && !pathname.startsWith("/admin/")) return false;
  if (pathname === "/admin/api" || pathname.startsWith("/admin/api/")) return false;

  if (!isLoopbackAddress(req.socket.remoteAddress)) {
    res.writeHead(403, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: { code: "local_admin_only", type: "permission_error", message: "仅允许本机回环访问" } }));
    return true;
  }
  if (!isAllowedAdminHost(req.headers.host, listenPort)) {
    res.writeHead(403, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: { code: "forbidden_origin", type: "permission_error", message: "拒绝非本机 Host 访问管理台" } }));
    return true;
  }
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405).end();
    return true;
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    res.writeHead(400).end("bad path encoding");
    return true;
  }
  if (decoded.includes("\0") || decoded.includes("\\")) {
    res.writeHead(400).end("bad path");
    return true;
  }

  const rootReal = await realpath(adminRootAbs);
  const isIndex = decoded === "/admin" || decoded === "/admin/";
  let targetAbs: string;
  if (isIndex) {
    targetAbs = path.join(rootReal, "index.html");
  } else {
    const rel = decoded.slice("/admin/".length);
    const segments = rel.split("/");
    if (segments.some((s) => s === ".." || s === "" || s.startsWith("."))) {
      res.writeHead(403).end("forbidden");
      return true;
    }
    targetAbs = path.resolve(rootReal, rel);
  }

  const ext = path.extname(targetAbs).toLowerCase();
  if (!Object.hasOwn(MIME, ext)) {
    res.writeHead(404).end("not found");
    return true;
  }

  let realTarget: string;
  try {
    realTarget = await realpath(targetAbs);
  } catch {
    res.writeHead(404).end("not found");
    return true;
  }
  const relCheck = path.relative(rootReal, realTarget);
  if (!relCheck || relCheck.startsWith("..") || path.isAbsolute(relCheck)) {
    res.writeHead(403).end("forbidden");
    return true;
  }

  const st = await stat(realTarget);
  if (!st.isFile()) {
    res.writeHead(404).end("not found");
    return true;
  }

  const headers: Record<string, string> = {
    "content-type": MIME[ext],
    "x-content-type-options": "nosniff",
    "cache-control": isIndex ? "no-store" : "no-cache",
  };

  if (isIndex) {
    const html = (await readFile(realTarget, "utf8"))
      .split("__GATEWAY_ADMIN_SESSION__")
      .join(adminSession);
    res.writeHead(200, { ...headers, "content-security-policy": ADMIN_CSP });
    res.end(req.method === "HEAD" ? undefined : html);
    return true;
  }

  res.writeHead(200, headers);
  if (req.method === "HEAD") {
    res.end();
    return true;
  }
  const rs = createReadStream(realTarget);
  res.on("close", () => {
    if (!rs.destroyed) rs.destroy();
  });
  rs.on("error", () => {
    if (!res.headersSent) res.writeHead(500);
    if (!res.writableEnded) res.end();
  });
  rs.pipe(res);
  return true;
}
