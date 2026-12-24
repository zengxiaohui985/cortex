export const MIN_RETRY_AFTER_MS = 5_000;
export const MAX_RETRY_AFTER_MS = 60 * 60_000;

export function parseRetryAfterMs(
  headerValue: string | null | undefined,
  now = Date.now(),
): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = String(headerValue).trim();
  if (!trimmed) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const ms = Math.round(Number(trimmed) * 1000);
    if (!Number.isFinite(ms) || ms <= 0) return undefined;
    return Math.max(MIN_RETRY_AFTER_MS, Math.min(MAX_RETRY_AFTER_MS, ms));
  }
  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    const delta = parsedDate - now;
    if (delta <= 0) return undefined;
    return Math.max(MIN_RETRY_AFTER_MS, Math.min(MAX_RETRY_AFTER_MS, delta));
  }
  return undefined;
}

export class BackendError extends Error {
  code: string;
  reason?: string;
  completionKnown: boolean;
  retryable: boolean;
  retryAfterMs?: number;
  diagnostics: Record<string, number>;
  // Internal in-memory repair guidance (schema-only, never persisted or exposed).
  repairHint?: string;
  // Internal lifecycle signal, never a timeout-based confirmation or wire field.
  cleanupPending?: Promise<void>;
  constructor(
    code: string,
    message: string,
    reason?: string,
    options: {
      completionKnown?: boolean;
      retryable?: boolean;
      retryAfterMs?: number;
      diagnostics?: Record<string, number>;
      repairHint?: string;
    } = {},
  ) {
    super(message);
    this.code = code;
    this.reason = reason;
    this.completionKnown = options.completionKnown === true;
    this.retryable = options.retryable === true;
    if (
      typeof options.retryAfterMs === "number" &&
      Number.isFinite(options.retryAfterMs) &&
      options.retryAfterMs > 0
    ) {
      this.retryAfterMs = Math.max(
        MIN_RETRY_AFTER_MS,
        Math.min(MAX_RETRY_AFTER_MS, Math.round(options.retryAfterMs)),
      );
    }
    this.diagnostics = options.diagnostics ?? {};
    if (typeof options.repairHint === "string" && options.repairHint) {
      this.repairHint = options.repairHint;
    }
  }
}
