import { BackendError } from "../backend-adapters/error.ts";

export const PRIVACY_RULES = [
  "api_key",
  "secret",
  "email",
  "phone",
  "id",
  "ip",
  "domain",
] as const;

export type PrivacyRule = (typeof PRIVACY_RULES)[number];

export type PrivacyPolicy = {
  enabled: boolean;
  preset: string;
  rules: string[];
  [key: string]: unknown;
};

export type PrivacySession = {
  mask(text: string): string;
  restore(text: string, channel?: "text" | "tool"): string;
  delta(chunk: string, flush: boolean, channel: string): string;
  resetStreamState(): void;
  counts: Record<string, number>;
};

export type PrivacyEngine = {
  resolvePolicy(config: any): PrivacyPolicy;
  validatePolicy(policy: any): void;
  createPrivacySession(
    policy: any,
    scope: string,
    preview?: boolean,
  ): Promise<PrivacySession>;
};

export type PrivacySetup = {
  enabled: boolean;
  policy: PrivacyPolicy | null;
  session: PrivacySession | null;
};

let testEngine: PrivacyEngine | null | undefined;

/** Test-only injection point. The production engine is loaded from packages/privacy. */
export function setPrivacyEngineForTests(
  engine: PrivacyEngine | null | undefined,
): void {
  testEngine = engine;
}

let cachedEngine: Promise<PrivacyEngine> | undefined;

export async function loadPrivacyEngine(): Promise<PrivacyEngine> {
  if (testEngine !== undefined) {
    if (!testEngine) throw new Error("privacy engine unavailable");
    return testEngine;
  }
  if (!cachedEngine) {
    const url = new URL("../privacy/index.ts", import.meta.url).href;
    cachedEngine = import(url).then((mod: any) => {
      const engine = mod?.default ?? mod;
      if (
        !engine ||
        typeof engine.resolvePolicy !== "function" ||
        typeof engine.validatePolicy !== "function" ||
        typeof engine.createPrivacySession !== "function"
      )
        throw new Error("privacy engine interface is invalid");
      return engine as PrivacyEngine;
    });
    cachedEngine.catch(() => {
      cachedEngine = undefined;
    });
  }
  return cachedEngine;
}

export function privacyBlocked(reason: string): BackendError {
  return new BackendError(
    "privacy_blocked",
    "Privacy protection blocked this request",
    reason,
  );
}

export function privacyConfigured(config: any): boolean {
  if (
    config &&
    typeof config === "object" &&
    config.privacy &&
    typeof config.privacy === "object" &&
    !Array.isArray(config.privacy) &&
    typeof config.privacy.enabled === "boolean"
  )
    return config.privacy.enabled;
  return config?.privacyMasking === true;
}

function assertSession(session: any): asserts session is PrivacySession {
  if (
    !session ||
    typeof session.mask !== "function" ||
    typeof session.restore !== "function" ||
    typeof session.delta !== "function" ||
    typeof session.resetStreamState !== "function" ||
    !session.counts ||
    typeof session.counts !== "object"
  )
    throw privacyBlocked("privacy_engine_failed");
}

/**
 * Resolve, validate and instantiate the policy for one authenticated request.
 * Configuration-off is a pure pass-through and never loads the engine.
 */
export async function openPrivacy(
  config: any,
  scope: string,
  preview = false,
): Promise<PrivacySetup> {
  if (!privacyConfigured(config))
    return { enabled: false, policy: null, session: null };
  if (typeof scope !== "string" || !scope)
    throw privacyBlocked("privacy_scope_unavailable");
  let engine: PrivacyEngine;
  try {
    engine = await loadPrivacyEngine();
  } catch {
    throw privacyBlocked("privacy_engine_unavailable");
  }
  let policy: PrivacyPolicy;
  try {
    policy = engine.resolvePolicy(config);
    engine.validatePolicy(policy);
  } catch {
    throw privacyBlocked("privacy_policy_invalid");
  }
  if (!policy || policy.enabled !== true)
    throw privacyBlocked("privacy_policy_disabled");
  if (!Array.isArray(policy.rules))
    throw privacyBlocked("privacy_policy_invalid");
  let session: PrivacySession;
  try {
    session = await engine.createPrivacySession(policy, scope, preview);
    assertSession(session);
  } catch {
    throw privacyBlocked("privacy_session_unavailable");
  }
  try {
    Object.defineProperty(session, "privacyRules", {
      value: [...policy.rules],
      enumerable: false,
      configurable: true,
    });
  } catch {
    // A frozen engine session still works; keyed masking then runs for all rules.
  }
  return { enabled: true, policy, session };
}

