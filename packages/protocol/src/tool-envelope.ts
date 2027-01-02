import type { ToolCall, ToolSpec } from "@cortex/contracts";

const TOOL_CALL_BLOCK_RE =
  /<(cortex_tool|tool_call|minimax:tool_call)\b[^>]*>([\s\S]*?)<\/\1>/gi;
const CORTEX_TOOL_OPEN_NAME = "<cortex_tool";
const CORTEX_TOOL_OPEN_TAG_RE = /^<cortex_tool(?:\s[^>\n]{0,256})?>/i;
const MAX_STREAM_TAG_CHARS = 512_000;
const EXPLICIT_TOOL_CALL_OPEN_RE =
  /<(?:cortex_tool|tool_call|minimax:tool_call)\b[^>]*>/gi;
const EXPLICIT_TOOL_CALL_CLOSE_RE =
  /<\/(?:cortex_tool|tool_call|minimax:tool_call)>/gi;
const DSML_INVOKE_OPEN_RE = /<[|｜]+\s*DSML\s*[|｜]+\s*invoke\b[^>]*>/gi;
const DSML_CALLS_TAG_RE =
  /(?:<\/?|\/)?[|｜]+\s*DSML\s*[|｜]+\s*(?:function_)?calls\s*>/gi;
const DSML_ORPHAN_INVOKE_CLOSE_RE =
  /(?:<\/|\/)?[|｜]+\s*DSML\s*[|｜]+\s*invoke\s*>/gi;
const DSML_CALLS_ONLY_LINE_RE =
  /^[ \t]*(?:(?:<\/?|\/)?[|｜]+\s*DSML\s*[|｜]+\s*(?:function_)?calls\s*>[ \t]*)+$/i;
