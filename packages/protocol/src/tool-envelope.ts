import type { ToolCall, ToolSpec } from "@cortex/contracts";
import {
  extractInvokeDialect,
  parseFallbackBlockInner,
  stripStrayDsmlWrappers,
  type FallbackPayloadHelpers,
  type NormalizedCallsResult,
} from "./tool-envelope-dialects.ts";

export { stripStrayDsmlWrappers };

export type EnvelopeFormatHealth = "primary" | "fallback_clean" | "degraded";

export interface ToolEnvelopeParseResult {
  text: string;
  calls: ToolCall[];
  /**
   * Dialect-agnostic signal of how cleanly the model followed Cortex's tool envelope:
   * - `primary`: clean `<cortex_tool>` calls and/or clean plain text
   * - `fallback_clean`: well-formed fallback dialect (e.g. `<tool_call>`, balanced `<invoke>`/DSML)
   * - `degraded`: unbalanced/repeated wrappers, malformed tag repairs, or stray wrapper residue
   */
  health: EnvelopeFormatHealth;
}

const CORTEX_TOOL_OPEN_NAME = "<cortex_tool";
const CORTEX_TOOL_OPEN_TAG_RE = /^<cortex_tool(?:\s[^>\n]{0,256})?>/i;
const MAX_STREAM_TAG_CHARS = 512_000;
const EXPLICIT_TOOL_CALL_OPEN_RE =
  /<(?:cortex_tool|tool_call|minimax:tool_call)\b[^>]*>/gi;
const EXPLICIT_TOOL_CALL_CLOSE_RE =
  /<\/(?:cortex_tool|tool_call|minimax:tool_call)>/gi;
const EXPLICIT_TOOL_CALL_BLOCK_RE =
  /<(cortex_tool|tool_call|minimax:tool_call)\b[^>]*>([\s\S]*?)<\/\1>/gi;
const EMPTY_CODE_FENCE_RE = /```(?:xml|json|text)?(?:[ \t]*\r?\n)+[ \t]*```/gi;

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
      ? (toolChoice as { function: { name: string } }).function.name.trim()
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
function indexOfAsciiIgnoreCase(
  haystack: string,
  needleLower: string,
  fromIndex: number = 0,
): number {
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
    if (depth > 0) return null;
  }

  const closeIdx = indexOfAsciiIgnoreCase(src, closeTag, scanFrom);
  if (closeIdx === -1) return null;
  return { innerEnd: closeIdx, blockEnd: closeIdx + closeTag.length };
}

