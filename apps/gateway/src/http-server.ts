import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { CortexError, serializeCortexError, type CanonicalEvent } from "@cortex/contracts";
import { computeAdvertisedLimits } from "@cortex/control-plane";
import {
  decodeAnthropicMessagesRequest,
  decodeOpenAIChatRequest,
  decodeOpenAIResponsesRequest,
  encodeAnthropicMessage,
  encodeOpenAIChatCompletion,
  encodeOpenAIChatSseChunk,
  encodeOpenAIResponsesResult,
} from "@cortex/protocol";
import type { ErrorLogRecord } from "@cortex/storage";
import { handleAdminApi, type AdminApiDeps } from "./admin-api.ts";
import { handleAdminStatic } from "./static.ts";

export interface GatewayServerOptions {
  adminRootAbs: string;
  adminDeps: AdminApiDeps;
  requireApiKey?: boolean;
  onError?: (record: ErrorLogRecord) => void;
}

function sendJson(res: ServerResponse, status: number, body: unknown, extraHeaders?: Record<string, string>): void {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    ...extraHeaders,
  });
  res.end(JSON.stringify(body));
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

function extractBearer(req: IncomingMessage): string | undefined {
  const auth = req.headers.authorization;
  if (typeof auth === "string" && auth.toLowerCase().startsWith("bearer ")) {
    return auth.slice(7).trim();
  }
  const xApiKey = req.headers["x-api-key"];
  if (typeof xApiKey === "string" && xApiKey.trim()) return xApiKey.trim();
  return undefined;
}

