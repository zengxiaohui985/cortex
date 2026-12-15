export type TokenUsage = {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cachedInputTokens?: number;
  cacheWriteInputTokens?: number;
  reasoningOutputTokens?: number;
  source:
    | "codex-client"
    | "antigravity-client"
    | "phanthy-client"
    | "workbuddy-client"
    | "codebuddy-intl-client"
    | "trae-client"
    | "qoder-client"
    | "minimax-client"
    | "lobsterai-client"
    | "doubao-client"
    | "upstream";
};
const count = (v: unknown): number | null => {
  if (typeof v === "string" && /^\d{1,15}$/.test(v)) v = Number(v);
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null;
};
/** Accept measured counters only; missing values are never replaced by zero. */
export function normalizeUsage(
  value: any,
  source: TokenUsage["source"] = "upstream",
): TokenUsage | null {
  const input = count(value?.inputTokens),
    output = count(value?.outputTokens);
  if (
    input === null ||
    output === null ||
    !Number.isSafeInteger(input + output)
  )
    return null;
  const total = count(value?.totalTokens);
  if (
    value?.totalTokens != null &&
    (total === null || total !== input + output)
  )
    return null;
  const result: TokenUsage = {
    inputTokens: input,
    outputTokens: output,
    totalTokens: input + output,
    source,
  };
  for (const [key, limit] of [
    ["cachedInputTokens", input],
    ["cacheWriteInputTokens", input],
    ["reasoningOutputTokens", output],
  ] as const) {
    const n = count(value?.[key]);
    if (n !== null && n <= limit) result[key] = n;
  }
  return result;
}
export function codexTokenUsage(
  message: any,
  threadId: string,
  useLast = false,
): TokenUsage | null {
  if (
    message.method !== "thread/tokenUsage/updated" ||
    message.params?.threadId !== threadId
  )
    return null;
  // Fresh ephemeral threads use cumulative `total`; reused multi-turn threads use per-turn `last`.
  const bucket = useLast
    ? (message.params.tokenUsage?.last ?? message.params.tokenUsage?.total)
    : message.params.tokenUsage?.total;
  return normalizeUsage(bucket, "codex-client");
}
/** Installed Antigravity ModelUsageStats uses separate uncached/read/write input
 * counters. Its proto3 uint64 scalars omit zero values in JSON; decode those
 * defaults only inside an existing usage message, never for absent metadata. */
export function antigravityModelUsage(raw: any): TokenUsage | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const tokenFields = [
    "inputTokens",
    "outputTokens",
    "cacheReadTokens",
    "cacheWriteTokens",
  ];
  if (!tokenFields.some((key) => Object.hasOwn(raw, key))) return null;
  const scalar = (key: string) =>
    raw[key] === undefined ? 0 : count(raw[key]);
  const uncached = scalar("inputTokens"),
    output = scalar("outputTokens"),
    read = scalar("cacheReadTokens"),
    write = scalar("cacheWriteTokens");
  if (uncached === null || output === null || read === null || write === null)
    return null;
  const input = uncached + read + write;
  if (!Number.isSafeInteger(input)) return null;
  return normalizeUsage(
    {
      inputTokens: input,
      outputTokens: output,
      cachedInputTokens: read,
      cacheWriteInputTokens: write,
      reasoningOutputTokens: raw.thinkingOutputTokens,
    },
    "antigravity-client",
  );
}
export function antigravityTokenUsage(steps: any[]): TokenUsage | null {
  const responses = steps.filter(
    (s) => s.type === "CORTEX_STEP_TYPE_PLANNER_RESPONSE" || s.plannerResponse,
  );
  if (!responses.length) return null;
  const usages = responses.map((s) =>
    antigravityModelUsage(s.metadata?.modelUsage),
  );
  if (usages.some((u) => !u)) return null; // Incomplete multi-step accounting must not appear as a full total.
  const result: TokenUsage = {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    source: "antigravity-client",
  };
  for (const u of usages as TokenUsage[]) {
    result.inputTokens += u.inputTokens;
    result.outputTokens += u.outputTokens;
    result.totalTokens += u.totalTokens;
  }
  for (const key of [
    "cachedInputTokens",
    "cacheWriteInputTokens",
    "reasoningOutputTokens",
  ] as const)
    if (usages.every((u) => u![key] !== undefined))
      result[key] = usages.reduce((n, u) => n + u![key]!, 0);
  return normalizeUsage(result, "antigravity-client");
}
export function openAIUsage(u: TokenUsage | null) {
  return u
    ? {
        prompt_tokens: u.inputTokens,
        completion_tokens: u.outputTokens,
        total_tokens: u.totalTokens,
        ...(u.cachedInputTokens !== undefined
          ? { prompt_tokens_details: { cached_tokens: u.cachedInputTokens } }
          : {}),
        ...(u.reasoningOutputTokens !== undefined
          ? {
              completion_tokens_details: {
                reasoning_tokens: u.reasoningOutputTokens,
              },
            }
          : {}),
      }
    : null;
}
/** Meter known attempt counters once; missing attempts remain explicitly partial at the caller. */
export function sumKnownUsage(
  values: (TokenUsage | null)[],
): TokenUsage | null {
  const known = values.filter((u): u is TokenUsage => u !== null);
  if (!known.length) return null;
  const total: any = {
    inputTokens: known.reduce((n, u) => n + u.inputTokens, 0),
    outputTokens: known.reduce((n, u) => n + u.outputTokens, 0),
  };
  for (const key of [
    "cachedInputTokens",
    "cacheWriteInputTokens",
    "reasoningOutputTokens",
  ] as const)
    if (known.every((u) => u[key] !== undefined))
      total[key] = known.reduce((n, u) => n + u[key]!, 0);
  return normalizeUsage(total, known[0].source);
}
