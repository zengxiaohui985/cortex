import { randomBytes } from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { CortexError, serializeCortexError, type CanonicalEvent } from "@cortex/contracts";
import { computeAdvertisedLimits } from "@cortex/control-plane";
import {
  createAnthropicSseEncoder,
  createOpenAIResponsesSseEncoder,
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

const MAX_BODY_BYTES = 32 * 1024 * 1024;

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
  let totalBytes = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > MAX_BODY_BYTES) {
      throw new CortexError("invalid_request", "请求体超过 32MB 限制", { httpStatus: 413 });
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new CortexError("invalid_request", "请求体 JSON 格式错误");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new CortexError("invalid_request", "请求体必须为 JSON 对象");
  }
  return parsed as Record<string, unknown>;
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

function decodeCwdHeader(val: string | string[] | undefined): string | undefined {
  if (typeof val !== "string" || !val.trim()) return undefined;
  try {
    return decodeURIComponent(val);
  } catch {
    return val;
  }
}

export function createGatewayServer(opts: GatewayServerOptions): http.Server {
  const { adminDeps, adminRootAbs } = opts;

  return http.createServer(async (req, res) => {
    const rawUrl = req.url ?? "/";
    const pathname = rawUrl.split("?", 1)[0];
    let activeRequestId: string | undefined;
    let activeRoute: string | undefined;
    let activeResponseId: string | undefined;
    const isAnthropicAlias = pathname === "/anthropic/v1/messages";
    const isResponsesPath = pathname === "/v1/responses";
    const isMessagesPath = pathname === "/v1/messages" || isAnthropicAlias;

    try {
      // 1. Health check
      if (req.method === "GET" && pathname === "/healthz") {
        sendJson(res, 200, { ok: true, service: "cortex", version: "2.0.0", port: adminDeps.listenPort });
        return;
      }

      // 2. Admin API MUST run before static handler
      if (await handleAdminApi(req, res, adminDeps)) return;

      // 3. Admin zero-build ES Modules static files
      if (await handleAdminStatic(req, res, adminRootAbs, adminDeps.adminSession, adminDeps.listenPort)) return;

      // 4. Data plane auth (/v1/* and /anthropic/v1/*)
      if (!pathname.startsWith("/v1/") && !isAnthropicAlias) {
        sendJson(res, 404, { error: { code: "not_found", type: "not_found_error", message: `未找到路径: ${pathname}` } });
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

      // 5. GET /v1/models (pure in-memory peek, conservative real window broadcast)
      if (req.method === "GET" && pathname === "/v1/models") {
        const routes = adminDeps.config.listRoutes().filter((r) => r.enabled);
        const data = [];
        for (const r of routes) {
          const models = [];
          for (const t of r.targets) {
            const m = adminDeps.catalog.peekModel
              ? adminDeps.catalog.peekModel(t.channelId, t.model)
              : await adminDeps.catalog.getModel(t.channelId, t.model);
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
      const cwdHeader = decodeCwdHeader(req.headers["x-cortex-cwd"]);
      const pickHeader = (name: string): string | undefined => {
        const v = req.headers[name];
        return typeof v === "string" && v.trim() ? v.trim() : undefined;
      };
      const sessionHint =
        pickHeader("x-cortex-session-hint") ??
        pickHeader("x-cortex-session-id") ??
        pickHeader("x-session-id") ??
        pickHeader("x-opencode-session-id") ??
        pickHeader("x-conversation-id");
      const metaCtx = { cwd: cwdHeader, clientKeyId: apiKeyRecord?.name ?? "local", sessionHint };

      const abortController = new AbortController();
      res.on("close", () => {
        if (!res.writableEnded) abortController.abort();
      });

      const buildHeaders = (meta: {
        requestId: string;
        tier: string;
        effortResolved: string | null;
        warnings: string[];
      }): Record<string, string> => ({
        "x-cortex-request-id": meta.requestId,
        "x-cortex-effort-tier": meta.tier,
        ...(meta.effortResolved ? { "x-cortex-reasoning-resolved": meta.effortResolved } : {}),
        ...(meta.warnings.length ? { "x-cortex-warnings": encodeURIComponent(meta.warnings.join("; ")) } : {}),
      });

      // 6. POST /v1/chat/completions
      if (pathname === "/v1/chat/completions") {
        const canonical = decodeOpenAIChatRequest(body, metaCtx);
        const { meta, stream } = await adminDeps.pipeline.run(canonical, abortController.signal, {
          apiKeyId: apiKeyRecord?.id ?? null,
        });
        activeRequestId = meta.requestId;
        activeRoute = meta.route;
        const chatId = `chatcmpl_${randomBytes(12).toString("hex")}`;
        const respHeaders = buildHeaders(meta);

        if (canonical.stream) {
          res.writeHead(200, {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-cache",
            connection: "keep-alive",
            ...respHeaders,
          });
          let toolIdx = 0;
          for await (const ev of stream) {
            const chunk = encodeOpenAIChatSseChunk(chatId, meta.route, ev, toolIdx);
            if (ev.type === "tool_call") toolIdx += 1;
            if (chunk) res.write(chunk);
          }
          res.end();
        } else {
          const events: CanonicalEvent[] = [];
          for await (const ev of stream) events.push(ev);
          sendJson(res, 200, encodeOpenAIChatCompletion(chatId, meta.route, events), respHeaders);
        }
        return;
      }

      // 7. POST /v1/responses
      if (isResponsesPath) {
        const canonical = decodeOpenAIResponsesRequest(body, metaCtx);
        const { meta, stream } = await adminDeps.pipeline.run(canonical, abortController.signal, {
          apiKeyId: apiKeyRecord?.id ?? null,
        });
        activeRequestId = meta.requestId;
        activeRoute = meta.route;
        const respId = `resp_${randomBytes(12).toString("hex")}`;
        activeResponseId = respId;
        const respHeaders = buildHeaders(meta);

        if (canonical.stream) {
          res.writeHead(200, {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-cache",
            connection: "keep-alive",
            ...respHeaders,
          });
          const enc = createOpenAIResponsesSseEncoder(respId, meta.route);
          res.write(enc.start());
          for await (const ev of stream) {
            const chunk = enc.push(ev);
            if (chunk) res.write(chunk);
          }
          const tail = enc.finish();
          if (tail) res.write(tail);
          res.end();
        } else {
          const events: CanonicalEvent[] = [];
          for await (const ev of stream) events.push(ev);
          sendJson(res, 200, encodeOpenAIResponsesResult(respId, meta.route, events), respHeaders);
        }
        return;
      }

      // 8. POST /v1/messages & /anthropic/v1/messages
      if (isMessagesPath) {
        const canonical = decodeAnthropicMessagesRequest(body, metaCtx);
        const { meta, stream } = await adminDeps.pipeline.run(canonical, abortController.signal, {
          apiKeyId: apiKeyRecord?.id ?? null,
        });
        activeRequestId = meta.requestId;
        activeRoute = meta.route;
        const msgId = `msg_${randomBytes(12).toString("hex")}`;
        const respHeaders = buildHeaders(meta);

        if (canonical.stream) {
          res.writeHead(200, {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-cache",
            connection: "keep-alive",
            ...respHeaders,
          });
          const enc = createAnthropicSseEncoder(msgId, meta.route);
          res.write(enc.start());
          for await (const ev of stream) {
            const chunk = enc.push(ev);
            if (chunk) res.write(chunk);
          }
          const tail = enc.finish();
          if (tail) res.write(tail);
          res.end();
        } else {
          const events: CanonicalEvent[] = [];
          for await (const ev of stream) events.push(ev);
          sendJson(res, 200, encodeAnthropicMessage(msgId, meta.route, events), respHeaders);
        }
        return;
      }

      sendJson(res, 404, { error: { code: "not_found", type: "not_found_error", message: `未找到推理接口: ${pathname}` } });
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
          message: err instanceof Error ? err.message : out.body.error.message,
          stack: err instanceof Error ? err.stack : undefined,
        });
      }
      if (!res.headersSent) {
        const errHeaders = activeRequestId ? { "x-cortex-request-id": activeRequestId } : undefined;
        sendJson(res, out.status, out.body, errHeaders);
      } else {
        if (isMessagesPath) {
          res.write(`event: error\ndata: ${JSON.stringify({ type: "error", error: out.body.error })}\n\n`);
        } else if (isResponsesPath) {
          res.write(
            `event: response.failed\ndata: ${JSON.stringify({
              type: "response.failed",
              response: {
                id: activeResponseId ?? `resp_${randomBytes(12).toString("hex")}`,
                status: "failed",
                error: out.body.error,
              },
            })}\n\n`,
          );
        } else {
          // OpenAI Chat midstream error frame — intentionally NO [DONE]
          res.write(`data: ${JSON.stringify(out.body)}\n\n`);
        }
        res.end();
      }
    }
  });
}
