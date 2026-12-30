import type { ToolCall, ToolSpec } from "@cortex/contracts";

const TOOL_CALL_BLOCK_RE =
  /<(cortex_tool|tool_call|minimax:tool_call)\b[^>]*>([\s\S]*?)<\/\1>/gi;
const TOOL_CALL_OPEN_RE = /<(?:cortex_tool|tool_call|minimax:tool_call)\b[^>]*>/gi;
const TOOL_CALL_CLOSE_RE = /<\/(?:cortex_tool|tool_call|minimax:tool_call)>/gi;
const XML_FUNCTION_RE =
  /<function(?:=|\s+name=["']?)([^"'>\s]+)["']?\s*>([\s\S]*?)(?=<function(?:=|\s+name=)|<\/function>|$)/gi;
const XML_PARAMETER_RE =
  /<parameter(?:=|\s+name=["']?)([^"'>\s]+)["']?\s*>([\s\S]*?)(?=<parameter(?:=|\s+name=)|<\/parameter>|<\/function>|$)/gi;
const INVOKE_BLOCK_RE = /<invoke\s+name=["']([^"']+)["']\s*>([\s\S]*?)<\/invoke>/gi;
const INVOKE_PARAM_RE = /<parameter\s+name=["']([^"']+)["']\s*>([\s\S]*?)<\/parameter>/gi;
const EMPTY_CODE_FENCE_RE = /```(?:xml|json|text)?\s*\n\s*```/gi;
const EMPTY_FUNCTION_CALLS_RE = /<function_calls>\s*<\/function_calls>/gi;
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
    `When you need a tool, DO NOT invoke any native function call or <tool_call>. Instead, end your turn with a plain-text reply containing: <cortex_tool>{"name":"${exampleTool}","arguments":{...}}</cortex_tool> (you may print multiple <cortex_tool> blocks in one reply).`,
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
  return '[Client tool protocol] Native function calling has 0 tools registered and will fail. Never invoke native tools — to run a client tool, finish your response by printing literal plain text: <cortex_tool>{"name":"tool_name","arguments":{...}}</cortex_tool>. If no tool is needed, reply in plain text.';
}

function isAllowedTool(name: string, declaredSet: Set<string>): boolean {
  return Boolean(name) && (declaredSet.size === 0 || declaredSet.has(name));
}

function callHash(name: string, index: number): string {
  let h = 2166136261;
  const s = `${name}:${index}`;
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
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

function normalizeParsedCalls(
  obj: unknown,
  declaredSet: Set<string>,
  startIndex: number,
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
    let argsStr = "{}";
    if (typeof fn.arguments === "string") {
      argsStr = fn.arguments;
    } else if (fn.arguments !== undefined) {
      argsStr = JSON.stringify(fn.arguments);
    } else if (fn.input !== undefined) {
      argsStr = typeof fn.input === "string" ? fn.input : JSON.stringify(fn.input);
    }
    const id =
      typeof c.id === "string" && c.id.trim()
        ? c.id.trim()
        : `call_${callHash(name, startIndex + calls.length)}`;
    calls.push({ id, name, arguments: argsStr });
  }
  return { extraText, calls };
}

function parseInvokeTags(
  input: string,
  declaredSet: Set<string>,
  startIndex: number,
): { calls: ToolCall[]; text: string; extractedCount: number } {
  const calls: ToolCall[] = [];
  let extractedCount = 0;
  INVOKE_BLOCK_RE.lastIndex = 0;
  const text = input.replace(INVOKE_BLOCK_RE, (fullMatch, rawName: string, body: string) => {
    const name = String(rawName).trim();
    if (!isAllowedTool(name, declaredSet)) return fullMatch;
    const args: Record<string, unknown> = {};
    INVOKE_PARAM_RE.lastIndex = 0;
    let pm: RegExpExecArray | null;
    while ((pm = INVOKE_PARAM_RE.exec(body)) !== null) {
      const paramName = pm[1].trim();
      if (!paramName) continue;
      args[paramName] = coerceParamValue(pm[2]);
    }
    calls.push({
      id: `call_${callHash(name, startIndex + calls.length)}`,
      name,
      arguments: JSON.stringify(args),
    });
    extractedCount += 1;
    return "";
  });
  return { calls, text, extractedCount };
}

function parseToolCallInner(
  inner: string,
  declaredSet: Set<string>,
  startIndex: number,
): { extraText: string; calls: ToolCall[] } {
  const cleaned = stripOuterFence(inner);
  if (!cleaned) return { extraText: "", calls: [] };

  // Path A: JSON object or array
  if (cleaned.startsWith("{") || cleaned.startsWith("[")) {
    try {
      const parsed = JSON.parse(cleaned) as unknown;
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
      id: `call_${callHash(name, startIndex + xmlCalls.length)}`,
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

  TOOL_CALL_BLOCK_RE.lastIndex = 0;
  let remaining = rawText.replace(TOOL_CALL_BLOCK_RE, (fullMatch, _tag: string, inner: string) => {
    const res = parseToolCallInner(inner, declaredSet, calls.length);
    if (res.calls.length === 0) {
      return fullMatch;
    }
    calls.push(...res.calls);
    const trimmedExtra = res.extraText.trim();
    if (trimmedExtra) extraTexts.push(trimmedExtra);
    return "";
  });

  const standalone = parseInvokeTags(remaining, declaredSet, calls.length);
  if (standalone.extractedCount > 0) {
    calls.push(...standalone.calls);
    remaining = standalone.text.replace(EMPTY_FUNCTION_CALLS_RE, "");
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

  const opens = text.match(TOOL_CALL_OPEN_RE) ?? [];
  const closes = text.match(TOOL_CALL_CLOSE_RE) ?? [];
  const unclosedCount = Math.max(0, opens.length - closes.length);
  if (unclosedCount >= 5) {
    return `repeated_unclosed_tool_call (${unclosedCount})`;
  }
  if (opens.length >= 20) {
    return `excessive_tool_calls (${opens.length})`;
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

  const lines = text.split("\n");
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
