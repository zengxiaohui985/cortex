import { BackendError } from "../backend-adapters/error.ts";

/** Fixed categories and numeric offsets only. Never persist SyntaxError.message:
 * V8 can include fragments of the model response in that message. */
export const toolJsonDiagnosticKeys = [
  "tool_json_chars",
  "tool_json_bytes",
  "tool_json_error_category",
  "tool_json_error_offset",
  "tool_json_error_line",
  "tool_json_error_column",
  "tool_structure_error",
  "tool_calls_count",
  "native_tool_error",
] as const;
/** Strip trailing commas outside string literals without touching string contents. */
function stripTrailingCommas(input: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < input.length && /\s/.test(input[j])) j++;
      if (j < input.length && (input[j] === "}" || input[j] === "]")) {
        continue;
      }
    }
    out += ch;
  }
  return out;
}

/**
 * Repair minor delimiter mistakes near the very end of a JSON document
 * (e.g. missing 1-2 closing `]`/`}` or 1-2 extra trailing `}`/`]`),
 * strictly outside string literals and only when all strings are properly closed.
 */
function repairTailDelimiters(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed || (trimmed[0] !== "{" && trimmed[0] !== "[")) return null;
  const tailWindowStart = Math.max(0, trimmed.length - 16);
  const stack: string[] = [];
  let out = "";
  let inString = false;
  let escaped = false;
  let edits = 0;
  let rootClosed = false;

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (rootClosed) {
      if (/\s/.test(ch)) continue;
      if ((ch === "}" || ch === "]") && edits < 2) {
        edits++;
        continue;
      }
      return null;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === "{" || ch === "[") {
      stack.push(ch === "{" ? "}" : "]");
      out += ch;
      continue;
    }
    if (ch === "}" || ch === "]") {
      const expected = stack[stack.length - 1];
      if (expected === ch) {
        stack.pop();
        out += ch;
        if (stack.length === 0) rootClosed = true;
        continue;
      }
      // Only repair mismatched closing delimiters inside the tail window.
      if (i >= tailWindowStart && stack.length >= 2 && edits < 2) {
        const prevExpected = stack[stack.length - 2];
        if (prevExpected === ch) {
          // Missing one inner closer before this outer closer (e.g. `...}}}` missing `]`).
          out += stack.pop()!;
          edits++;
          stack.pop();
          out += ch;
          if (stack.length === 0) rootClosed = true;
          continue;
        }
      }
      return null;
    }
    out += ch;
  }

  if (inString) return null;
  if (stack.length > 0) {
    if (stack.length > 2 || edits + stack.length > 2) return null;
    // Do not auto-close if the payload was truncated mid-property/value (e.g. `{"value":`).
    if (/[:,]\s*$/.test(out)) return null;
    while (stack.length > 0) {
      out += stack.pop()!;
      edits++;
    }
  }
  return edits > 0 ? out : null;
}

export function parseToolJson(payload: string): any {
  try {
    return JSON.parse(payload);
  } catch (error) {
    const noTrailing = stripTrailingCommas(payload);
    if (noTrailing !== payload) {
      try {
        return JSON.parse(noTrailing);
      } catch {}
    }
    const repaired = repairTailDelimiters(noTrailing);
    if (repaired) {
      try {
        return JSON.parse(repaired);
      } catch {}
    }
    const message = error instanceof SyntaxError ? error.message : "";
    // Categories: 1 control character, 2 escape, 3 unterminated string,
    // 4 incomplete document, 5 object/array punctuation, 6 other syntax.
    const category = /bad control character/i.test(message)
      ? 1
      : /bad (?:escaped character|unicode escape)/i.test(message)
        ? 2
        : /unterminated string/i.test(message)
          ? 3
          : /unexpected end/i.test(message)
            ? 4
            : /expected (?:property name|double-quoted property name|','|':'|'}'|'\]')/i.test(
                  message,
                )
              ? 5
              : 6;
    const diagnostics: Record<string, number> = {
      tool_json_chars: payload.length,
      tool_json_bytes: Buffer.byteLength(payload),
      tool_json_error_category: category,
    };
    const offset = message.match(/\bat position (\d+)\b/);
    const location = message.match(/\bline (\d+) column (\d+)\b/);
    if (
      offset &&
      Number.isSafeInteger(Number(offset[1])) &&
      Number(offset[1]) <= payload.length
    )
      diagnostics.tool_json_error_offset = Number(offset[1]);
    if (
      location &&
      Number.isSafeInteger(Number(location[1])) &&
      Number.isSafeInteger(Number(location[2])) &&
      Number(location[1]) > 0 &&
      Number(location[2]) > 0 &&
      Number(location[1]) <= payload.length + 1 &&
      Number(location[2]) <= payload.length + 1
    ) {
      diagnostics.tool_json_error_line = Number(location[1]);
      diagnostics.tool_json_error_column = Number(location[2]);
    }
    throw new BackendError(
      "invalid_tool_response",
      "Model returned invalid tool protocol JSON",
      "invalid_json",
      { diagnostics },
    );
  }
}
export function toolJsonCorrectionHint(diagnostics: Record<string, number>) {
  const hints: Record<number, string> = {
    1: "Encode literal newlines, tabs and other control characters inside JSON strings with JSON escape sequences.",
    2: "Use only valid JSON escapes; encode a literal backslash as a doubled backslash.",
    3: "Close every JSON string, escaping any quotation marks inside its value.",
    4: "Return the entire JSON document with every string, object and array closed.",
    5: "Check JSON property quoting, commas, colons and closing delimiters.",
    6: "Serialize the complete function request as strict JSON; do not emit JavaScript syntax or Markdown.",
  };
  const advice = hints[diagnostics.tool_json_error_category];
  if (!advice) return "";
  const line = diagnostics.tool_json_error_line,
    column = diagnostics.tool_json_error_column;
  return (
    advice +
    (line && column
      ? ` The prior JSON failed at line ${line}, column ${column}.`
      : "")
  );
}
