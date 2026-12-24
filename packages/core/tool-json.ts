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
] as const;
export function parseToolJson(payload: string): any {
  try {
    return JSON.parse(payload);
  } catch (error) {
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
