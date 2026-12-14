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

export type PrivacyPreset = "basic" | "standard" | "custom";

export type PrivacyChannel = "text" | "tool";

export const HIGH_RISK_RULES: ReadonlySet<PrivacyRule> = new Set<PrivacyRule>([
  "api_key",
  "secret",
]);

export const PRESET_RULES: Record<PrivacyPreset, PrivacyRule[]> = {
  basic: ["api_key", "secret"],
  standard: ["api_key", "secret", "email", "phone", "id"],
  custom: [],
};

export interface PrivacyPolicyInput {
  enabled: boolean;
  preset: PrivacyPreset;
  rules: string[];
  customKeywords?: string[];
  whitelist?: string[];
  allowToolRestore?: boolean;
  allowFileKeyStore?: boolean;
  keyStorePath?: string;
  keyStoreId?: string;
  keyring?: unknown;
  maxValueBytes?: number;
}

export interface ResolvedPrivacyPolicy {
  enabled: boolean;
  preset: PrivacyPreset;
  rules: PrivacyRule[];
  customKeywords: string[];
  whitelist: string[];
  allowToolRestore: boolean;
  allowFileKeyStore: boolean;
  keyStorePath?: string;
  keyStoreId: string;
  keyring?: unknown;
  maxValueBytes: number;
}

export interface PrivacySession {
  mask(text: string): string;
  maskLiteral?(value: string, type: PrivacyRule): string;
  restore(text: string, channel?: PrivacyChannel): string;
  delta(chunk: string, flush: boolean, channel: string): string;
  resetStreamState(): void;
  readonly counts: Record<string, number>;
}

export class PrivacyError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "PrivacyError";
    this.code = code;
  }
}

export class PrivacyConfigError extends PrivacyError {
  constructor(message: string) {
    super("privacy_invalid_config", message);
    this.name = "PrivacyConfigError";
  }
}

export class PrivacySecurityError extends PrivacyError {
  constructor(message: string) {
    super("privacy_security_block", message);
    this.name = "PrivacySecurityError";
  }
}

export class PrivacyLimitError extends PrivacyError {
  readonly dataType: string;
  readonly bytes: number;

  constructor(dataType: string, bytes: number) {
    super(
      "privacy_value_too_large",
      `privacy value of type ${dataType} is ${bytes} bytes, exceeding the configured limit`,
    );
    this.name = "PrivacyLimitError";
    this.dataType = dataType;
    this.bytes = bytes;
  }
}

export class PrivacyEngineError extends PrivacyError {
  constructor(message: string) {
    super("privacy_engine_unavailable", message);
    this.name = "PrivacyEngineError";
  }
}
