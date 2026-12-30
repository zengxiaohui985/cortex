import { appendFileSync, existsSync, mkdirSync, renameSync, statSync, unlinkSync } from "node:fs";
import path from "node:path";

export type ErrorLogSource =
  | "gateway"
  | "pipeline"
  | "stream"
  | "admin"
  | "checkin"
  | "process";

export interface ErrorLogRecord {
  ts?: number;
  source: ErrorLogSource;
  requestId?: string;
  method?: string;
  path?: string;
  route?: string;
  channelId?: string | null;
  model?: string | null;
  statusCode?: number;
  errorCode: string;
  message: string;
  stack?: string;
  details?: Record<string, unknown>;
}

const MAX_STACK_CHARS = 4_000;
const MAX_DETAILS_CHARS = 8_000;
const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
const DEFAULT_MAX_BACKUPS = 3;

export function scrubSensitiveText(input: string): string {
  if (!input) return "";
  return input
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g, "[REDACTED_JWT]")
    .replace(/\bsk-[A-Za-z0-9_-]{12,}/g, "sk-[REDACTED]")
    .replace(
      /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|token|authorization|cookie)\s*([=:])\s*(?!Bearer\s)("[^"]*"|'[^']*'|[^\s,;&}"']+)/gi,
      "$1$2[REDACTED]",
    );
}

function formatShanghaiTimestamp(ts: number): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(new Date(ts));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "00";
  const ms = String(ts % 1000).padStart(3, "0");
  return `${get("year")}-${get("month")}-${get("day")} ${get("hour")}:${get("minute")}:${get("second")}.${ms} +08:00`;
}

function sanitizeDetails(details?: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!details) return undefined;
  try {
    const raw = JSON.stringify(details);
    const scrubbed = scrubSensitiveText(raw);
    if (scrubbed.length <= MAX_DETAILS_CHARS) {
      return JSON.parse(scrubbed) as Record<string, unknown>;
    }
    return { _truncated: true, length: scrubbed.length, preview: scrubbed.slice(0, MAX_DETAILS_CHARS) };
  } catch {
    return { _unserializable: true };
  }
}

export class ErrorLogger {
  private readonly logFilePath: string;
  private readonly maxBytes: number;
  private readonly maxBackups: number;
  private readonly echoStderr: boolean;

  constructor(
    logFilePath: string,
    opts?: { maxBytes?: number; maxBackups?: number; echoStderr?: boolean },
  ) {
    this.logFilePath = logFilePath;
    this.maxBytes = Math.max(1024, opts?.maxBytes ?? DEFAULT_MAX_BYTES);
    this.maxBackups = Math.max(1, opts?.maxBackups ?? DEFAULT_MAX_BACKUPS);
    this.echoStderr = opts?.echoStderr ?? true;
  }

  private rotateIfNeeded(incomingBytes: number): void {
    if (!existsSync(this.logFilePath)) return;
    let size = 0;
    try {
      size = statSync(this.logFilePath).size;
    } catch {
      return;
    }
    if (size + incomingBytes < this.maxBytes) return;

    const oldest = `${this.logFilePath}.${this.maxBackups}`;
    if (existsSync(oldest)) {
      try {
        unlinkSync(oldest);
      } catch {
        // ignore
      }
    }
    for (let i = this.maxBackups - 1; i >= 1; i -= 1) {
      const src = `${this.logFilePath}.${i}`;
      const dst = `${this.logFilePath}.${i + 1}`;
      if (existsSync(src)) {
        try {
          renameSync(src, dst);
        } catch {
          // ignore
        }
      }
    }
    try {
      renameSync(this.logFilePath, `${this.logFilePath}.1`);
    } catch {
      // ignore
    }
  }

  log(record: ErrorLogRecord): void {
    try {
      const ts = record.ts ?? Date.now();
      const time = formatShanghaiTimestamp(ts);
      const message = scrubSensitiveText(record.message || record.errorCode);
      const stack = record.stack
        ? scrubSensitiveText(record.stack).slice(0, MAX_STACK_CHARS)
        : undefined;
      const details = sanitizeDetails(record.details);

      const entry: Record<string, unknown> = {
        ts,
        time,
        source: record.source,
        ...(record.requestId ? { requestId: record.requestId } : {}),
        ...(record.method ? { method: record.method } : {}),
        ...(record.path ? { path: record.path } : {}),
        ...(record.route ? { route: record.route } : {}),
        ...(record.channelId != null ? { channelId: record.channelId } : {}),
        ...(record.model != null ? { model: record.model } : {}),
        ...(record.statusCode != null ? { statusCode: record.statusCode } : {}),
        errorCode: record.errorCode,
        message,
        ...(stack ? { stack } : {}),
        ...(details ? { details } : {}),
      };

      const line = `${JSON.stringify(entry)}\n`;
      mkdirSync(path.dirname(this.logFilePath), { recursive: true, mode: 0o700 });
      this.rotateIfNeeded(Buffer.byteLength(line, "utf8"));
      appendFileSync(this.logFilePath, line, { encoding: "utf8", mode: 0o600 });

      if (this.echoStderr) {
        const target =
          record.channelId || record.model
            ? `${record.channelId ?? "-"}/${record.model ?? "-"}`
            : record.path || record.route || "-";
        console.error(
          `[ERROR] ${time} [${record.source}] ${record.requestId ?? "-"} ${target} (${record.statusCode ?? "-"} ${record.errorCode}): ${message}`,
        );
      }
    } catch {
      // Logging must NEVER crash request handling
    }
  }
}
