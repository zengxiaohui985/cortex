import type { IncomingMessage, ServerResponse } from "node:http";
import { readFile, writeFile, stat, rename, unlink } from "node:fs/promises";
import { randomUUID, timingSafeEqual } from "node:crypto";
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