const WRAPPER_INVOCATION_NAMES = new Set(["cortex_tool", "tool_call", "minimax:tool_call"]);
const XML_FUNCTION_RE =
  /<function(?:=|\s+name=["']?)([^"'>\s]+)["']?\s*>([\s\S]*?)(?=<function(?:=|\s+name=)|<\/function>|$)/gi;
const XML_PARAMETER_RE =
  /<parameter(?:=|\s+name=["']?)([^"'>\s]+)["']?\s*>([\s\S]*?)(?=<parameter(?:=|\s+name=)|<\/parameter>|<\/function>|$)/gi;
const INVOKE_BLOCK_RE =
  /<(invoke|[|｜]+\s*DSML\s*[|｜]+\s*invoke)\b([^>\n]{0,512})>([\s\S]*?)(?:<\/\1\s*>|<\/[|｜]+\s*DSML\s*[|｜]+\s*invoke\s*>|(?=<\/?[|｜]+\s*DSML\s*[|｜]+\s*(?:invoke|(?:function_)?calls)\b))/gi;
const INVOKE_PARAM_RE =
  /<(?:[|｜]+\s*DSML\s*[|｜]+\s*)?parameter\b([^>\n]{0,512})>([\s\S]*?)(<\/(?:[|｜]+\s*DSML\s*[|｜]+\s*)?parameter\s*>|(?:<\/?|\/)?[|｜]+\s*DSML\s*[|｜]+\s*parameter\s*>|(?=<(?:[|｜]+\s*DSML\s*[|｜]+\s*)?parameter\b)|$)/gi;
const INVOKE_PARAM_OPEN_CHECK_RE = /<(?:[|｜]+\s*DSML\s*[|｜]+\s*)?parameter\b/i;
const TRAILING_ORPHAN_PARAM_CLOSE_RE =
  /(?:\s*(?:<\/(?:[|｜]+\s*DSML\s*[|｜]+\s*)?parameter\s*>|(?:<\/?|\/)?[|｜]+\s*DSML\s*[|｜]+\s*parameter\s*>))+\s*$/i;
const EMPTY_CODE_FENCE_RE = /```(?:xml|json|text)?(?:[ \t]*\r?\n)+[ \t]*```/gi;
const EMPTY_FUNCTION_CALLS_RE = /<function_calls>[ \t\r\n]*<\/function_calls>/gi;
const JSON_NUMBER_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

export function formatToolCallsAsEnvelope(calls: ToolCall[]): string {
  return calls
    .map((tc) => {
      let argsObj: unknown = tc.arguments;
      if (typeof tc.arguments === "string") {
        try {
          argsObj = JSON.parse(tc.arguments);
        } catch {
          argsObj = tc.arguments;
        }
      }
      return `<cortex_tool>${JSON.stringify({ name: tc.name, arguments: argsObj })}</cortex_tool>`;
    })
    .join("\n");
}

export function buildToolEnvelopeSystemPrompt(
  tools: ToolSpec[],
  toolChoice?: unknown,
): string {
  const defs = tools.map((t) => ({
    name: t.name,
    description: t.description ?? "",
    parameters: t.parameters ?? { type: "object", properties: {} },
  }));
  const forcedFnName =
    typeof toolChoice === "object" &&
    toolChoice !== null &&
    "function" in toolChoice &&
    typeof (toolChoice as { function?: { name?: unknown } }).function?.name === "string"
      ? ((toolChoice as { function: { name: string } }).function.name).trim()
      : "";
  const forceTool =
    toolChoice === "required" ||
    (typeof toolChoice === "object" && toolChoice !== null && "function" in toolChoice);
  const exampleTool = forcedFnName || tools[0]?.name || "tool_name";

  const lines = [
    "CRITICAL TOOL PROTOCOL: The host runtime has ZERO native tools registered. Attempting any native function/tool call will immediately fail with 'not available in given tool list'.",
    "All tools below are executed by the external client ONLY when you print literal plain text in your normal assistant response wrapped in <cortex_tool>...</cortex_tool> tags.",
    `Client tools: ${JSON.stringify(defs)}`,
    `When you need a tool, DO NOT invoke any native function call, <tool_call>, or XML/DSML invoke tags. Notice \`cortex_tool\` is ONLY a wrapper tag, NEVER a function name inside an invoke tag. Instead, end your turn with a plain-text reply containing: <cortex_tool>{"name":"${exampleTool}","arguments":{...}}</cortex_tool> (you may print multiple <cortex_tool> blocks in one reply).`,
  ];
  if (forcedFnName) {
    lines.push(
      `You MUST request "${forcedFnName}" in this turn by printing a <cortex_tool> block in your final plain-text response.`,
    );
  } else if (forceTool) {
    lines.push(
      "You MUST request at least one client tool in this turn by printing a <cortex_tool> block in your final plain-text response.",
    );
  } else {
    lines.push(
      "If no tool is needed, reply normally in plain text without <cortex_tool> tags.",
    );
  }
  return lines.join("\n");
}

export function buildToolEnvelopeReminder(): string {
  return '[Client tool protocol] Native function calling has 0 tools registered and will fail. Never emit native tool calls or XML/DSML invoke tags — finish your response by printing literal plain text: <cortex_tool>{"name":"tool_name","arguments":{...}}</cortex_tool>. If no tool is needed, reply in plain text.';
}

function hasDsmlInvokeTag(text: string): boolean {
  DSML_INVOKE_OPEN_RE.lastIndex = 0;
  return DSML_INVOKE_OPEN_RE.test(text);
}

/**
 * Removes standalone stray DeepSeek DSML wrapper lines (e.g. repeated `<｜｜DSML｜｜ calls>` /
 * `</｜｜DSML｜｜ calls>` leaked into assistant text) outside fenced code blocks, without
 * touching inline prose mentions or blocks that still contain an unextracted `<｜DSML｜invoke>`.
 */
export function stripStrayDsmlWrappers(text: string): string {
  if (!text || !/DSML/i.test(text)) return text;
  if (hasDsmlInvokeTag(text)) return text;
  const lines = text.split("\n");
  const kept: string[] = [];
  let inFence = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^```/.test(trimmed)) {
      inFence = !inFence;
      kept.push(line);
      continue;
    }
    if (!inFence && trimmed && DSML_CALLS_ONLY_LINE_RE.test(trimmed)) {
      continue;
    }
    kept.push(line);
  }
  return kept.join("\n").trim();
}

function isAllowedTool(name: string, declaredSet: Set<string>): boolean {
  return Boolean(name) && (declaredSet.size === 0 || declaredSet.has(name));
}

let callIdSeq = 0;

function nextCallId(name: string): string {
  callIdSeq = (callIdSeq + 1) >>> 0;
  let h = 2166136261 ^ callIdSeq ^ (Date.now() & 0xffffffff);
  for (let i = 0; i < name.length; i += 1) {
    h ^= name.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `call_${(h >>> 0).toString(16).padStart(8, "0")}_${callIdSeq.toString(36)}`;
}

/** Case-insensitive indexOf without lowercasing the entire buffer. */
function indexOfAsciiIgnoreCase(haystack: string, needleLower: string, fromIndex: number = 0): number {
  const limit = haystack.length - needleLower.length;
  const firstCode = needleLower.charCodeAt(0);
  for (let i = Math.max(0, fromIndex); i <= limit; i += 1) {
    const ch = haystack.charCodeAt(i);
    const lc = ch >= 65 && ch <= 90 ? ch + 32 : ch;
    if (lc !== firstCode) continue;
    let ok = true;
    for (let j = 1; j < needleLower.length; j += 1) {
      const c2 = haystack.charCodeAt(i + j);
      const lc2 = c2 >= 65 && c2 <= 90 ? c2 + 32 : c2;
      if (lc2 !== needleLower.charCodeAt(j)) {
        ok = false;
        break;
      }
    }
    if (ok) return i;
  }
  return -1;
}

/**
 * Finds the end of a `<tagName>...</tagName>` block starting after the opening `>`,
 * respecting JSON string literals so closing tags embedded inside tool arguments never truncate.
 */
function findClosingToolTag(
  src: string,
  contentStart: number,
  tagNameLower: string,
): { innerEnd: number; blockEnd: number } | null {
  const closeTag = `</${tagNameLower}>`;
  let scanFrom = contentStart;

  // Skip leading whitespace (and optional outer markdown fence header) to detect JSON payload
  let p = contentStart;
  while (p < src.length && /\s/.test(src[p])) p += 1;
  if (src.startsWith("```", p)) {
    const nl = src.indexOf("\n", p);
    if (nl !== -1) {
      p = nl + 1;
      while (p < src.length && /\s/.test(src[p])) p += 1;
    }
  }

  if (p < src.length && (src[p] === "{" || src[p] === "[")) {
    const openCh = src[p];
    const closeCh = openCh === "{" ? "}" : "]";
    let depth = 0;
    let inStr = false;
    let escaped = false;
    for (let i = p; i < src.length; i += 1) {
      const ch = src[i];
      if (inStr) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === '"') {
          inStr = false;
        }
        continue;
      }
      if (ch === '"') {
        inStr = true;
      } else if (ch === openCh) {
        depth += 1;
      } else if (ch === closeCh) {
        depth -= 1;
        if (depth === 0) {
          scanFrom = i + 1;
          break;
        }
      }
    }
    // If JSON structure is still open in a stream, closing tag cannot validly occur inside yet
    if (depth > 0) return null;
  }

  const closeIdx = indexOfAsciiIgnoreCase(src, closeTag, scanFrom);
  if (closeIdx === -1) return null;
  return { innerEnd: closeIdx, blockEnd: closeIdx + closeTag.length };
}

