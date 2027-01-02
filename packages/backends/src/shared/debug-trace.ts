import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { sanitizeSensitiveValue, scrubSensitiveText } from "@cortex/contracts";
import { getPlatformAdapter } from "@cortex/platform";

export interface DebugTraceEntry {
  ts?: number;
  channel: string;
  preset: string;
  wireProtocol: string;
  model: string;
  endpoint: string;
  headers?: Record<string, string>;
  systemPrompt?: string;
  outboundBody?: unknown;
  rawResponseFrames?: string[];
  error?: string;
}

const SENSITIVE_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "x-api-key",
  "x-ide-token",
  "x-cloudide-token",
  "x-user-id",
  "x-enterprise-id",
  "x-tenant-id",
  "x-device-id",
  "x-lobsterai-external-user-message",
  "x-lobsterai-user-message",
  "cookie",
  "set-cookie",
]);

const MAX_TRACE_LINES = 20;
const MAX_ERROR_TRACE_LINES = 50;
const MAX_BODY_CHARS = 160_000;
const MAX_SYSTEM_CHARS = 160_000;
const MAX_ERROR_CHARS = 8_000;

export function maskDebugHeaders(
  headers?: Record<string, string>,
): Record<string, string> | undefined {
  if (!headers) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    const lk = k.toLowerCase();
    if (SENSITIVE_HEADERS.has(lk)) {
      out[k] = v ? `[MASKED len=${v.length}]` : "";
    } else {
      out[k] = scrubSensitiveText(String(v));
    }
  }
  return out;
}

function capFrames(frames?: string[]): string[] | undefined {
  if (!frames || frames.length === 0) return undefined;
  const clean = (f: string) => scrubSensitiveText(f).slice(0, 4_000);
  if (frames.length <= 45) return frames.map(clean);
  return [
    ...frames.slice(0, 25).map(clean),
    `... (${frames.length - 30} frames omitted) ...`,
    ...frames.slice(-5).map(clean),
  ];
}

function capOutboundBody(body: unknown): unknown {
  if (body === undefined) return undefined;
  try {
    const sanitized = sanitizeSensitiveValue(body);
    const raw = JSON.stringify(sanitized);
    if (raw.length <= MAX_BODY_CHARS) return sanitized;
    return { _truncated: true, length: raw.length, preview: raw.slice(0, MAX_BODY_CHARS) };
  } catch {
    return scrubSensitiveText(String(body)).slice(0, 4_000);
  }
}

export function createFrameCollector(): {
  push(frame: string, pinned?: boolean): void;
  getFrames(): string[];
} {
  const head: string[] = [];
  const tail: string[] = [];
  const pinnedFrames: string[] = [];
  let total = 0;
  return {
    push(frame: string, pinned = false) {
      total += 1;
      const clipped = frame.slice(0, 4_000);
      if (head.length < 25) {
        head.push(clipped);
      } else {
        tail.push(clipped);
        if (tail.length > 5) tail.shift();
        if (pinned && pinnedFrames.length < 10) {
          pinnedFrames.push(clipped);
        }
      }
    },
    getFrames() {
      if (total <= 25) return head;
      const tailSet = new Set(tail);
      const extraPinned = pinnedFrames.filter((f) => !tailSet.has(f));
      const omitted = Math.max(0, total - head.length - tail.length - extraPinned.length);
      return [
        ...head,
        ...(omitted > 0 ? [`... (${omitted} frames omitted) ...`] : []),
        ...extraPinned,
        ...tail,
      ];
    },
  };
}

function appendBoundedJsonlSync(filePath: string, line: string, maxLines: number): void {
  const existing = existsSync(filePath)
    ? readFileSync(filePath, "utf8").split(/\r?\n/).filter(Boolean)
    : [];
  existing.push(line);
  const kept = existing.slice(-maxLines);
  const text = kept.join("\n") + "\n";
  const tmpPath = `${filePath}.tmp.${process.pid}`;
  writeFileSync(tmpPath, text, { encoding: "utf8", mode: 0o600 });
  getPlatformAdapter().fs.replaceFileAtomicSync(tmpPath, filePath, text);
}

export function appendDebugTrace(
  traceFile: string | undefined,
  entry: DebugTraceEntry,
): void {
  if (!traceFile) return;
  try {
    mkdirSync(path.dirname(traceFile), { recursive: true, mode: 0o700 });
    const record = {
      ts: entry.ts ?? Date.now(),
      channel: entry.channel,
      preset: entry.preset,
      wireProtocol: entry.wireProtocol,
      model: entry.model,
      endpoint: entry.endpoint,
      ...(entry.headers ? { headers: maskDebugHeaders(entry.headers) } : {}),
      ...(entry.systemPrompt !== undefined
        ? { systemPrompt: scrubSensitiveText(entry.systemPrompt).slice(0, MAX_SYSTEM_CHARS) }
        : {}),
      ...(entry.outboundBody !== undefined ? { outboundBody: capOutboundBody(entry.outboundBody) } : {}),
      ...(entry.rawResponseFrames ? { rawResponseFrames: capFrames(entry.rawResponseFrames) } : {}),
      ...(entry.error ? { error: scrubSensitiveText(entry.error).slice(0, MAX_ERROR_CHARS) } : {}),
    };
    const line = JSON.stringify(record);
    appendBoundedJsonlSync(traceFile, line, MAX_TRACE_LINES);

    if (entry.error) {
      const errTraceFile = path.join(path.dirname(traceFile), "errors.jsonl");
      appendBoundedJsonlSync(errTraceFile, line, MAX_ERROR_TRACE_LINES);
    }
  } catch {
    // Tracing must NEVER break inference
  }
}
