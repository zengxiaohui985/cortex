import { assertSivSupport } from "./crypto.ts";
import { keyringForPolicyAsync, PrivacyKeyring } from "./keyring.ts";
import { assertScope, PrivacySessionImpl } from "./session.ts";
import {
  PRESET_RULES,
  PRIVACY_RULES,
  PrivacyConfigError,
  type PrivacyPreset,
  type PrivacyRule,
  type PrivacySession,
  type ResolvedPrivacyPolicy,
} from "./types.ts";

export {
  PrivacyConfigError,
  PrivacyEngineError,
  PrivacyError,
  PrivacyLimitError,
  PrivacySecurityError,
  PRESET_RULES,
  PRIVACY_RULES,
} from "./types.ts";
export type {
  PrivacyChannel,
  PrivacyPolicyInput,
  PrivacyPreset,
  PrivacyRule,
  PrivacySession,
  ResolvedPrivacyPolicy,
} from "./types.ts";
export {
  createFileKeyring,
  keyringForPolicy,
  PrivacyKeyring,
  resetKeyringForPolicy,
} from "./keyring.ts";
export type { SerializedKeyring } from "./keyring.ts";
export { assertSivSupport } from "./crypto.ts";

const PRESETS: readonly PrivacyPreset[] = ["basic", "standard", "custom"];
const MAX_VALUE_LIMIT = 1024;
const ABSOLUTE_MAX_VALUE = 1024 * 1024;

function isPreset(value: unknown): value is PrivacyPreset {
  return (
    typeof value === "string" && (PRESETS as readonly string[]).includes(value)
  );
}

function normalizeTermList(
  value: unknown,
  field: string,
  maxLength: number,
): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new PrivacyConfigError(`privacy ${field} must be an array`);
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") {
      throw new PrivacyConfigError(`privacy ${field} items must be strings`);
    }
    const trimmed = item.trim();
    if (!trimmed) continue;
    if (trimmed.length > maxLength) {
      throw new PrivacyConfigError(
        `privacy ${field} item exceeds ${maxLength} characters`,
      );
    }
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  if (out.length > 200) {
    throw new PrivacyConfigError(`privacy ${field} supports at most 200 items`);
  }
  return out;
}

export function validatePolicy(policy: any): void {
  if (!policy || typeof policy !== "object" || Array.isArray(policy)) {
    throw new PrivacyConfigError("privacy policy must be an object");
  }
  if (typeof policy.enabled !== "boolean") {
    throw new PrivacyConfigError("privacy policy enabled must be a boolean");
  }
  if (!isPreset(policy.preset)) {
    throw new PrivacyConfigError(
      "privacy preset must be basic, standard or custom",
    );
  }
  if (!Array.isArray(policy.rules)) {
    throw new PrivacyConfigError("privacy rules must be an array");
  }
  const seen = new Set<string>();
  for (const rule of policy.rules) {
    if (
      typeof rule !== "string" ||
      !(PRIVACY_RULES as readonly string[]).includes(rule)
    ) {
      throw new PrivacyConfigError(`unknown privacy rule: ${String(rule)}`);
    }
    if (seen.has(rule)) {
      throw new PrivacyConfigError(`duplicate privacy rule: ${rule}`);
    }
    seen.add(rule);
  }
  const customKeywords = normalizeTermList(
    policy.customKeywords,
    "customKeywords",
    64,
  );
  normalizeTermList(policy.whitelist, "whitelist", 128);
  if (
    policy.enabled &&
    policy.preset === "custom" &&
    policy.rules.length === 0 &&
    customKeywords.length === 0
  ) {
    throw new PrivacyConfigError(
      "custom privacy policy must enable at least one rule",
    );
  }
  if (
    policy.allowToolRestore !== undefined &&
    typeof policy.allowToolRestore !== "boolean"
  ) {
    throw new PrivacyConfigError("privacy allowToolRestore must be a boolean");
  }
  if (
    policy.allowFileKeyStore !== undefined &&
    typeof policy.allowFileKeyStore !== "boolean"
  ) {
    throw new PrivacyConfigError("privacy allowFileKeyStore must be a boolean");
  }
  if (
    policy.keyStorePath !== undefined &&
    (typeof policy.keyStorePath !== "string" ||
      policy.keyStorePath.length === 0)
  ) {
    throw new PrivacyConfigError(
      "privacy keyStorePath must be a non-empty string",
    );
  }
  if (
    policy.keyStoreId !== undefined &&
    (typeof policy.keyStoreId !== "string" || policy.keyStoreId.length === 0)
  ) {
    throw new PrivacyConfigError(
      "privacy keyStoreId must be a non-empty string",
    );
  }
  if (policy.maxValueBytes !== undefined) {
    if (
      !Number.isInteger(policy.maxValueBytes) ||
      policy.maxValueBytes < 1 ||
      policy.maxValueBytes > ABSOLUTE_MAX_VALUE
    ) {
      throw new PrivacyConfigError(
        "privacy maxValueBytes must be an integer between 1 and 1048576",
      );
    }
  }
  if (
    policy.keyring !== undefined &&
    !(policy.keyring instanceof PrivacyKeyring) &&
    (typeof policy.keyring !== "object" || policy.keyring === null)
  ) {
    throw new PrivacyConfigError(
      "privacy keyring must be a PrivacyKeyring or serialized keyring",
    );
  }
}

function normalizeRules(raw: any, preset: PrivacyPreset): PrivacyRule[] {
  if (preset !== "custom") {
    return [...PRESET_RULES[preset]];
  }
  if (Array.isArray(raw.rules)) {
    return [...raw.rules];
  }
  return [];
}