function scanNextToolTagBlock(
  src: string,
  fromIndex: number,
): { start: number; openEnd: number; inner: string; end: number } | null {
  const OPEN_RE = /<(cortex_tool|tool_call|minimax:tool_call)(?:\s[^>\n]{0,256})?>/gi;
  OPEN_RE.lastIndex = fromIndex;
  let om: RegExpExecArray | null;
  while ((om = OPEN_RE.exec(src)) !== null) {
    const tagLower = om[1].toLowerCase();
    const contentStart = om.index + om[0].length;
    const closed = findClosingToolTag(src, contentStart, tagLower);
    if (closed) {
      return {
        start: om.index,
        openEnd: contentStart,
        inner: src.slice(contentStart, closed.innerEnd),
        end: closed.blockEnd,
      };
    }
  }
  return null;
}

function stripOuterFence(s: string): string {
  const trimmed = s.trim();
  const m = /^```(?:json|xml|text)?\s*\n([\s\S]*?)\n```$/i.exec(trimmed);
  return m ? m[1].trim() : trimmed;
}

function coerceParamValue(raw: string): unknown {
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

function serializeToolArgs(rawArgs: unknown): string {
  if (typeof rawArgs === "string") {
    return rawArgs.trim() ? rawArgs : "{}";
  }
  if (rawArgs && typeof rawArgs === "object") {
    return JSON.stringify(rawArgs);
  }
  return "{}";
}

function normalizeParsedCalls(
  obj: unknown,
  declaredSet: Set<string>,
  _startIndex: number,
): { extraText: string; calls: ToolCall[] } {
  if (!obj || typeof obj !== "object") {
    return { extraText: "", calls: [] };
  }
  const rec = obj as Record<string, unknown>;
  const extraText = !Array.isArray(obj) && typeof rec.text === "string" ? rec.text : "";
  let rawCalls: unknown[] = [];
  if (Array.isArray(obj)) {
    rawCalls = obj;
  } else if (Array.isArray(rec.calls)) {
    rawCalls = rec.calls;
  } else if (Array.isArray(rec.tool_calls)) {
    rawCalls = rec.tool_calls;
  } else if (
    typeof rec.name === "string" ||
    (rec.function && typeof rec.function === "object")
  ) {
    rawCalls = [rec];
  }

  const calls: ToolCall[] = [];
  for (let i = 0; i < rawCalls.length; i += 1) {
    const item = rawCalls[i];
    if (!item || typeof item !== "object") continue;
    const c = item as Record<string, unknown>;
    const fn =
      c.function && typeof c.function === "object"
        ? (c.function as Record<string, unknown>)
        : c;
    const name = typeof fn.name === "string" ? fn.name.trim() : "";
    if (!isAllowedTool(name, declaredSet)) continue;
    const argsStr =
      fn.arguments !== undefined
        ? serializeToolArgs(fn.arguments)
        : fn.input !== undefined
          ? serializeToolArgs(fn.input)
          : "{}";
    const id =
      typeof c.id === "string" && c.id.trim()
        ? c.id.trim()
        : nextCallId(name);
    calls.push({ id, name, arguments: argsStr });
  }
  return { extraText, calls };
}

function parseInvokeParams(rawBody: string): Record<string, unknown> {
  const args: Record<string, unknown> = {};
  INVOKE_PARAM_RE.lastIndex = 0;
  let pm: RegExpExecArray | null;
  while ((pm = INVOKE_PARAM_RE.exec(rawBody)) !== null) {
    const paramAttrs = pm[1];
    const paramName = /\bname\s*=\s*["']([^"']+)["']/i.exec(paramAttrs)?.[1]?.trim() ?? "";
    if (!paramName) continue;
    const isExplicitString = /\bstring\s*=\s*["']?true["']?/i.test(paramAttrs);
    const hasCloseTag = Boolean(pm[3]);
    const rawVal = hasCloseTag ? pm[2] : pm[2].replace(/\r?\n$/, "");
    args[paramName] = isExplicitString ? rawVal : coerceParamValue(rawVal);
  }
  return args;
}

function parseInvokeTags(
  input: string,
  declaredSet: Set<string>,
  startIndex: number,
): { calls: ToolCall[]; text: string; extractedCount: number } {
  const calls: ToolCall[] = [];
  let extractedCount = 0;
  INVOKE_BLOCK_RE.lastIndex = 0;
  const text = input.replace(
    INVOKE_BLOCK_RE,
    (fullMatch, _tagName: string, rawAttrs: string, rawBody: string) => {
      const nameMatch = /\bname\s*=\s*["']([^"']+)["']/i.exec(rawAttrs);
      const rawName = nameMatch?.[1]?.trim() ?? "";
      if (!rawName) return fullMatch;

      // Models like DeepSeek DSML sometimes wrap `<cortex_tool>` JSON payloads inside `<｜DSML｜invoke name="cortex_tool">...</｜DSML｜parameter></｜DSML｜invoke>`.
      const isWrapperName =
        WRAPPER_INVOCATION_NAMES.has(rawName.toLowerCase()) && !declaredSet.has(rawName);
      if (isWrapperName) {
        const unwrapped = INVOKE_PARAM_OPEN_CHECK_RE.test(rawBody)
          ? normalizeParsedCalls(
              parseInvokeParams(rawBody),
              declaredSet,
              startIndex + calls.length,
            )
          : parseToolCallInner(
              rawBody.replace(TRAILING_ORPHAN_PARAM_CLOSE_RE, ""),
              declaredSet,
              startIndex + calls.length,
            );
        if (unwrapped.calls.length === 0) return fullMatch;
        calls.push(...unwrapped.calls);
        extractedCount += unwrapped.calls.length;
        return unwrapped.extraText ? `${unwrapped.extraText}\n` : "";
      }

      if (!isAllowedTool(rawName, declaredSet)) return fullMatch;

      if (INVOKE_PARAM_OPEN_CHECK_RE.test(rawBody)) {
        const args = parseInvokeParams(rawBody);
        calls.push({
          id: nextCallId(rawName),
          name: rawName,
          arguments: JSON.stringify(args),
        });
        extractedCount += 1;
        return "";
      }

      const cleanedJsonBody = stripOuterFence(rawBody.replace(TRAILING_ORPHAN_PARAM_CLOSE_RE, ""));
      if (!cleanedJsonBody) {
        calls.push({ id: nextCallId(rawName), name: rawName, arguments: "{}" });
        extractedCount += 1;
        return "";
      }
      if (cleanedJsonBody.startsWith("{")) {
        try {
          const parsed = tryParseToolJson(cleanedJsonBody) as Record<string, unknown> | null;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            const argsStr =
              typeof parsed.name === "string" &&
              parsed.name.trim() === rawName &&
              (parsed.arguments !== undefined || parsed.input !== undefined)
                ? serializeToolArgs(parsed.arguments ?? parsed.input)
                : JSON.stringify(parsed);
            calls.push({
              id: nextCallId(rawName),
              name: rawName,
              arguments: argsStr,
            });
            extractedCount += 1;
            return "";
          }
        } catch {
          // Invalid JSON inside invoke falls through as untouched text
        }
      }

      return fullMatch;
    },
  );
  return { calls, text, extractedCount };
}

/**
 * Escape raw unescaped control chars (newline/CR/tab) inside JSON string literals
 * so multi-line arguments emitted verbatim by models can still be parsed safely.
 */
function escapeControlCharsInJsonStrings(raw: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (!inString) {
      if (ch === '"') inString = true;
      out += ch;
      continue;
    }
    if (escaped) {
      escaped = false;
      out += ch;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      out += ch;
      continue;
    }
    if (ch === '"') {
      inString = false;
      out += ch;
      continue;
    }
    const code = raw.charCodeAt(i);
    if (code < 0x20) {
      if (ch === "\n") out += "\\n";
      else if (ch === "\r") out += "\\r";
      else if (ch === "\t") out += "\\t";
      else out += `\\u${code.toString(16).padStart(4, "0")}`;
    } else {
      out += ch;
    }
  }
  return out;
}

