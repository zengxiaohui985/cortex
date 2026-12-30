import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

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
  "cookie",
  "set-cookie",
]);

const MAX_TRACE_LINES = 20;
const MAX_ERROR_TRACE_LINES = 50;
const MAX_BODY_CHARS = 160_000;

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
      out[k] = String(v)
        .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [MASKED]")
        .replace(/sk-[A-Za-z0-9_-]{12,}/g, "sk-[MASKED]");
    }
  }
  return out;
}

function capFrames(frames?: string[]): string[] | undefined {
  if (!frames || frames.length === 0) return undefined;
  if (frames.length <= 45) return frames.map((f) => f.slice(0, 4_000));
  return [
    ...frames.slice(0, 25).map((f) => f.slice(0, 4_000)),
    `... (${frames.length - 30} frames omitted) ...`,
    ...frames.slice(-5).map((f) => f.slice(0, 4_000)),
  ];
}

function capOutboundBody(body: unknown): unknown {
  if (body === undefined) return undefined;
  try {
    const raw = JSON.stringify(body);
    if (raw.length <= MAX_BODY_CHARS) return body;
    return { _truncated: true, length: raw.length, preview: raw.slice(0, MAX_BODY_CHARS) };
  } catch {
    return String(body).slice(0, 4_000);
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
      ...(entry.systemPrompt !== undefined ? { systemPrompt: entry.systemPrompt } : {}),
      ...(entry.outboundBody !== undefined ? { outboundBody: capOutboundBody(entry.outboundBody) } : {}),
      ...(entry.rawResponseFrames ? { rawResponseFrames: capFrames(entry.rawResponseFrames) } : {}),
      ...(entry.error ? { error: entry.error } : {}),
    };
    const line = JSON.stringify(record);
    const existing = existsSync(traceFile)
      ? readFileSync(traceFile, "utf8").split(/\r?\n/).filter(Boolean)
      : [];
    existing.push(line);
    const kept = existing.slice(-MAX_TRACE_LINES);
    writeFileSync(traceFile, kept.join("\n") + "\n", { mode: 0o600 });

    if (entry.error) {
      const errTraceFile = path.join(path.dirname(traceFile), "errors.jsonl");
      const errExisting = existsSync(errTraceFile)
        ? readFileSync(errTraceFile, "utf8").split(/\r?\n/).filter(Boolean)
        : [];
      errExisting.push(line);
      const errKept = errExisting.slice(-MAX_ERROR_TRACE_LINES);
      writeFileSync(errTraceFile, errKept.join("\n") + "\n", { mode: 0o600 });
    }
  } catch {
    // Tracing must NEVER break inference
  }
}