const SENSITIVE_KEY_SOURCE =
  "password|passwd|pwd|passphrase|passcode|secret|client_?secret|api_?secret|access_?token|refresh_?token|auth_?token|authorization|cookie|set_?cookie|x[_-]?api[_-]?key|api[_-]?key|apikey|private[_-]?key|session[_-]?id|session|token|bearer|credential|credentials";

const SENSITIVE_KEY_RE = new RegExp(`^(?:${SENSITIVE_KEY_SOURCE})$`, "i");

const FULL_HIGH_RISK_TOKEN =
  /^(?:[A-Za-z0-9_-]*cx\d+-k-[A-Za-z0-9_-]+|cx\d+:(?:secret|api_key):[A-Za-z0-9_-]+:)$/;

const SENSITIVE_TEXT_RE = new RegExp(
  String.raw`("(?:${SENSITIVE_KEY_SOURCE})"\s*:\s*)"((?:[^"\\\r\n]|\\.)*)"` +
    "|" +
    String.raw`(^[ \t]*(?:authorization|cookie|set-cookie|x-api-key|api-key)[ \t]*:[ \t]*)([^\r\n]+)` +
    "|" +
    String.raw`((?<![A-Za-z0-9_-])(?:${SENSITIVE_KEY_SOURCE})\b[ \t]*[:=][ \t]*)("[^"\r\n]*"|'[^'\r\n]*'|(?:(?:Bearer|Basic|Token)\s+)[^\s,;&"']+|[^\s,;&"']+)`,
  "gim",
);

function privacySessionRules(session: PrivacySession): string[] | null {
  const value = (session as any).privacyRules;
  return Array.isArray(value) ? value : null;
}

function normalizePrivacyError(error: unknown, fallbackReason: string): Error {
  if (error instanceof BackendError) return error;
  const typed = error as {
    code?: unknown;
    dataType?: unknown;
    bytes?: unknown;
  };
  if (typed && typed.code === "privacy_value_too_large") {
    const dataType =
      typeof typed.dataType === "string" ? typed.dataType : "unknown";
    const bytes =
      typeof typed.bytes === "number" && Number.isFinite(typed.bytes)
        ? Math.trunc(typed.bytes)
        : 0;
    return new BackendError(
      "privacy_blocked",
      `Privacy protection blocked an oversized ${dataType} value (${bytes} bytes)`,
      "privacy_value_too_large",
      { diagnostics: { privacy_limit_bytes: bytes } },
    );
  }
  if (typed && typed.code === "privacy_security_block") {
    return privacyBlocked("privacy_restore_forbidden");
  }
  return privacyBlocked(fallbackReason);
}

function rawMask(text: string, session: PrivacySession): string {
  try {
    return session.mask(text);
  } catch (error) {
    throw normalizePrivacyError(error, "privacy_mask_failed");
  }
}

function isAuthenticatedHighRiskToken(
  value: string,
  session: PrivacySession,
): boolean {
  if (!FULL_HIGH_RISK_TOKEN.test(value)) return false;
  try {
    session.restore(value, "tool");
    return false;
  } catch {
    return true;
  }
}

function extractSyntheticToken(masked: string): string | null {
  if (FULL_HIGH_RISK_TOKEN.test(masked)) return masked;
  const quoted = masked.match(/^password="([^"]+)"$/);
  if (quoted && FULL_HIGH_RISK_TOKEN.test(quoted[1])) return quoted[1];
  return null;
}

