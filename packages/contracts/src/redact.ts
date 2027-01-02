const SENSITIVE_KEY_NAME_RE =
  /^(?:api[-_]?key|apikey|access[-_]?token|refresh[-_]?token|id[-_]?token|client[-_]?secret|private[-_]?key|secret[-_]?key|secret|password|passwd|pwd|authorization|proxy[-_]?authorization|cookie|set[-_]?cookie|x[-_]api[-_]key|x[-_]ide[-_]token|x[-_]cloudide[-_]token)$/i;

/**
 * Pure zero-dependency secret scrubber shared across storage, privacy, orchestrator, and backends.
 */
export function scrubSensitiveText(input: string): string {
  if (!input) return "";
  return input
    // Database connection URLs with credentials
    .replace(
      /\b((?:jdbc:)?(?:mysql|postgresql|postgres|mongodb(?:\+srv)?|redis|amqp):\/\/)([^\s"'<>]+)/gi,
      (_full, scheme: string, rest: string) =>
        rest.includes("@") ? `${scheme}[REDACTED]` : _full,
    )
    // HTTP Bearer / Basic auth headers
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[REDACTED]")
    .replace(/\b(Basic\s+)[A-Za-z0-9+/=]{8,}/gi, "$1[REDACTED]")
    // JWTs
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g, "[REDACTED_JWT]")
    // Known API key prefixes (OpenAI, Cortex, GitHub, AWS, Google)
    .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|ctx_[A-Za-z0-9_]{12,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35})\b/g, (m) =>
      m.startsWith("ctx_") ? "ctx_[REDACTED]" : m.startsWith("sk-") ? "sk-[REDACTED]" : "[REDACTED_KEY]",
    )
    // Quoted JSON / JS key-value secrets: "api_key":"secret" or 'token': 'secret'
    .replace(
      /(["'])(api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|private[_-]?key|secret[_-]?key|secret|password|passwd|pwd|token|authorization|cookie|x-api-key)\1\s*[:=]\s*(["'])(?:\\.|[^\\])*?\3/gi,
      '$1$2$1:$3[REDACTED]$3',
    )
    // Unquoted KV secrets: api_key=secret, token:"abc", Authorization: xxx
    .replace(
      /\b(api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|private[_-]?key|secret[_-]?key|password|passwd|pwd|token|authorization|cookie)\s*([=:])\s*(?!Bearer\s+|Basic\s+|\[REDACTED\])("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;&}"']+)/gi,
      "$1$2[REDACTED]",
    );
}

/**
 * Recursively scrubs strings and redacts sensitive object keys before serialization/logging.
 */
export function sanitizeSensitiveValue(
  value: unknown,
  seen: WeakSet<object> = new WeakSet(),
  depth: number = 0,
): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return scrubSensitiveText(value);
  if (typeof value !== "object") return value;
  if (depth >= 12) return "[TRUNCATED_DEPTH]";
  if (seen.has(value)) return "[CIRCULAR]";
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeSensitiveValue(item, seen, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_KEY_NAME_RE.test(k) && v !== undefined && v !== null && v !== "") {
      out[k] = typeof v === "string" ? `[REDACTED len=${v.length}]` : "[REDACTED]";
    } else {
      out[k] = sanitizeSensitiveValue(v, seen, depth + 1);
    }
  }
  return out;
}