function tryParseToolJson(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    const repaired = escapeControlCharsInJsonStrings(raw);
    if (repaired === raw) throw new SyntaxError("Invalid tool JSON");
    return JSON.parse(repaired) as unknown;
  }
}

function parseToolCallInner(
  inner: string,
  declaredSet: Set<string>,
  startIndex: number,
): { extraText: string; calls: ToolCall[] } {
  const cleaned = stripOuterFence(inner);
  if (!cleaned) return { extraText: "", calls: [] };

  // Path A: JSON object or array (tolerates unescaped control chars in string values)
  if (cleaned.startsWith("{") || cleaned.startsWith("[")) {
    try {
      const parsed = tryParseToolJson(cleaned);
      const res = normalizeParsedCalls(parsed, declaredSet, startIndex);
      if (res.calls.length > 0) return res;
    } catch {
      // fall through to XML parsing
    }
  }

  // Path B: XML <function=...> / <function name="..."> with closed or unclosed <parameter=...>
  const xmlCalls: ToolCall[] = [];
  XML_FUNCTION_RE.lastIndex = 0;
  let fm: RegExpExecArray | null;
  while ((fm = XML_FUNCTION_RE.exec(cleaned)) !== null) {
    const name = fm[1].trim();
    if (!isAllowedTool(name, declaredSet)) continue;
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
    xmlCalls.push({
      id: nextCallId(name),
      name,
      arguments: JSON.stringify(args),
    });
  }
  if (xmlCalls.length > 0) {
    return { extraText: "", calls: xmlCalls };
  }

  // Path C: nested <invoke name="..."> inside <tool_call>
  const nested = parseInvokeTags(cleaned, declaredSet, startIndex);
  if (nested.calls.length > 0) {
    return { extraText: "", calls: nested.calls };
  }

  return { extraText: "", calls: [] };
}

