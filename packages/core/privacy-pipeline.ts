import { BackendError } from "../backend-adapters/error.ts";
import {
  SENSITIVE_KEY_NAME_SOURCE,
  SENSITIVE_KEY_SOURCE,
  findSensitive,
  isNonSecretCodeLiteral,
} from "../privacy/detect.ts";

export const PRIVACY_RULES = [
  "api_key",
  "secret",
  "password",
  "access_token",
  "cookie",
  "private_key",
  "certificate",
  "db_connection",
  "email",
  "phone",
  "id",
  "passport",
  "bank_card",
  "name",
  "address",
  "ip",
  "domain",
  "mac_address",
  "custom_keyword",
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
  maskLiteral?(value: string, type: PrivacyRule): string;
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

const SENSITIVE_KEY_RE = new RegExp(`^(?:${SENSITIVE_KEY_NAME_SOURCE})$`, "iu");

const FULL_HIGH_RISK_TOKEN =
  /^(?:[A-Za-z0-9_-]*cx\d+-k-[A-Za-z0-9_-]+|cx\d+:(?:secret|password|access_token|cookie|private_key|api_key):[A-Za-z0-9_-]+:)$/;

const RESIDUAL_CIPHER_RE =
  /cx\d+(?:-e-|-d\.|-k-|:(?:email|domain|api_key|secret|password|access_token|cookie|private_key|certificate|db_connection|phone|id|passport|bank_card|name|address|ip|mac_address|custom_keyword):)/i;

const SENSITIVE_TEXT_RE = new RegExp(
  String.raw`("(?:${SENSITIVE_KEY_SOURCE})"[ \t]*[:：][ \t]*)"((?:[^"\\\r\n]|\\.)*)"` +
    "|" +
    String.raw`(^[ \t]*(?:authorization|cookie|set-cookie|x-api-key|api-key)[ \t]*:[ \t]*)([^\r\n]+)` +
    "|" +
    String.raw`((?<![A-Za-z0-9_-])(?:${SENSITIVE_KEY_SOURCE})(?![A-Za-z0-9_-])[ \t]*[:=：][ \t]*)("[^"\r\n]*"|'[^'\r\n]*'|(?:(?:Bearer|Basic|Token)\s+)[^\s,;&"']+|[^\s,;&"']+)`,
  "gim",
);

function privacySessionRules(session: PrivacySession): PrivacyRule[] | null {
  const value = (session as any).privacyRules;
  return Array.isArray(value) ? value : null;
}

const TEXT_BLOCK_TYPES = new Set(["", "text", "input_text", "output_text"]);

function textBlockValue(block: any): string | null {
  if (typeof block === "string") return block;
  if (!isRecord(block)) return null;
  const type = typeof block.type === "string" ? block.type : "";
  if (!TEXT_BLOCK_TYPES.has(type)) return null;
  return typeof block.text === "string" ? block.text : null;
}

function canonicalMetadata(value: any): string {
  if (Array.isArray(value))
    return `[${value.map(canonicalMetadata).join(",")}]`;
  if (isRecord(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys
      .map((key) => `${JSON.stringify(key)}:${canonicalMetadata(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function blockMetadata(block: Record<string, any>): string {
  if (typeof block === "string") return "string";
  const metadata: Record<string, any> = {};
  for (const [key, value] of Object.entries(block))
    if (key !== "text") metadata[key] = value;
  return canonicalMetadata(metadata);
}

/**
 * Join only the adjacent text blocks that a sensitive value straddles. The chat
 * path and the pre-conversion bridge share this so a split value cannot leak.
 */
export function mergeAdjacentTextParts(
  parts: any[],
  rules: readonly PrivacyRule[],
): any[] {
  if (parts.length < 2 || rules.length === 0) return parts;
  const output: any[] = [];
  let index = 0;
  while (index < parts.length) {
    const headText = textBlockValue(parts[index]);
    if (headText === null) {
      output.push(parts[index]);
      index += 1;
      continue;
    }
    const runStart = index;
    const texts: string[] = [];
    const offsets: number[] = [];
    let length = 0;
    while (index < parts.length) {
      const currentText = textBlockValue(parts[index]);
      if (currentText === null) break;
      offsets.push(length);
      texts.push(currentText);
      length += currentText.length;
      index += 1;
    }
    if (offsets.length < 2) {
      output.push(parts[runStart]);
      continue;
    }
    const joined = texts.join("");
    const spans: Array<[number, number]> = [];
    for (const match of findSensitive(joined, rules))
      spans.push([match.sourceStart ?? match.start, match.end]);
    // Include short credentials that would be rejected by the keyed scanner.
    if (rules.includes("secret")) {
      SENSITIVE_TEXT_RE.lastIndex = 0;
      for (const match of joined.matchAll(SENSITIVE_TEXT_RE))
        spans.push([match.index, match.index + match[0].length]);
    }
    spans.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const mergedBoundaries = new Set<number>();
    let spanIndex = 0;
    for (
      let boundaryIndex = 1;
      boundaryIndex < offsets.length;
      boundaryIndex += 1
    ) {
      const boundary = offsets[boundaryIndex];
      while (spanIndex < spans.length && spans[spanIndex][1] <= boundary)
        spanIndex += 1;
      if (
        spanIndex < spans.length &&
        spans[spanIndex][0] < boundary &&
        spans[spanIndex][1] > boundary
      )
        mergedBoundaries.add(boundaryIndex);
    }
    let cursor = 0;
    while (cursor < offsets.length) {
      let next = cursor + 1;
      const metadata = blockMetadata(parts[runStart + cursor]);
      while (next < offsets.length && mergedBoundaries.has(next)) {
        if (blockMetadata(parts[runStart + next]) !== metadata)
          throw privacyBlocked("privacy_block_split_conflict");
        next += 1;
      }
      if (next === cursor + 1) {
        output.push(parts[runStart + cursor]);
      } else {
        const first = parts[runStart + cursor];
        const text = texts.slice(cursor, next).join("");
        output.push(typeof first === "string" ? text : { ...first, text });
      }
      cursor = next;
    }
  }
  return output;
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
    return session.restore(value, "text") !== value;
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

function privacySessionWhitelist(session: PrivacySession): Set<string> {
  const list = (session as any)?.policy?.whitelist;
  if (!Array.isArray(list) || !list.length) return new Set();
  return new Set(
    list
      .filter((item: unknown): item is string => typeof item === "string")
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean),
  );
}

function classifyCredentialKey(prefix: string): PrivacyRule {
  const lower = prefix.toLowerCase();
  if (/private[_-]?key|私钥/.test(lower)) return "private_key";
  if (/set[_-]?cookie|cookie|session/.test(lower)) return "cookie";
  if (/authorization|bearer|token|令牌/.test(lower)) return "access_token";
  return "password";
}

function credentialRuleForKey(
  prefix: string,
  rules: readonly string[] | null,
): PrivacyRule | null {
  const subType = classifyCredentialKey(prefix);
  if (!rules) return "secret";
  if (rules.includes(subType)) return subType;
  if (rules.includes("secret")) return "secret";
  return null;
}

function maskCredentialValue(
  value: string,
  session: PrivacySession,
  ruleType: PrivacyRule = "secret",
): string {
  if (isAuthenticatedHighRiskToken(value, session)) return value;
  if (typeof session.maskLiteral === "function") {
    try {
      const token = session.maskLiteral(value, ruleType);
      if (typeof token === "string" && FULL_HIGH_RISK_TOKEN.test(token)) {
        return token;
      }
    } catch (error) {
      throw normalizePrivacyError(error, "privacy_mask_failed");
    }
    throw privacyBlocked("privacy_secret_unscannable");
  }
  if (value.length < 4 || /["\\\r\n]/.test(value))
    throw privacyBlocked("privacy_secret_unscannable");
  const masked = rawMask(`password="${value}"`, session);
  const token = extractSyntheticToken(masked);
  if (!token) throw privacyBlocked("privacy_secret_unscannable");
  return token;
}

function replaceCredentialText(text: string, session: PrivacySession): string {
  const rules = privacySessionRules(session);
  const whitelist = privacySessionWhitelist(session);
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
      if (typeof jsonValue === "string") {
        const ruleType = credentialRuleForKey(jsonPrefix ?? "", rules);
        if (
          !ruleType ||
          isNonSecretCodeLiteral(jsonValue, true) ||
          whitelist.has(jsonValue.trim().toLowerCase())
        )
          return whole;
        return `${jsonPrefix}"${maskCredentialValue(jsonValue, session, ruleType)}"`;
      }
      if (typeof headerValue === "string") {
        const ruleType = credentialRuleForKey(headerPrefix ?? "", rules);
        if (
          !ruleType ||
          !headerValue.trim() ||
          isNonSecretCodeLiteral(headerValue, false) ||
          whitelist.has(headerValue.trim().toLowerCase())
        )
          return whole;
        return `${headerPrefix}${maskCredentialValue(headerValue, session, ruleType)}`;
      }
      if (typeof assignmentValue === "string") {
        const ruleType = credentialRuleForKey(assignmentPrefix ?? "", rules);
        if (!ruleType) return whole;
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
        if (
          isNonSecretCodeLiteral(inner, Boolean(quote)) ||
          whitelist.has(inner.trim().toLowerCase())
        )
          return whole;
        return `${assignmentPrefix}${quote}${maskCredentialValue(inner, session, ruleType)}${quote}`;
      }
      return whole;
    },
  );
}

function maskSensitiveText(text: string, session: PrivacySession): string {
  if (!text) return text;
  const rules = privacySessionRules(session);
  const keyed =
    !rules ||
    rules.some((rule) =>
      ["secret", "password", "access_token", "cookie", "private_key"].includes(
        rule,
      ),
    );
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

function maskSensitiveField(
  value: any,
  session: PrivacySession,
  ruleType: PrivacyRule = "secret",
): any {
  if (value === null || value === undefined || typeof value === "boolean")
    return value;
  if (typeof value === "string") {
    const whitelist = privacySessionWhitelist(session);
    if (
      isNonSecretCodeLiteral(value, true) ||
      whitelist.has(value.trim().toLowerCase())
    )
      return value;
    return maskCredentialValue(value, session, ruleType);
  }
  if (Array.isArray(value)) {
    return value.map((item) => maskSensitiveField(item, session, ruleType));
  }
  if (isRecord(value)) {
    const output: Record<string, any> = {};
    for (const [key, child] of Object.entries(value)) {
      protectValue(key, session, "privacy_protected_tool_key");
      output[key] = maskSensitiveField(child, session, ruleType);
    }
    return output;
  }
  // Numbers cannot be reshaped without changing JSON type, so fail closed.
  throw privacyBlocked("privacy_secret_unscannable");
}

function maskJsonStrings(value: any, session: PrivacySession): any {
  if (typeof value === "string") return maskValue(value, session);
  if (Array.isArray(value))
    return value.map((v) => maskJsonStrings(v, session));
  if (!isRecord(value)) return value;
  const rules = privacySessionRules(session);
  const output: Record<string, any> = {};
  for (const [key, child] of Object.entries(value)) {
    protectValue(key, session, "privacy_protected_tool_key");
    const ruleType = SENSITIVE_KEY_RE.test(key)
      ? credentialRuleForKey(key, rules)
      : null;
    output[key] = ruleType
      ? maskSensitiveField(child, session, ruleType)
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
  if (Array.isArray(content)) {
    const rules = privacySessionRules(session) ?? PRIVACY_RULES;
    return mergeAdjacentTextParts(content, rules).map((part) =>
      maskContentPart(part, session),
    );
  }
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
    if (restored === value && RESIDUAL_CIPHER_RE.test(value))
      throw privacyBlocked("privacy_tool_restore_incomplete");
    return restored;
  }
  if (Array.isArray(value))
    return value.map((item) => restoreJsonStrings(item, session));
  if (!isRecord(value)) return value;
  const output: Record<string, any> = {};
  for (const [key, child] of Object.entries(value)) {
    // Keys describe tool structure and must never be decrypted.
    if (RESIDUAL_CIPHER_RE.test(key))
      throw privacyBlocked("privacy_tool_residual_ciphertext");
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
  if (RESIDUAL_CIPHER_RE.test(output))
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
