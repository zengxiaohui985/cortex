import type { IncomingMessage, ServerResponse } from "node:http";
import { readFile, writeFile, stat, rename, unlink } from "node:fs/promises";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { BackendError } from "../../packages/backend-adapters/error.ts";
import { emitErrorEvent } from "../../packages/core/error-log.ts";
import { resourceLimits } from "../../packages/core/resource-limits.ts";
import { fail } from "../../packages/core/protocol.ts";

export const sameKey = (given: string, expected: string) => {
  const a = Buffer.from(given),
    b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
};

export const loopback = (req: IncomingMessage) =>
  ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(
    req.socket.remoteAddress ?? "",
  );

export function json(res: ServerResponse, status: number, value: any) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(value));
}

export async function body(
  req: IncomingMessage,
  onSize?: (size: number) => void,
) {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    onSize?.(size);
    if (size > resourceLimits.requestBytes) {
      req.resume();
      fail(
        "request_too_large",
        `Request body exceeds the local ${resourceLimits.requestBytes / 1048576} MiB memory protection limit; reduce attachments or adjust GATEWAY_REQUEST_LIMIT_MIB`,
        "request_body_size_limit",
      );
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    fail("invalid_request", "Invalid JSON");
  }
}

export async function upsertEnvFileVar(
  envPath: string | undefined,
  varName: string,
  value: string,
) {
  if (!/^[A-Z0-9_]{2,80}$/.test(varName))
    fail("invalid_config", "Invalid environment variable name");
  if (value.includes("\n") || value.includes("\r"))
    fail("invalid_config", "API key cannot contain newlines");
  if (envPath) {
    let existing = "";
    try {
      existing = await readFile(envPath, "utf8");
    } catch {}
    const lines = existing ? existing.split(/\r?\n/) : [];
    const prefix = `${varName}=`;
    const idx = lines.findIndex((l) => l.startsWith(prefix));
    if (value) {
      if (idx >= 0) lines[idx] = `${prefix}${value}`;
      else if (lines.length && lines[lines.length - 1] === "") {
        lines.splice(lines.length - 1, 0, `${prefix}${value}`);
      } else {
        lines.push(`${prefix}${value}`);
      }
    } else if (idx >= 0) {
      lines.splice(idx, 1);
    }
    const temp = `${envPath}.${randomUUID()}.tmp`;
    try {
      await writeFile(
        temp,
        lines.join("\n") + (lines.at(-1) === "" ? "" : "\n"),
        { mode: 0o600, flag: "wx" },
      );
      await rename(temp, envPath);
    } finally {
      await unlink(temp).catch(() => {});
    }
  }
  if (value) process.env[varName] = value;
  else delete process.env[varName];
}

export function gatewayErrorStatus(code: string): number {
  if (code === "request_too_large") return 400;
  if (
    [
      "invalid_tool_response",
      "codex_turn_failed",
      "backend_not_ready",
      "upstream_too_large",
      "downstream_too_large",
      "downstream_timeout",
      "queue_timeout",
      "codex_cleanup_failed",
      "upstream_timeout",
      "codex_disconnected",
    ].includes(code)
  )
    return 422;
  if (code === "model_unavailable" || code === "key_not_found") return 404;
  if (code.endsWith("_conflict")) return 409;
  if (code === "queue_full" || code === "resource_limit") return 429;
  if (/^(invalid_request|invalid_config|unsupported_)/.test(code)) return 400;
  return 502;
}

export function sendGatewayError(
  res: ServerResponse,
  id: string,
  error: unknown,
  recovery?: unknown,
) {
  const code = error instanceof BackendError ? error.code : "gateway_error";
  const reason = error instanceof BackendError ? error.reason : undefined;
  const status = gatewayErrorStatus(code);
  emitErrorEvent({
    event: "gateway_error",
    request_id: id,
    http_status: status,
    error_code: code,
    error_reason: reason,
  });
  if (res.destroyed || res.headersSent) return;
  json(res, status, {
    error: {
      code,
      ...(error instanceof BackendError && error.reason
        ? { reason: error.reason }
        : {}),
      ...(recovery ? { recovery } : {}),
      message:
        error instanceof BackendError
          ? code === "invalid_tool_response"
            ? "Model returned an invalid client-tool envelope. No new client tool was dispatched. Retry the same turn manually."
            : error.message
          : "Gateway request failed",
    },
    request_id: id,
  });
}

export async function rotateLogFile(
  logPath: string,
  maxBytes = 10 * 1024 * 1024,
  maxFiles = 7,
) {
  try {
    const info = await stat(logPath);
    if (info.size < maxBytes) return false;
    await unlink(`${logPath}.${maxFiles}`).catch(() => {});
    for (let i = maxFiles - 1; i >= 1; i--) {
      await rename(`${logPath}.${i}`, `${logPath}.${i + 1}`).catch(() => {});
    }
    await rename(logPath, `${logPath}.1`).catch(() => {});
    return true;
  } catch {
    return false;
  }
}