export function parseToolEnvelopeResponse(
  rawText: string,
  declaredToolNames: string[],
): { text: string; calls: ToolCall[] } {
  const declaredSet = new Set(declaredToolNames);
  const calls: ToolCall[] = [];
  const extraTexts: string[] = [];

  let remaining = "";
  let cursor = 0;
  while (cursor < rawText.length) {
    const blk = scanNextToolTagBlock(rawText, cursor);
    if (!blk) {
      remaining += rawText.slice(cursor);
      break;
    }
    remaining += rawText.slice(cursor, blk.start);
    const res = parseToolCallInner(blk.inner, declaredSet, calls.length);
    if (res.calls.length === 0) {
      // Advance only past the failed opening tag so an unclosed `<cortex_tool>`
      // mentioned in prose cannot swallow a valid `<cortex_tool>...</cortex_tool>` later.
      remaining += rawText.slice(blk.start, blk.openEnd);
      cursor = blk.openEnd;
    } else {
      calls.push(...res.calls);
      const trimmedExtra = res.extraText.trim();
      if (trimmedExtra) extraTexts.push(trimmedExtra);
      cursor = blk.end;
    }
  }

  const standalone = parseInvokeTags(remaining, declaredSet, calls.length);
  if (standalone.extractedCount > 0) {
    calls.push(...standalone.calls);
    remaining = standalone.text;
    let prev = "";
    while (prev !== remaining) {
      prev = remaining;
      remaining = remaining.replace(EMPTY_FUNCTION_CALLS_RE, "");
    }
    if (!hasDsmlInvokeTag(remaining)) {
      remaining = remaining
        .replace(DSML_CALLS_TAG_RE, "")
        .replace(DSML_ORPHAN_INVOKE_CLOSE_RE, "");
    }
  } else {
    remaining = stripStrayDsmlWrappers(remaining);
  }

  if (calls.length > 0) {
    remaining = remaining.replace(EMPTY_CODE_FENCE_RE, "");
  }

  let text = remaining.trim();
  for (const extra of extraTexts) {
    if (!text) {
      text = extra;
    } else if (!text.includes(extra)) {
      text = `${text}\n\n${extra}`;
    }
  }

  return { text, calls };
}

