import type { ToolCall } from "@cortex/contracts";

export interface NormalizedCallsResult {
  extraText: string;
  calls: ToolCall[];
}

export interface FallbackPayloadHelpers {
  isAllowedTool(name: string): boolean;
  nextCallId(name: string): string;
  tryParseToolJson(raw: string): unknown;
  normalizeParsedCalls(obj: unknown): NormalizedCallsResult;
  serializeToolArgs(rawArgs: unknown): string;
  stripOuterFence(raw: string): string;
}

export interface DialectExtractResult {
  text: string;
  calls: ToolCall[];
  /** True when the fallback syntax was cleanly balanced without repairs or orphan noise. */
  degraded: boolean;
}

const WRAPPER_INVOCATION_NAMES = new Set(["cortex_tool", "tool_call", "minimax:tool_call"]);
const JSON_NUMBER_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

// XML <function=...><parameter=...> (Qwen / MiniMax fallback inside <tool_call>)
const XML_FUNCTION_RE =
  /<function(?:=|\s+name=["']?)([^"'>\s]+)["']?\s*>([\s\S]*?)(?=<function(?:=|\s+name=)|<\/function>|$)/gi;
const XML_PARAMETER_RE =
  /<parameter(?:=|\s+name=["']?)([^"'>\s]+)["']?\s*>([\s\S]*?)(?=<parameter(?:=|\s+name=)|<\/parameter>|<\/function>|$)/gi;

// GLM-style `tool_name<arg_key>k</arg_key><arg_value>v</arg_value>` inside <tool_call>
const GLM_ARG_PAIR_RE =
  /<arg_key>([\s\S]*?)<\/arg_key>\s*<arg_value>([\s\S]*?)<\/arg_value>/gi;

// Unified <invoke> + DSML <｜DSML｜invoke> dialect grammar
const DSML_PREFIX = "[|｜]+\\s*DSML\\s*[|｜]+\\s*";
const DSML_INVOKE_OPEN_RE = new RegExp(`<${DSML_PREFIX}invoke\\b[^>]*>`, "gi");
const INVOKE_BLOCK_RE = new RegExp(
  `<(invoke|${DSML_PREFIX}invoke)\\b([^>\\n]{0,512})>([\\s\\S]*?)(?:<\\/\\1\\s*>|<\\/${DSML_PREFIX}invoke\\s*>|(?=<\\/?${DSML_PREFIX}(?:invoke|(?:function_)?calls)\\b))`,
  "gi",
);
const INVOKE_PARAM_TOKEN_RE = new RegExp(
  `(?:(<(?:${DSML_PREFIX})?parameter\\b(?=[ \\t]+[^>\\n]*\\bname\\s*=)([^>\\n]{0,512})>)|((?:<\\/?|\\/)?${DSML_PREFIX}parameter\\b(?=[ \\t]+[^>\\n]*\\bname\\s*=)([^>\\n]{0,512})>)|(<\\/(?:${DSML_PREFIX})?parameter\\s*>)|((?:<\\/?|\\/)?${DSML_PREFIX}parameter\\s*>))`,
  "gi",
);
const INVOKE_PARAM_OPEN_CHECK_RE = new RegExp(`<(?:${DSML_PREFIX})?parameter\\b`, "i");
const TRAILING_ORPHAN_PARAM_CLOSE_RE = new RegExp(
  `(?:\\s*(?:<\\/(?:${DSML_PREFIX})?parameter\\s*>|(?:<\\/?|\\/)?${DSML_PREFIX}parameter\\s*>))+\\s*$`,
  "i",
);
const BALANCED_WRAPPER_PAIR_RE = new RegExp(
  `(?:<function_calls>[ \\t\\r\\n]*<\\/function_calls>|<${DSML_PREFIX}(?:function_)?calls\\s*>[ \\t\\r\\n]*<\\/${DSML_PREFIX}(?:function_)?calls\\s*>)`,
  "gi",
);
const ORPHAN_DSML_WRAPPER_RE = new RegExp(
  `(?:<\\/?|\\/)?${DSML_PREFIX}(?:(?:function_)?calls|invoke)\\s*>`,
  "gi",
);
const STANDALONE_WRAPPER_LINE_RE = new RegExp(
  `^[ \\t]*(?:(?:<\\/?|\\/)?${DSML_PREFIX}(?:function_)?calls\\s*>[ \\t]*)+$`,
  "i",
);

export function coerceParamValue(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (
    trimmed.startsWith("{") ||
    trimmed.startsWith("[") ||
    trimmed === "true" ||
    trimmed === "false" ||
    trimmed === "null" ||
    JSON_NUMBER_RE.test(trimmed)
  ) {
    try {
      return JSON.parse(trimmed) as unknown;
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

export function hasDsmlInvokeTag(text: string): boolean {
  DSML_INVOKE_OPEN_RE.lastIndex = 0;
  return DSML_INVOKE_OPEN_RE.test(text);
}

/**
 * Removes standalone stray foreign wrapper lines (e.g. repeated `<｜｜DSML｜｜ calls>`
 * leaked into assistant text) outside fenced code blocks, without touching inline prose
 * mentions or blocks containing unextracted invokes.
 */
export function stripStrayDsmlWrappers(text: string): string {
  if (!text || !/DSML/i.test(text)) return text;
  if (hasDsmlInvokeTag(text)) return text;
  const lines = text.split("\n");
  const kept: string[] = [];
  let inFence = false;
  let removed = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^```/.test(trimmed)) {
      inFence = !inFence;
      kept.push(line);
      continue;
    }
    if (!inFence && trimmed && STANDALONE_WRAPPER_LINE_RE.test(trimmed)) {
      removed = true;
      continue;
    }
    kept.push(line);
  }
  return removed ? kept.join("\n").trim() : text;
}

function parseXmlFunctionPayload(
  cleaned: string,
  helpers: FallbackPayloadHelpers,
): ToolCall[] {
  const calls: ToolCall[] = [];
  XML_FUNCTION_RE.lastIndex = 0;
  let fm: RegExpExecArray | null;
  while ((fm = XML_FUNCTION_RE.exec(cleaned)) !== null) {
    const name = fm[1].trim();
    if (!helpers.isAllowedTool(name)) continue;
    const body = fm[2];
    const args: Record<string, unknown> = {};
    XML_PARAMETER_RE.lastIndex = 0;
    let pm: RegExpExecArray | null;
    while ((pm = XML_PARAMETER_RE.exec(body)) !== null) {
      const paramName = pm[1].trim();
      if (!paramName) continue;
      const rawVal = pm[2].replace(/<\/parameter>\s*$/i, "");
      args[paramName] = coerceParamValue(rawVal);
    }
    calls.push({
      id: helpers.nextCallId(name),
      name,
      arguments: JSON.stringify(args),
    });
  }
  return calls;
}

function parseGlmArgPayload(
  cleaned: string,
  helpers: FallbackPayloadHelpers,
): ToolCall[] {
  const firstKeyIdx = cleaned.search(/<arg_key>/i);
  if (firstKeyIdx <= 0) return [];
  const name = cleaned.slice(0, firstKeyIdx).trim();
  if (!name || /\s/.test(name) || !helpers.isAllowedTool(name)) return [];
  const args: Record<string, unknown> = {};
  GLM_ARG_PAIR_RE.lastIndex = 0;
  let gm: RegExpExecArray | null;
  let count = 0;
  while ((gm = GLM_ARG_PAIR_RE.exec(cleaned)) !== null) {
    const key = gm[1].trim();
    if (!key) continue;
    args[key] = coerceParamValue(gm[2]);
    count += 1;
  }
  if (count === 0) return [];
  return [{ id: helpers.nextCallId(name), name, arguments: JSON.stringify(args) }];
}

function parseInvokeParams(rawBody: string): {
  args: Record<string, unknown>;
  repaired: boolean;
} {
  const args: Record<string, unknown> = {};
  let repaired = false;
  let openParam: { name: string; isExplicitString: boolean; valueStart: number } | null = null;

  const commitOpen = (valueEnd: number, closedCleanly: boolean): void => {
    if (!openParam) return;
    const slice = rawBody.slice(openParam.valueStart, valueEnd);
    const rawVal = closedCleanly ? slice : slice.replace(/\r?\n$/, "");
    args[openParam.name] = openParam.isExplicitString ? rawVal : coerceParamValue(rawVal);
    openParam = null;
  };

  INVOKE_PARAM_TOKEN_RE.lastIndex = 0;
  let tm: RegExpExecArray | null;
  while ((tm = INVOKE_PARAM_TOKEN_RE.exec(rawBody)) !== null) {
    const isCleanOpen = Boolean(tm[1]);
    const isMalformedOpen = Boolean(tm[3]);
    const isCleanClose = Boolean(tm[5]);
    const isMalformedClose = Boolean(tm[6]);

    if (isCleanOpen || isMalformedOpen) {
      if (openParam) {
        repaired = true;
        commitOpen(tm.index, false);
      }
      if (isMalformedOpen) repaired = true;
      const paramAttrs = isCleanOpen ? tm[2] : tm[4];
      const paramName = /\bname\s*=\s*["']([^"']+)["']/i.exec(paramAttrs)?.[1]?.trim() ?? "";
      if (!paramName) continue;
      openParam = {
        name: paramName,
        isExplicitString: /\bstring\s*=\s*["']?true["']?/i.test(paramAttrs),
        valueStart: tm.index + tm[0].length,
      };
    } else if (isCleanClose || isMalformedClose) {
      if (isMalformedClose) repaired = true;
      if (openParam) {
        commitOpen(tm.index, true);
      }
    }
  }
  if (openParam) {
    repaired = true;
    commitOpen(rawBody.length, false);
  }
  return { args, repaired };
}

/**
 * Parses inner content of a `<tool_call>` / `<minimax:tool_call>` fallback block
 * (or JSON payload inside `<cortex_tool>`).
 */
export function parseFallbackBlockInner(
  inner: string,
  helpers: FallbackPayloadHelpers,
  declaredSet: ReadonlySet<string>,
): NormalizedCallsResult & { degraded: boolean } {
  const cleaned = helpers.stripOuterFence(inner);
  if (!cleaned) return { extraText: "", calls: [], degraded: false };

  // 1. JSON object or array
  if (cleaned.startsWith("{") || cleaned.startsWith("[")) {
    try {
      const parsed = helpers.tryParseToolJson(cleaned);
      const res = helpers.normalizeParsedCalls(parsed);
      if (res.calls.length > 0) return { ...res, degraded: false };
    } catch {
      // fall through to structured markup parsers
    }
  }

  // 2. XML <function=...><parameter=...>
  const xmlCalls = parseXmlFunctionPayload(cleaned, helpers);
  if (xmlCalls.length > 0) {
    return { extraText: "", calls: xmlCalls, degraded: false };
  }

  // 3. GLM fn_name<arg_key>k</arg_key><arg_value>v</arg_value>
  const glmCalls = parseGlmArgPayload(cleaned, helpers);
  if (glmCalls.length > 0) {
    return { extraText: "", calls: glmCalls, degraded: false };
  }

  // 4. Nested <invoke> / DSML invoke inside wrapper block
  const nested = extractInvokeDialect(cleaned, helpers, declaredSet);
  if (nested.calls.length > 0) {
    return { extraText: "", calls: nested.calls, degraded: nested.degraded };
  }

  return { extraText: "", calls: [], degraded: false };
}

/**
 * Extracts standalone `<invoke>` and DeepSeek DSML `<｜DSML｜invoke>` calls,
 * distinguishing clean balanced wrappers from degraded/unbalanced/repaired markup.
 */
export function extractInvokeDialect(
  input: string,
  helpers: FallbackPayloadHelpers,
  declaredSet: ReadonlySet<string>,
): DialectExtractResult {
  const calls: ToolCall[] = [];
  let degraded = false;

  INVOKE_BLOCK_RE.lastIndex = 0;
  let remaining = input.replace(
    INVOKE_BLOCK_RE,
    (fullMatch, _tagName: string, rawAttrs: string, rawBody: string) => {
      const rawName = /\bname\s*=\s*["']([^"']+)["']/i.exec(rawAttrs)?.[1]?.trim() ?? "";
      if (!rawName) return fullMatch;

      // Models occasionally wrap `<cortex_tool>` payloads inside `<｜DSML｜invoke name="cortex_tool">`
      const isWrapperName =
        WRAPPER_INVOCATION_NAMES.has(rawName.toLowerCase()) && !declaredSet.has(rawName);
      if (isWrapperName) {
        if (INVOKE_PARAM_OPEN_CHECK_RE.test(rawBody)) {
          const parsedParams = parseInvokeParams(rawBody);
          const unwrapped = helpers.normalizeParsedCalls(parsedParams.args);
          if (unwrapped.calls.length === 0) return fullMatch;
          if (parsedParams.repaired) degraded = true;
          calls.push(...unwrapped.calls);
          return unwrapped.extraText ? `${unwrapped.extraText}\n` : "";
        }
        const strippedBody = rawBody.replace(TRAILING_ORPHAN_PARAM_CLOSE_RE, "");
        if (strippedBody !== rawBody) degraded = true;
        const unwrapped = parseFallbackBlockInner(strippedBody, helpers, declaredSet);
        if (unwrapped.calls.length === 0) return fullMatch;
        if (unwrapped.degraded) degraded = true;
        calls.push(...unwrapped.calls);
        return unwrapped.extraText ? `${unwrapped.extraText}\n` : "";
      }

      if (!helpers.isAllowedTool(rawName)) return fullMatch;

      if (INVOKE_PARAM_OPEN_CHECK_RE.test(rawBody)) {
        const { args, repaired } = parseInvokeParams(rawBody);
        if (repaired) degraded = true;
        calls.push({
          id: helpers.nextCallId(rawName),
          name: rawName,
          arguments: JSON.stringify(args),
        });
        return "";
      }

      const strippedBody = rawBody.replace(TRAILING_ORPHAN_PARAM_CLOSE_RE, "");
      if (strippedBody !== rawBody) degraded = true;
      const cleanedJsonBody = helpers.stripOuterFence(strippedBody);
      if (!cleanedJsonBody) {
        calls.push({ id: helpers.nextCallId(rawName), name: rawName, arguments: "{}" });
        return "";
      }
      if (cleanedJsonBody.startsWith("{")) {
        try {
          const parsed = helpers.tryParseToolJson(cleanedJsonBody) as Record<string, unknown> | null;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            const argsStr =
              typeof parsed.name === "string" &&
              parsed.name.trim() === rawName &&
              (parsed.arguments !== undefined || parsed.input !== undefined)
                ? helpers.serializeToolArgs(parsed.arguments ?? parsed.input)
                : JSON.stringify(parsed);
            calls.push({ id: helpers.nextCallId(rawName), name: rawName, arguments: argsStr });
            return "";
          }
        } catch {
          // Invalid JSON inside invoke falls through untouched
        }
      }

      return fullMatch;
    },
  );

  if (calls.length > 0) {
    // Pass 1: strip balanced empty wrapper pairs (`<function_calls></function_calls>` / `<｜DSML｜calls></｜DSML｜calls>`)
    let prev = "";
    while (prev !== remaining) {
      prev = remaining;
      remaining = remaining.replace(BALANCED_WRAPPER_PAIR_RE, "");
    }
    // Pass 2: if no unextracted invoke remains, any leftover DSML wrapper tags prove unbalanced/repeated drift
    if (!hasDsmlInvokeTag(remaining)) {
      const cleanedOrphans = remaining.replace(ORPHAN_DSML_WRAPPER_RE, "");
      if (cleanedOrphans !== remaining) {
        degraded = true;
        remaining = cleanedOrphans;
      }
    }
  } else {
    const cleanedStray = stripStrayDsmlWrappers(remaining);
    if (cleanedStray !== remaining) {
      degraded = true;
      remaining = cleanedStray;
    }
  }

  return { text: remaining, calls, degraded };
}