function scanNextTaggedBlock(
  src: string,
  fromIndex: number,
): { tagLower: string; start: number; openEnd: number; inner: string; end: number } | null {
  const OPEN_RE = /<(cortex_tool|tool_call|minimax:tool_call)(?:\s[^>\n]{0,256})?>/gi;
  OPEN_RE.lastIndex = fromIndex;
  let om: RegExpExecArray | null;
  while ((om = OPEN_RE.exec(src)) !== null) {
    const tagLower = om[1].toLowerCase();
    const contentStart = om.index + om[0].length;
    const closed = findClosingToolTag(src, contentStart, tagLower);
    if (closed) {
      return {
        tagLower,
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

function serializeToolArgs(rawArgs: unknown): string {
  if (typeof rawArgs === "string") {
    return rawArgs.trim() ? rawArgs : "{}";
  }
  if (rawArgs && typeof rawArgs === "object") {
    return JSON.stringify(rawArgs);
  }
  return "{}";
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

function createPayloadHelpers(declaredSet: ReadonlySet<string>): FallbackPayloadHelpers {
  const isAllowedTool = (name: string): boolean =>
    Boolean(name) && (declaredSet.size === 0 || declaredSet.has(name));

  const normalizeParsedCalls = (obj: unknown): NormalizedCallsResult => {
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
    for (const item of rawCalls) {
      if (!item || typeof item !== "object") continue;
      const c = item as Record<string, unknown>;
      const fn =
        c.function && typeof c.function === "object"
          ? (c.function as Record<string, unknown>)
          : c;
      const name = typeof fn.name === "string" ? fn.name.trim() : "";
      if (!isAllowedTool(name)) continue;
      const argsStr =
        fn.arguments !== undefined
          ? serializeToolArgs(fn.arguments)
          : fn.input !== undefined
            ? serializeToolArgs(fn.input)
            : "{}";
      const id = typeof c.id === "string" && c.id.trim() ? c.id.trim() : nextCallId(name);
      calls.push({ id, name, arguments: argsStr });
    }
    return { extraText, calls };
  };

  return {
    isAllowedTool,
    nextCallId,
    tryParseToolJson,
    normalizeParsedCalls,
    serializeToolArgs,
    stripOuterFence,
  };
}

export function parseToolEnvelopeResponse(
  rawText: string,
  declaredToolNames: string[],
): ToolEnvelopeParseResult {
  const declaredSet = new Set(declaredToolNames);
  const helpers = createPayloadHelpers(declaredSet);
  const calls: ToolCall[] = [];
  const extraTexts: string[] = [];
  let usedFallback = false;
  let degraded = false;

  // Stage 1: Balanced tagged blocks (`<cortex_tool>` primary + `<tool_call>` / `<minimax:tool_call>` fallback)
  let remaining = "";
  let cursor = 0;
  while (cursor < rawText.length) {
    const blk = scanNextTaggedBlock(rawText, cursor);
    if (!blk) {
      remaining += rawText.slice(cursor);
      break;
    }
    remaining += rawText.slice(cursor, blk.start);
    const res = parseFallbackBlockInner(blk.inner, helpers, declaredSet);
    if (res.calls.length === 0) {
      // Advance only past the failed opening tag so an unclosed mention in prose
      // cannot swallow a valid `<cortex_tool>...</cortex_tool>` later.
      remaining += rawText.slice(blk.start, blk.openEnd);
      cursor = blk.openEnd;
    } else {
      if (blk.tagLower !== "cortex_tool") usedFallback = true;
      if (res.degraded) degraded = true;
      calls.push(...res.calls);
      const trimmedExtra = res.extraText.trim();
      if (trimmedExtra) extraTexts.push(trimmedExtra);
      cursor = blk.end;
    }
  }

  // Stage 2: Standalone invoke dialects (`<invoke>` / DeepSeek DSML) & stray wrapper cleanup
  const dialectRes = extractInvokeDialect(remaining, helpers, declaredSet);
  if (dialectRes.calls.length > 0) {
    usedFallback = true;
    calls.push(...dialectRes.calls);
  }
  if (dialectRes.degraded) {
    degraded = true;
  }
  remaining = dialectRes.text;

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

  const health: EnvelopeFormatHealth = degraded
    ? "degraded"
    : usedFallback
      ? "fallback_clean"
      : "primary";

  return { text, calls, health };
}

function findRepeatedIdenticalRun(items: readonly string[], threshold: number): number {
  let run = 1;
  for (let i = 1; i < items.length; i += 1) {
    if (items[i] && items[i] === items[i - 1]) {
      run += 1;
      if (run >= threshold) return run;
    } else {
      run = 1;
    }
  }
  return 0;
}

/**
 * Dialect-agnostic degenerate loop detector.
 * Evaluates unclosed explicit wrappers, excessive or repeated tool calls across all
 * parsed dialects, and repeated prose lines on residual text (falling back to raw text
 * when a response contains only empty wrapper noise and zero valid calls).
 */
export function detectDegenerateLoop(
  text: string,
  parsed?: ToolEnvelopeParseResult,
): string | null {
  if (!text) return null;

  const explicitOpens = text.match(EXPLICIT_TOOL_CALL_OPEN_RE) ?? [];
  const explicitCloses = text.match(EXPLICIT_TOOL_CALL_CLOSE_RE) ?? [];
  const unclosedCount = Math.max(0, explicitOpens.length - explicitCloses.length);
  if (unclosedCount >= 5) {
    return `repeated_unclosed_tool_call (${unclosedCount})`;
  }

  const effective = parsed ?? parseToolEnvelopeResponse(text, []);
  const totalCalls = Math.max(explicitOpens.length, effective.calls.length);
  if (totalCalls >= 20) {
    return `excessive_tool_calls (${totalCalls})`;
  }

  const callKeys = effective.calls.map((c) => `${c.name}\0${c.arguments}`);
  const repeatedParsed = findRepeatedIdenticalRun(callKeys, 5);
  if (repeatedParsed >= 5) {
    return `repeated_identical_tool_call (${repeatedParsed})`;
  }

  EXPLICIT_TOOL_CALL_BLOCK_RE.lastIndex = 0;
  const rawBlocks: string[] = [];
  let bm: RegExpExecArray | null;
  while ((bm = EXPLICIT_TOOL_CALL_BLOCK_RE.exec(text)) !== null) {
    rawBlocks.push(bm[0].trim());
  }
  const repeatedRaw = findRepeatedIdenticalRun(rawBlocks, 5);
  if (repeatedRaw >= 5) {
    return `repeated_identical_tool_call (${repeatedRaw})`;
  }

  // Check residual text when valid output exists; fall back to raw text if the entire
  // response collapsed to empty wrapper noise with zero tool calls.
  const lineSource =
    effective.calls.length === 0 && !effective.text ? text : effective.text;
  const lines = lineSource.split("\n");
  let run = 1;
  for (let i = 1; i < lines.length; i += 1) {
    const cur = lines[i].trim();
    const prev = lines[i - 1].trim();
    if (cur.length >= 4 && cur === prev) {
      run += 1;
      if (run >= 14) {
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

  const helpers = createPayloadHelpers(declaredSet);
  let buf = "";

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

      if (buf.length === CORTEX_TOOL_OPEN_NAME.length) {
        break;
      }
      const nextCh = buf[CORTEX_TOOL_OPEN_NAME.length];
      if (nextCh !== ">" && !/\s/.test(nextCh)) {
        pushText(out, buf.slice(0, CORTEX_TOOL_OPEN_NAME.length));
        buf = buf.slice(CORTEX_TOOL_OPEN_NAME.length);
        continue;
      }

      const openMatch = CORTEX_TOOL_OPEN_TAG_RE.exec(buf);
      if (!openMatch) {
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
      const res = parseFallbackBlockInner(inner, helpers, declaredSet);
      if (res.calls.length === 0) {
        pushText(out, buf.slice(0, contentStart));
        buf = buf.slice(contentStart);
      } else {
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