export function detectDegenerateLoop(text: string): string | null {
  if (!text) return null;

  // Only count unclosed tags for wrappers that require an explicit matching close tag;
  // DeepSeek DSML `<｜DSML｜invoke>` legitimately terminates at the next invoke or `</｜DSML｜calls>`.
  const explicitOpens = text.match(EXPLICIT_TOOL_CALL_OPEN_RE) ?? [];
  const explicitCloses = text.match(EXPLICIT_TOOL_CALL_CLOSE_RE) ?? [];
  const unclosedCount = Math.max(0, explicitOpens.length - explicitCloses.length);
  if (unclosedCount >= 5) {
    return `repeated_unclosed_tool_call (${unclosedCount})`;
  }
  const dsmlOpens = text.match(DSML_INVOKE_OPEN_RE) ?? [];
  const totalOpens = explicitOpens.length + dsmlOpens.length;
  if (totalOpens >= 20) {
    return `excessive_tool_calls (${totalOpens})`;
  }

  TOOL_CALL_BLOCK_RE.lastIndex = 0;
  const blocks: string[] = [];
  let bm: RegExpExecArray | null;
  while ((bm = TOOL_CALL_BLOCK_RE.exec(text)) !== null) {
    blocks.push(bm[0].trim());
  }
  let blockRun = 1;
  for (let i = 1; i < blocks.length; i += 1) {
    if (blocks[i] && blocks[i] === blocks[i - 1]) {
      blockRun += 1;
      if (blockRun >= 5) {
        return `repeated_identical_tool_call (${blockRun})`;
      }
    } else {
      blockRun = 1;
    }
  }

  const hasDsmlInvoke = dsmlOpens.length > 0;
  const lines = text.split("\n");
  let run = 1;
  for (let i = 1; i < lines.length; i += 1) {
    const cur = lines[i].trim();
    const prev = lines[i - 1].trim();
    if (cur.length >= 4 && cur === prev) {
      run += 1;
      const threshold = hasDsmlInvoke && DSML_CALLS_ONLY_LINE_RE.test(cur) ? 40 : 14;
      if (run >= threshold) {
        return `repeated_identical_lines (${run})`;
      }
    } else {
      run = 1;
    }
  }
  return null;
}