export function createGatewayServer(opts: GatewayServerOptions): http.Server {
  const { adminDeps, adminRootAbs } = opts;

  return http.createServer(async (req, res) => {
    const rawUrl = req.url ?? "/";
    const pathname = rawUrl.split("?", 1)[0];
    let activeRequestId: string | undefined;
    let activeRoute: string | undefined;
    try {

      // 1. Health check
      if (req.method === "GET" && pathname === "/healthz") {
        sendJson(res, 200, { ok: true, service: "cortex", version: "2.0.0", port: adminDeps.listenPort });
        return;
      }

      // 2. Admin API MUST run before static handler
      if (await handleAdminApi(req, res, adminDeps)) return;

      // 3. Admin zero-build ES Modules static files
      if (await handleAdminStatic(req, res, adminRootAbs, adminDeps.adminSession)) return;

      // 4. Data plane auth (/v1/* and /anthropic/v1/*)
      const isAnthropicAlias = pathname === "/anthropic/v1/messages";
      if (!pathname.startsWith("/v1/") && !isAnthropicAlias) {
        sendJson(res, 404, { error: { code: "not_found", message: `未找到路径: ${pathname}` } });
        return;
      }

      const token = extractBearer(req);
      let apiKeyRecord: { id: string; name: string } | null = null;
      if (token) {
        apiKeyRecord = adminDeps.keys.verifyBearerToken(token);
        if (!apiKeyRecord && opts.requireApiKey !== false) {
          throw new CortexError("unauthorized", "无效或已停用的 API Key");
        }
      } else if (opts.requireApiKey !== false) {
        throw new CortexError("unauthorized", "缺少 Authorization Bearer API Key");
      }

      // 5. GET /v1/models (conservative real window broadcast)
      if (req.method === "GET" && pathname === "/v1/models") {
        const routes = adminDeps.config.listRoutes().filter((r) => r.enabled);
        const data = [];
        for (const r of routes) {
          const models = [];
          for (const t of r.targets) {
            const m = await adminDeps.catalog.getModel(t.channelId, t.model);
            if (m) models.push(m);
          }
          const limits = computeAdvertisedLimits(models);
          data.push({
            id: r.name,
            object: "model",
            created: Math.floor(r.createdAt / 1000),
            owned_by: "cortex",
            ...limits,
          });
        }
        sendJson(res, 200, { object: "list", data });
        return;
      }

      if (req.method !== "POST") {
        throw new CortexError("invalid_request", `不支持的请求方法: ${req.method}`);
      }

      const body = await readJsonBody(req);
      const cwdHeader = typeof req.headers["x-cortex-cwd"] === "string" ? req.headers["x-cortex-cwd"] : undefined;
      const pickHeader = (name: string): string | undefined => {
        const v = req.headers[name];
        return typeof v === "string" && v.trim() ? v.trim() : undefined;
      };
      const sessionHint =
        pickHeader("x-cortex-session-id") ??
        pickHeader("x-session-id") ??
        pickHeader("x-opencode-session-id") ??
        pickHeader("x-conversation-id");
      const metaCtx = { cwd: cwdHeader, clientKeyId: apiKeyRecord?.name ?? "local", sessionHint };

      const abortController = new AbortController();
      res.on("close", () => {
        if (!res.writableEnded) abortController.abort();
      });

      // 6. POST /v1/chat/completions
      if (pathname === "/v1/chat/completions") {
        const canonical = decodeOpenAIChatRequest(body, metaCtx);
        const { meta, stream } = await adminDeps.pipeline.run(canonical, abortController.signal, {
          apiKeyId: apiKeyRecord?.id ?? null,
        });
        activeRequestId = meta.requestId;
        activeRoute = meta.route;
        const respHeaders: Record<string, string> = {
          "x-cortex-request-id": meta.requestId,
          "x-cortex-effort-tier": meta.tier,
          ...(meta.effortResolved ? { "x-cortex-reasoning-resolved": meta.effortResolved } : {}),
          ...(meta.warnings.length ? { "x-cortex-warnings": encodeURIComponent(meta.warnings.join("; ")) } : {}),
        };

        if (canonical.stream) {
          res.writeHead(200, {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-cache",
            connection: "keep-alive",
            ...respHeaders,
          });
          let toolIdx = 0;
          for await (const ev of stream) {
            const chunk = encodeOpenAIChatSseChunk(meta.requestId, meta.route, ev, toolIdx);
            if (ev.type === "tool_call") toolIdx += 1;
            if (chunk) res.write(chunk);
          }
          res.end();
        } else {
          const events: CanonicalEvent[] = [];
          for await (const ev of stream) events.push(ev);
          sendJson(res, 200, encodeOpenAIChatCompletion(meta.requestId, meta.route, events), respHeaders);
        }
        return;
      }

      // 7. POST /v1/responses
      if (pathname === "/v1/responses") {
        const canonical = decodeOpenAIResponsesRequest(body, metaCtx);
        const { meta, stream } = await adminDeps.pipeline.run(canonical, abortController.signal, {
          apiKeyId: apiKeyRecord?.id ?? null,
        });
        activeRequestId = meta.requestId;
        activeRoute = meta.route;
        const events: CanonicalEvent[] = [];
        for await (const ev of stream) events.push(ev);
        sendJson(res, 200, encodeOpenAIResponsesResult(meta.requestId, meta.route, events));
        return;
      }

      // 8. POST /v1/messages & /anthropic/v1/messages
      if (pathname === "/v1/messages" || isAnthropicAlias) {
        const canonical = decodeAnthropicMessagesRequest(body, metaCtx);
        const { meta, stream } = await adminDeps.pipeline.run(canonical, abortController.signal, {
          apiKeyId: apiKeyRecord?.id ?? null,
        });
        activeRequestId = meta.requestId;
        activeRoute = meta.route;
        const events: CanonicalEvent[] = [];
        for await (const ev of stream) events.push(ev);
        sendJson(res, 200, encodeAnthropicMessage(meta.requestId, meta.route, events));
        return;
      }

      sendJson(res, 404, { error: { code: "not_found", message: `未找到推理接口: ${pathname}` } });
    } catch (err) {
      const out = serializeCortexError(err);
      const isApiPath =
        pathname.startsWith("/v1/") ||
        pathname.startsWith("/anthropic/") ||
        pathname.startsWith("/admin/api/");
      if (isApiPath || out.status !== 404) {
        opts.onError?.({
          source: pathname.startsWith("/admin/") ? "admin" : "gateway",
          requestId: activeRequestId,
          method: req.method,
          path: pathname,
          route: activeRoute,
          statusCode: out.status,
          errorCode: out.body.error.code,
          message: out.body.error.message,
          stack: err instanceof Error ? err.stack : undefined,
        });
      }
      if (!res.headersSent) {
        sendJson(res, out.status, out.body);
      } else {
        res.end();
      }
    }
  });
}