function maskCredentialValue(value: string, session: PrivacySession): string {
  if (isAuthenticatedHighRiskToken(value, session)) return value;
  if (value.length < 4 || /["\\\r\n]/.test(value))
    throw privacyBlocked("privacy_secret_unscannable");
  const masked = rawMask(`password="${value}"`, session);
  const token = extractSyntheticToken(masked);
  if (!token) throw privacyBlocked("privacy_secret_unscannable");
  return token;
}

function replaceCredentialText(text: string, session: PrivacySession): string {
  SENSITIVE_TEXT_RE.lastIndex = 0;
  return text.replace(
    SENSITIVE_TEXT_RE,
    (
      whole: string,
      jsonPrefix?: string,
      jsonValue?: string,
      headerPrefix?: string,
      headerValue?: string,
      assignmentPrefix?: string,
      assignmentValue?: string,
    ) => {
      if (typeof jsonValue === "string")
        return `${jsonPrefix}"${maskCredentialValue(jsonValue, session)}"`;
      if (typeof headerValue === "string") {
        if (!headerValue.trim()) return whole;
        return `${headerPrefix}${maskCredentialValue(headerValue, session)}`;
      }
      if (typeof assignmentValue === "string") {
        let inner = assignmentValue;
        let quote = "";
        if (
          inner.length >= 2 &&
          ((inner.startsWith('"') && inner.endsWith('"')) ||
            (inner.startsWith("'") && inner.endsWith("'")))
        ) {
          quote = inner[0];
          inner = inner.slice(1, -1);
        }
        if (!inner) return whole;
        return `${assignmentPrefix}${quote}${maskCredentialValue(inner, session)}${quote}`;
      }
      return whole;
    },
  );
}

function maskSensitiveText(text: string, session: PrivacySession): string {
  if (!text) return text;
  const rules = privacySessionRules(session);
  const keyed = !rules || rules.includes("secret");
  const keyedText = keyed ? replaceCredentialText(text, session) : text;
  return rawMask(keyedText, session);
}

function maskValue(text: string, session: PrivacySession): string {
  const output = maskSensitiveText(text, session);
  if (typeof output !== "string") throw privacyBlocked("privacy_engine_failed");
  return output;
}

function restoreValue(
  text: string,
  channel: "text" | "tool",
  session: PrivacySession,
): string {
  let output: string;
  try {
    output = session.restore(text, channel);
  } catch (error) {
    throw normalizePrivacyError(error, "privacy_restore_failed");
  }
  if (typeof output !== "string") throw privacyBlocked("privacy_engine_failed");
  return output;
}

function isRecord(value: unknown): value is Record<string, any> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Read-only scan of a syntax-semantic field: hits block instead of rewriting. */
function protectValue(
  value: any,
  session: PrivacySession,
  reason: string,
): void {
  if (typeof value === "string") {
    if (maskValue(value, session) !== value) throw privacyBlocked(reason);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) protectValue(item, session, reason);
    return;
  }
  if (!isRecord(value)) return;
  for (const [key, child] of Object.entries(value)) {
    if (maskValue(key, session) !== key) throw privacyBlocked(reason);
    protectValue(child, session, reason);
  }
}

function maskTextValue(value: any, session: PrivacySession): any {
  return typeof value === "string" ? maskValue(value, session) : value;
}

function maskSensitiveField(value: any, session: PrivacySession): any {
  if (value === null || value === undefined || value === false) return value;
  if (typeof value === "string")
    return value ? maskCredentialValue(value, session) : value;
  // Numbers, objects and arrays cannot be reshaped without changing JSON
  // structure, so fail closed instead of leaking the credential.
  throw privacyBlocked("privacy_secret_unscannable");
}

function maskJsonStrings(value: any, session: PrivacySession): any {
  if (typeof value === "string") return maskValue(value, session);
  if (Array.isArray(value))
    return value.map((v) => maskJsonStrings(v, session));
  if (!isRecord(value)) return value;
  const output: Record<string, any> = {};
  for (const [key, child] of Object.entries(value)) {
    protectValue(key, session, "privacy_protected_tool_key");
    output[key] = SENSITIVE_KEY_RE.test(key)
      ? maskSensitiveField(child, session)
      : maskJsonStrings(child, session);
  }
  return output;
}

const ATTACHMENT_PART_TYPES = new Set([
  "image",
  "input_image",
  "image_url",
  "file",
  "input_file",
  "file_url",
  "document",
  "audio",
  "input_audio",
  "audio_url",
  "video",
  "input_video",
  "video_url",
]);

const ATTACHMENT_KEYS = [
  "image_url",
  "input_image",
  "file",
  "input_file",
  "file_data",
  "file_url",
  "document",
  "input_audio",
  "audio_url",
  "input_video",
  "video_url",
  "source",
];

function isAttachmentPart(part: Record<string, any>, type: string): boolean {
  if (ATTACHMENT_PART_TYPES.has(type)) return true;
  return ATTACHMENT_KEYS.some((key) => key in part);
}

function maskContentPart(part: any, session: PrivacySession): any {
  if (typeof part === "string") return maskValue(part, session);
  if (!isRecord(part)) return part;
  const type = typeof part.type === "string" ? part.type : "";
  if (isAttachmentPart(part, type))
    throw privacyBlocked("privacy_binary_attachment");
  const output: Record<string, any> = { ...part };
  for (const [key, value] of Object.entries(part)) {
    if (key === "text") output.text = maskTextValue(value, session);
    else if (key === "thinking" || key === "reasoning")
      output[key] = maskTextValue(value, session);
    else if (
      key === "signature" ||
      key === "thinking_signature" ||
      key === "encrypted_content" ||
      key === "redacted_thinking"
    )
      protectValue(value, session, "privacy_signed_content");
    else if (key === "type" || key === "id" || key === "name")
      protectValue(value, session, "privacy_protected_identifier");
    else if (key === "cache_control")
      protectValue(value, session, "privacy_protected_field");
    else protectValue(value, session, "privacy_unknown_field");
  }
  return output;
}

function maskContent(content: any, session: PrivacySession): any {
  if (typeof content === "string") return maskValue(content, session);
  if (Array.isArray(content))
    return content.map((part) => maskContentPart(part, session));
  if (isRecord(content))
    protectValue(content, session, "privacy_unknown_field");
  return content;
}

function maskToolFunctionArguments(value: any, session: PrivacySession): any {
  if (typeof value === "string") {
    let parsed: any;
    try {
      parsed = JSON.parse(value);
    } catch {
      // Historical tool arguments must be valid JSON; never fall back to
      // masking the raw envelope, which would hide a parse failure.
      throw privacyBlocked("privacy_tool_json_invalid");
    }
    if (typeof parsed === "string")
      return JSON.stringify(maskValue(parsed, session));
    if (isRecord(parsed) || Array.isArray(parsed))
      return JSON.stringify(maskJsonStrings(parsed, session));
    return value;
  }
  if (isRecord(value) || Array.isArray(value))
    return maskJsonStrings(value, session);
  return value;
}

function maskToolCalls(toolCalls: any, session: PrivacySession): any {
  if (!Array.isArray(toolCalls)) return toolCalls;
  return toolCalls.map((call) => {
    if (!isRecord(call)) return call;
    const output: Record<string, any> = { ...call };
    for (const [key, value] of Object.entries(call)) {
      if (key === "function" && isRecord(value)) {
        const fn: Record<string, any> = { ...value };
        for (const [fnKey, fnValue] of Object.entries(value)) {
          if (fnKey === "name")
            protectValue(fnValue, session, "privacy_protected_tool_name");
          else if (fnKey === "arguments")
            fn.arguments = maskToolFunctionArguments(fnValue, session);
          else if (fnKey === "description")
            fn.description = maskTextValue(fnValue, session);
          else protectValue(fnValue, session, "privacy_unknown_field");
        }
        output.function = fn;
      } else if (key === "id" || key === "type" || key === "name") {
        protectValue(value, session, "privacy_protected_identifier");
        output[key] = value;
      } else if (key === "arguments")
        output.arguments = maskToolFunctionArguments(value, session);
      else protectValue(value, session, "privacy_unknown_field");
    }
    return output;
  });
}

function maskMessage(message: any, session: PrivacySession): any {
  if (!isRecord(message)) return message;
  const output: Record<string, any> = { ...message };
  for (const [key, value] of Object.entries(message)) {
    if (key === "content") output.content = maskContent(value, session);
    else if (key === "tool_calls")
      output.tool_calls = maskToolCalls(value, session);
    else if (key === "reasoning_content" || key === "thinking")
      output[key] = maskTextValue(value, session);
    else if (
      key === "signature" ||
      key === "thinking_signature" ||
      key === "encrypted_content" ||
      key === "redacted_thinking"
    )
      protectValue(value, session, "privacy_signed_content");
    else if (
      key === "role" ||
      key === "tool_call_id" ||
      key === "name" ||
      key === "id"
    ) {
      protectValue(value, session, "privacy_protected_identifier");
      output[key] = value;
    } else protectValue(value, session, "privacy_unknown_field");
  }
  return output;
}

function maskJsonSchema(node: any, session: PrivacySession, key = ""): any {
  if (typeof node === "string") {
    if (key === "description" || key === "title")
      return maskValue(node, session);
    if (maskValue(node, session) !== node)
      throw privacyBlocked("privacy_protected_schema");
    return node;
  }
  if (Array.isArray(node))
    return node.map((item) => maskJsonSchema(item, session, key));
  if (!isRecord(node)) return node;
  const output: Record<string, any> = {};
  const structuralNames =
    key === "properties" || key === "$defs" || key === "definitions";
  for (const [childKey, child] of Object.entries(node)) {
    if (structuralNames && maskValue(childKey, session) !== childKey)
      throw privacyBlocked("privacy_protected_schema");
    output[childKey] = maskJsonSchema(child, session, childKey);
  }
  return output;
}

function maskToolDefinition(tool: any, session: PrivacySession): any {
  if (!isRecord(tool)) return tool;
  const output: Record<string, any> = { ...tool };
  for (const [key, value] of Object.entries(tool)) {
    if (key === "type") {
      protectValue(value, session, "privacy_protected_tool_type");
      output.type = value;
    } else if (key === "function" && isRecord(value)) {
      const fn: Record<string, any> = { ...value };
      for (const [fnKey, fnValue] of Object.entries(value)) {
        if (fnKey === "name") {
          protectValue(fnValue, session, "privacy_protected_tool_name");
          fn.name = fnValue;
        } else if (fnKey === "description")
          fn.description = maskTextValue(fnValue, session);
        else if (fnKey === "parameters")
          fn.parameters = maskJsonSchema(fnValue, session);
        else if (fnKey === "strict") fn.strict = fnValue;
        else protectValue(fnValue, session, "privacy_unknown_field");
      }
      output.function = fn;
    } else if (key === "name" || key === "id") {
      protectValue(value, session, "privacy_protected_tool_name");
      output[key] = value;
    } else if (key === "description")
      output.description = maskTextValue(value, session);
    else if (key === "parameters" || key === "input_schema")
      output[key] = maskJsonSchema(value, session);
    else protectValue(value, session, "privacy_unknown_field");
  }
  return output;
}

const NEUTRAL_REQUEST_FIELDS = new Set([
  "stream",
  "stream_options",
  "max_tokens",
  "max_completion_tokens",
  "temperature",
  "top_p",
  "top_k",
  "frequency_penalty",
  "presence_penalty",
  "seed",
  "n",
  "store",
  "parallel_tool_calls",
  "reasoning_effort",
  "reasoning_summary",
  "service_tier",
]);

/**
 * Mask every outbound protocol surface while keeping syntax-semantic fields
 * read-only. Any hit in a field that cannot safely be rewritten blocks.
 */
export function maskRequestPayload(payload: any, session: PrivacySession): any {
  if (!isRecord(payload)) return payload;
  const output: Record<string, any> = { ...payload };
  for (const [key, value] of Object.entries(payload)) {
    if (key === "messages")
      output.messages = Array.isArray(value)
        ? value.map((message) => maskMessage(message, session))
        : value;
    else if (key === "tools")
      output.tools = Array.isArray(value)
        ? value.map((tool) => maskToolDefinition(tool, session))
        : value;
    else if (key === "model") {
      protectValue(value, session, "privacy_protected_model");
      output.model = value;
    } else if (key === "tool_choice" || key === "response_format")
      protectValue(value, session, `privacy_protected_${key}`);
    else if (key === "stop")
      protectValue(value, session, "privacy_protected_stop");
    else if (NEUTRAL_REQUEST_FIELDS.has(key)) output[key] = value;
    else protectValue(value, session, "privacy_unknown_field");
  }
  return output;
}

/** Restore ordinary response text. */
export function restorePrivacyText(
  text: string,
  session: PrivacySession,
): string {
  return restoreValue(text, "text", session);
}

function restoreJsonStrings(value: any, session: PrivacySession): any {
  if (typeof value === "string") {
    const restored = restoreValue(value, "tool", session);
    if (
      restored === value &&
      /(?:^|[^A-Za-z0-9_])cx\d+(?:-[a-z]|:)/.test(value)
    )
      throw privacyBlocked("privacy_tool_restore_incomplete");
    return restored;
  }
  if (Array.isArray(value))
    return value.map((item) => restoreJsonStrings(item, session));
  if (!isRecord(value)) return value;
  const output: Record<string, any> = {};
  for (const [key, child] of Object.entries(value)) {
    // Keys describe tool structure and must never be decrypted.
    protectValue(key, session, "privacy_protected_tool_key");
    output[key] = restoreJsonStrings(child, session);
  }
  return output;
}

/**
 * Tool arguments are restored only after the whole JSON document parses, then
 * re-serialized and parsed again so a partial or invalid rewrite can never be
 * dispatched to a client/tool executor.
 */
export function restorePrivacyToolArguments(
  argumentsText: string,
  session: PrivacySession,
): string {
  let parsed: any;
  try {
    parsed = JSON.parse(argumentsText);
  } catch {
    throw privacyBlocked("privacy_tool_json_invalid");
  }
  const restored = restoreJsonStrings(parsed, session);
  let output: string;
  try {
    output = JSON.stringify(restored);
  } catch {
    throw privacyBlocked("privacy_tool_json_invalid");
  }
  try {
    JSON.parse(output);
  } catch {
    throw privacyBlocked("privacy_tool_json_invalid");
  }
  if (
    /(?:[A-Za-z0-9_-]*cx\d+-[edk]-|cx\d+:(?:email|domain|api_key|secret|phone|id|ip):)/.test(
      output,
    )
  )
    throw privacyBlocked("privacy_tool_residual_ciphertext");
  return output;
}

export function privacyCounts(session: PrivacySession | null): {
  hits: number;
  byRule: Record<string, number>;
} {
  const byRule: Record<string, number> = {};
  let hits = 0;
  const counts = session?.counts ?? {};
  for (const rule of PRIVACY_RULES) {
    const value = Number(counts[rule]);
    const rounded = Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
    byRule[rule] = rounded;
    hits += rounded;
  }
  for (const [rule, raw] of Object.entries(counts)) {
    if ((PRIVACY_RULES as readonly string[]).includes(rule)) continue;
    const value = Number(raw);
    if (Number.isFinite(value) && value > 0) hits += Math.trunc(value);
  }
  return { hits, byRule };
}