export type CortexToolStreamChunk =
  | { type: "text_delta"; text: string }
  | { type: "tool_call"; call: ToolCall };

/**
 * Streaming detector for native HTTP channels: intercepts only Cortex's private
 * `<cortex_tool>...</cortex_tool>` envelope when the tool name matches this turn's
 * declared whitelist, with zero buffering delay on normal text.
 */
export function createCortexToolStreamParser(declaredToolNames: string[]): {
  push(chunk: string): CortexToolStreamChunk[];
  flush(): CortexToolStreamChunk[];
} {
  const declaredSet = new Set(declaredToolNames.filter(Boolean));
  if (declaredSet.size === 0) {
    return {
      push: (chunk: string) => (chunk ? [{ type: "text_delta", text: chunk }] : []),
      flush: () => [],
    };
  }

  let buf = "";
  let totalCalls = 0;

  const pushText = (out: CortexToolStreamChunk[], text: string): void => {
    if (!text) return;
    const prev = out[out.length - 1];
    if (prev && prev.type === "text_delta") {
      prev.text += text;
    } else {
      out.push({ type: "text_delta", text });
    }
  };

  const drain = (out: CortexToolStreamChunk[]): void => {
    while (buf.length > 0) {
      const openIdx = indexOfAsciiIgnoreCase(buf, CORTEX_TOOL_OPEN_NAME);

      if (openIdx === -1) {
        // Hold back trailing partial `<cortex_tool` prefix split across chunks.
        const lastLt = buf.lastIndexOf("<");
        if (
          lastLt !== -1 &&
          buf.length - lastLt < CORTEX_TOOL_OPEN_NAME.length &&
          CORTEX_TOOL_OPEN_NAME.startsWith(buf.slice(lastLt).toLowerCase())
        ) {
          if (lastLt > 0) {
            pushText(out, buf.slice(0, lastLt));
            buf = buf.slice(lastLt);
          }
          break;
        }
        pushText(out, buf);
        buf = "";
        break;
      }

      if (openIdx > 0) {
        pushText(out, buf.slice(0, openIdx));
        buf = buf.slice(openIdx);
      }

      // Now `buf` starts with `<cortex_tool`. Ensure we wait if more open-tag chars are needed.
      if (buf.length === CORTEX_TOOL_OPEN_NAME.length) {
        break;
      }
      const nextCh = buf[CORTEX_TOOL_OPEN_NAME.length];
      if (nextCh !== ">" && !/\s/.test(nextCh)) {
        // Not actually `<cortex_tool>` (e.g. `<cortex_tool_foo>`), release prefix as plain text.
        pushText(out, buf.slice(0, CORTEX_TOOL_OPEN_NAME.length));
        buf = buf.slice(CORTEX_TOOL_OPEN_NAME.length);
        continue;
      }

      const openMatch = CORTEX_TOOL_OPEN_TAG_RE.exec(buf);
      if (!openMatch) {
        // Release if unclosed attributes stretch past limit or hit newline before `>`.
        const nlIdx = buf.indexOf("\n");
        if ((nlIdx !== -1 && nlIdx < 280) || buf.length > 280) {
          pushText(out, buf.slice(0, CORTEX_TOOL_OPEN_NAME.length));
          buf = buf.slice(CORTEX_TOOL_OPEN_NAME.length);
          continue;
        }
        break;
      }

      const contentStart = openMatch[0].length;
      const closed = findClosingToolTag(buf, contentStart, "cortex_tool");
      if (!closed) {
        if (buf.length > MAX_STREAM_TAG_CHARS) {
          pushText(out, buf.slice(0, contentStart));
          buf = buf.slice(contentStart);
          continue;
        }
        break;
      }

      const inner = buf.slice(contentStart, closed.innerEnd);
      const res = parseToolCallInner(inner, declaredSet, totalCalls);
      if (res.calls.length === 0) {
        // Release only the failed opening tag so a subsequent real `<cortex_tool>` is still parsed.
        pushText(out, buf.slice(0, contentStart));
        buf = buf.slice(contentStart);
      } else {
        totalCalls += res.calls.length;
        const extra = res.extraText.trim();
        if (extra) pushText(out, extra);
        for (const call of res.calls) {
          out.push({ type: "tool_call", call });
        }
        buf = buf.slice(closed.blockEnd);
      }
    }
  };

  return {
    push(chunk: string): CortexToolStreamChunk[] {
      if (!chunk) return [];
      buf += chunk;
      const out: CortexToolStreamChunk[] = [];
      drain(out);
      return out;
    },
    flush(): CortexToolStreamChunk[] {
      if (!buf) return [];
      const out: CortexToolStreamChunk[] = [];
      while (buf.length > 0) {
        drain(out);
        if (!buf) break;
        const openMatch = CORTEX_TOOL_OPEN_TAG_RE.exec(buf);
        const step = openMatch
          ? openMatch[0].length
          : Math.min(buf.length, CORTEX_TOOL_OPEN_NAME.length);
        pushText(out, buf.slice(0, step));
        buf = buf.slice(step);
      }
      return out;
    },
  };
}