export function resolvePolicy(config: any): ResolvedPrivacyPolicy {
  if (config === undefined || config === null) config = {};
  if (typeof config !== "object" || Array.isArray(config)) {
    throw new PrivacyConfigError("privacy config must be an object");
  }
  let raw = (config as any).privacy;
  if (
    raw === undefined &&
    typeof (config as any).privacyMasking === "boolean"
  ) {
    raw = (config as any).privacyMasking
      ? {
          enabled: true,
          preset: "custom",
          rules: ["api_key", "secret", "email", "phone"],
        }
      : { enabled: false, preset: "basic", rules: [] };
  }
  if (
    raw === undefined &&
    (config as any).privacyMasking === undefined &&
    typeof (config as any).enabled === "boolean" &&
    (typeof (config as any).preset === "string" ||
      Array.isArray((config as any).rules))
  ) {
    raw = config;
  }
  if (raw === undefined) raw = { enabled: false, preset: "basic" };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new PrivacyConfigError("privacy config block must be an object");
  }
  if (raw.preset !== undefined && !isPreset(raw.preset)) {
    throw new PrivacyConfigError(
      "privacy preset must be basic, standard or custom",
    );
  }
  if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") {
    throw new PrivacyConfigError("privacy enabled must be a boolean");
  }
  if (raw.rules !== undefined && !Array.isArray(raw.rules)) {
    throw new PrivacyConfigError("privacy rules must be an array");
  }
  for (const field of ["allowToolRestore", "allowFileKeyStore"] as const) {
    if (raw[field] !== undefined && typeof raw[field] !== "boolean") {
      throw new PrivacyConfigError(`privacy ${field} must be a boolean`);
    }
  }
  for (const field of ["keyStorePath", "keyStoreId"] as const) {
    if (
      raw[field] !== undefined &&
      (typeof raw[field] !== "string" || raw[field].length === 0)
    ) {
      throw new PrivacyConfigError(
        `privacy ${field} must be a non-empty string`,
      );
    }
  }
  if (
    raw.maxValueBytes !== undefined &&
    typeof raw.maxValueBytes !== "number"
  ) {
    throw new PrivacyConfigError("privacy maxValueBytes must be a number");
  }
  const preset: PrivacyPreset = isPreset(raw.preset)
    ? raw.preset
    : Array.isArray(raw.rules)
      ? "custom"
      : "basic";
  const policy: ResolvedPrivacyPolicy = {
    enabled: raw.enabled === true,
    preset,
    rules: normalizeRules(raw, preset),
    customKeywords: normalizeTermList(raw.customKeywords, "customKeywords", 64),
    whitelist: normalizeTermList(raw.whitelist, "whitelist", 128),
    allowToolRestore: raw.allowToolRestore !== false,
    allowFileKeyStore: raw.allowFileKeyStore === true,
    keyStorePath:
      typeof raw.keyStorePath === "string" ? raw.keyStorePath : undefined,
    keyStoreId:
      typeof raw.keyStoreId === "string" && raw.keyStoreId
        ? raw.keyStoreId
        : "default",
    keyring: raw.keyring,
    maxValueBytes:
      typeof raw.maxValueBytes === "number"
        ? raw.maxValueBytes
        : MAX_VALUE_LIMIT,
  };
  validatePolicy(policy);
  return policy;
}

function coercePolicy(policy: any): ResolvedPrivacyPolicy {
  if (
    policy &&
    typeof policy === "object" &&
    "privacy" in policy &&
    !("enabled" in policy)
  ) {
    return resolvePolicy(policy);
  }
  if (policy && typeof policy === "object" && !Array.isArray(policy)) {
    if (policy.preset !== undefined && !isPreset(policy.preset)) {
      throw new PrivacyConfigError(
        "privacy preset must be basic, standard or custom",
      );
    }
    const normalized: ResolvedPrivacyPolicy = {
      enabled: policy.enabled === true,
      preset: isPreset(policy.preset) ? policy.preset : "basic",
      rules: normalizeRules(
        policy,
        isPreset(policy.preset) ? policy.preset : "basic",
      ),
      customKeywords: normalizeTermList(
        policy.customKeywords,
        "customKeywords",
        64,
      ),
      whitelist: normalizeTermList(policy.whitelist, "whitelist", 128),
      allowToolRestore: policy.allowToolRestore !== false,
      allowFileKeyStore: policy.allowFileKeyStore === true,
      keyStorePath:
        typeof policy.keyStorePath === "string"
          ? policy.keyStorePath
          : undefined,
      keyStoreId:
        typeof policy.keyStoreId === "string" && policy.keyStoreId
          ? policy.keyStoreId
          : "default",
      keyring: policy.keyring,
      maxValueBytes:
        typeof policy.maxValueBytes === "number"
          ? policy.maxValueBytes
          : MAX_VALUE_LIMIT,
    };
    validatePolicy(normalized);
    return normalized;
  }
  throw new PrivacyConfigError("privacy policy must be an object");
}

export async function createPrivacySession(
  policy: any,
  scope: string,
  preview = false,
): Promise<PrivacySession> {
  const resolved = coercePolicy(policy);
  assertScope(scope);
  if (!resolved.enabled) {
    return new PrivacySessionImpl(
      resolved,
      scope,
      PrivacyKeyring.generate(1),
      preview,
    );
  }
  assertSivSupport();
  const keyring = preview
    ? PrivacyKeyring.generate(1)
    : await keyringForPolicyAsync(resolved);
  return new PrivacySessionImpl(resolved, scope, keyring, preview);
}
