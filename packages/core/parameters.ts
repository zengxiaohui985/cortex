import { fail } from "./protocol.ts";
export const compatibilityFields = [
  "max_tokens",
  "max_completion_tokens",
  "temperature",
  "top_p",
  "top_k",
  "frequency_penalty",
  "presence_penalty",
  "seed",
  "stop",
  "n",
  "user",
  "store",
  "metadata",
  "service_tier",
  "prompt_cache_key",
  "safety_identifier",
];
/** Known controls can be accepted as advisory in explicit compatibility mode.
 * No tokenizer or sampling capability is fabricated: callers receive warnings.
 */
export function negotiateParameters(
  value: any,
  policy: "strict" | "compatible" = "strict",
  applied: ReadonlySet<string> = new Set(),
): string[] {
  const ignored: string[] = [];
  if (value.max_tokens != null && value.max_completion_tokens != null)
    fail("invalid_request", "Specify only one output token limit");
  for (const field of compatibilityFields) {
    if (!Object.hasOwn(value, field) || value[field] === null) continue;
    const v = value[field];
    let valid = false;
    if (["max_tokens", "max_completion_tokens", "top_k"].includes(field))
      valid = Number.isSafeInteger(v) && v > 0;
    else if (field === "temperature")
      valid = typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 2;
    else if (field === "top_p")
      valid = typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1;
    else if (["frequency_penalty", "presence_penalty"].includes(field))
      valid = typeof v === "number" && Number.isFinite(v) && v >= -2 && v <= 2;
    else if (field === "seed") valid = Number.isSafeInteger(v);
    else if (field === "stop")
      valid =
        typeof v === "string" ||
        (Array.isArray(v) &&
          v.length >= 1 &&
          v.length <= 4 &&
          v.every((x) => typeof x === "string"));
    else if (field === "n") valid = Number.isSafeInteger(v) && v === 1;
    else if (
      ["user", "service_tier", "prompt_cache_key", "safety_identifier"].includes(
        field,
      )
    )
      valid = typeof v === "string" && v.length <= 512;
    else if (field === "store") valid = typeof v === "boolean";
    else if (field === "metadata")
      valid = !!v && typeof v === "object" && !Array.isArray(v);
    if (!valid)
      fail("invalid_request", `Invalid value for parameter: ${field}`);
    if (field === "n" || applied.has(field)) continue;
    if (policy !== "compatible")
      fail("unsupported_parameter", `Unsupported parameter: ${field}`);
    ignored.push(field);
  }
  return ignored;
}
