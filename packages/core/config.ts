import { readFile, writeFile, rename, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { fail } from "./protocol.ts";
export const VALID_ADAPTERS = [
  "codex-client",
  "antigravity-client",
  "phanthy-client",
  "workbuddy-client",
  "trae-client",
  "qoder-client",
  "minimax-client",
  "lobsterai-client",
  "doubao-client",
] as const;
export const VALID_EFFORTS = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
] as const;
export const VALID_ROUTING_STRATEGIES = ["smart", "ordered"] as const;
export type RoutingStrategy = (typeof VALID_ROUTING_STRATEGIES)[number];
export const VALID_STICKY_MODES = ["auto", "session", "turn", "off"] as const;
export type StickyMode = (typeof VALID_STICKY_MODES)[number];
export type ProviderConfig = {
  name: string;
  baseUrl: string;
  enabled: boolean;
  apiKeyEnv?: string;
  defaultModel?: string;
  models?: string[];
};
export type ClientOverrideEntry = {
  path?: string;
};
export type RouteStage = {
  adapter: string;
  model: string;
  effort?: (typeof VALID_EFFORTS)[number];
};
export type AliasLimits = {
  context: number;
  output: number;
};
export const DEFAULT_MODEL_LIMITS: AliasLimits = {
  context: 524288,
  output: 65536,
};
export function isOpenAIProviderAdapter(adapter: string): boolean {
  return typeof adapter === "string" && adapter.startsWith("openai:");
}
export function providerIdFromAdapter(adapter: string): string | null {
  if (!isOpenAIProviderAdapter(adapter)) return null;
  const id = adapter.slice("openai:".length);
  return /^[a-z0-9][a-z0-9_-]{0,47}$/.test(id) ? id : null;
}
export function isValidAdapter(
  adapter: unknown,
  providers?: Record<string, ProviderConfig>,
): adapter is string {
  if (typeof adapter !== "string") return false;
  if ((VALID_ADAPTERS as readonly string[]).includes(adapter)) return true;
  const pid = providerIdFromAdapter(adapter);
  return Boolean(pid && providers && Object.hasOwn(providers, pid));
}
export function validateConfig(config: any) {
  if (
    !config ||
    typeof config !== "object" ||
    !config.aliases ||
    typeof config.aliases !== "object" ||
    Array.isArray(config.aliases) ||
    !Number.isInteger(config.port) ||
    config.port < 1 ||
    config.port > 65535
  )
    fail("invalid_config", "Invalid gateway configuration");
  if (
    config.parameterPolicy !== undefined &&
    !["strict", "compatible"].includes(config.parameterPolicy)
  )
    fail("invalid_config", "parameterPolicy must be strict or compatible");
  if (Object.keys(config.aliases).length > 128)
    fail("invalid_config", "At most 128 aliases");
  if (
    config.host !== undefined &&
    !["127.0.0.1", "0.0.0.0", "::1"].includes(config.host)
  )
    fail("invalid_config", "host must be loopback or 0.0.0.0");
  if (config.clients !== undefined) {
    if (
      !config.clients ||
      typeof config.clients !== "object" ||
      Array.isArray(config.clients)
    )
      fail("invalid_config", "clients must be an object");
    for (const [cid, entry] of Object.entries(config.clients) as [
      string,
      any,
    ][]) {
      if (
        !(VALID_ADAPTERS as readonly string[]).includes(cid) ||
        !entry ||
        typeof entry !== "object" ||
        Array.isArray(entry)
      )
        fail("invalid_config", "Invalid client override entry");
      if (
        entry.path !== undefined &&
        (typeof entry.path !== "string" || entry.path.length > 512)
      )
        fail("invalid_config", "Invalid client override path");
    }
  }
  const providers: Record<string, ProviderConfig> | undefined =
    config.providers;
  if (providers !== undefined) {
    if (!providers || typeof providers !== "object" || Array.isArray(providers))
      fail("invalid_config", "providers must be an object");
    if (Object.keys(providers).length > 32)
      fail("invalid_config", "At most 32 OpenAI-compatible providers");
    for (const [pid, p] of Object.entries(providers) as [string, any][]) {
      if (
        !/^[a-z0-9][a-z0-9_-]{0,47}$/.test(pid) ||
        !p ||
        typeof p !== "object" ||
        Array.isArray(p)
      )
        fail("invalid_config", "Invalid provider entry");
      if (p.apiKey !== undefined)
        fail(
          "invalid_config",
          "Plaintext apiKey cannot be stored in config; use apiKeyEnv",
        );
      if (
        typeof p.name !== "string" ||
        !p.name.trim() ||
        p.name.length > 80 ||
        typeof p.enabled !== "boolean" ||
        typeof p.baseUrl !== "string" ||
        p.baseUrl.length > 512
      )
        fail("invalid_config", "Invalid provider name, enabled, or baseUrl");
      try {
        const parsed = new URL(p.baseUrl);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
          fail("invalid_config", "Provider baseUrl must use http or https");
      } catch {
        fail("invalid_config", "Provider baseUrl must be a valid URL");
      }
      if (
        p.apiKeyEnv !== undefined &&
        p.apiKeyEnv !== "" &&
        (typeof p.apiKeyEnv !== "string" ||
          !/^[A-Z0-9_]{2,80}$/.test(p.apiKeyEnv))
      )
        fail("invalid_config", "Invalid provider apiKeyEnv");
      if (
        p.defaultModel !== undefined &&
        (typeof p.defaultModel !== "string" || p.defaultModel.length > 180)
      )
        fail("invalid_config", "Invalid provider defaultModel");
      if (p.models !== undefined) {
        if (
          !Array.isArray(p.models) ||
          p.models.length > 200 ||
          p.models.some(
            (m: any) => typeof m !== "string" || !m.trim() || m.length > 180,
          )
        )
          fail("invalid_config", "Invalid provider models list");
      }
    }
  }
  for (const [alias, r] of Object.entries(config.aliases) as [string, any][]) {
    if (
      !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/.test(alias) ||
      !r ||
      typeof r.enabled !== "boolean" ||
      !isValidAdapter(r.adapter, providers)
    )
      fail("invalid_config", "Invalid model alias or backend");
    if (
      r.enabled &&
      (typeof r.model !== "string" || !r.model.trim() || r.model.length > 180)
    )
      fail("invalid_config", "Enabled aliases require an explicit model ID");
    if (r.capabilities !== undefined) {
      if (
        !r.capabilities ||
        typeof r.capabilities !== "object" ||
        Object.entries(r.capabilities).some(
          ([k, v]) =>
            !["images", "tools", "reasoning"].includes(k) ||
            typeof v !== "boolean",
        )
      )
        fail("invalid_config", "Invalid capabilities");
    }
    if (
      r.effort !== undefined &&
      !(VALID_EFFORTS as readonly string[]).includes(r.effort)
    )
      fail("invalid_config", "Invalid reasoning effort");
    if (
      r.fallbackEnabled !== undefined &&
      typeof r.fallbackEnabled !== "boolean"
    )
      fail("invalid_config", "fallbackEnabled must be a boolean");
    if (
      r.routingStrategy !== undefined &&
      !(VALID_ROUTING_STRATEGIES as readonly string[]).includes(
        r.routingStrategy,
      )
    )
      fail("invalid_config", "routingStrategy must be smart or ordered");
    if (
      r.stickyMode !== undefined &&
      !(VALID_STICKY_MODES as readonly string[]).includes(r.stickyMode)
    )
      fail("invalid_config", "stickyMode must be auto, session, turn, or off");
    if (r.stages !== undefined) {
      if (
        !Array.isArray(r.stages) ||
        r.stages.length < 1 ||
        r.stages.length > 12
      )
        fail("invalid_config", "stages must contain 1 to 12 routing stages");
      for (const st of r.stages) {
        if (
          !st ||
          typeof st !== "object" ||
          !isValidAdapter(st.adapter, providers) ||
          typeof st.model !== "string" ||
          !st.model.trim() ||
          st.model.length > 180
        )
          fail("invalid_config", "Invalid routing stage adapter or model");
        if (
          st.effort !== undefined &&
          !(VALID_EFFORTS as readonly string[]).includes(st.effort)
        )
          fail("invalid_config", "Invalid routing stage reasoning effort");
      }
      if (r.fallbackEnabled) {
        r.adapter = r.stages[0].adapter;
        r.model = r.stages[0].model;
        if (r.stages[0].effort !== undefined) r.effort = r.stages[0].effort;
        else delete r.effort;
      }
    }
    if (r.limits !== undefined) {
      if (
        !r.limits ||
        typeof r.limits !== "object" ||
        Array.isArray(r.limits) ||
        Object.keys(r.limits).some((k) => k !== "context" && k !== "output") ||
        !Number.isSafeInteger(r.limits.context) ||
        r.limits.context < 1024 ||
        r.limits.context > 10_000_000 ||
        !Number.isSafeInteger(r.limits.output) ||
        r.limits.output < 0 ||
        r.limits.output > 1_000_000
      )
        fail(
          "invalid_config",
          "Model limits require integer context (1024..10000000) and output (0..1000000)",
        );
    }
  }
  if (
    config.streamToolReasoning !== undefined &&
    typeof config.streamToolReasoning !== "boolean"
  )
    fail("invalid_config", "streamToolReasoning must be a boolean");
  if (
    config.privacyMasking !== undefined &&
    typeof config.privacyMasking !== "boolean"
  )
    fail("invalid_config", "privacyMasking must be a boolean");
  if (
    config.maxConcurrency !== undefined &&
    config.maxConcurrency !== null &&
    (!Number.isSafeInteger(config.maxConcurrency) || config.maxConcurrency < 1)
  )
    fail(
      "invalid_config",
      "maxConcurrency must be null (unlimited) or a positive integer",
    );
  return structuredClone(config);
}
export class ConfigStore {
  value: any;
  revision = 1;
  path?: string;
  busy = false;
  constructor(config: any, path?: string) {
    this.value = validateConfig(config);
    this.path = path;
  }
  snapshot() {
    return { revision: this.revision, config: structuredClone(this.value) };
  }
  private async commit(nextRaw: any, expectedRevision: number) {
    if (this.busy || expectedRevision !== this.revision)
      fail("config_conflict", "Configuration changed; reload before saving");
    this.busy = true;
    try {
      const next = validateConfig(nextRaw);
      if (this.path) {
        const temp = this.path + "." + randomUUID() + ".tmp";
        try {
          await writeFile(temp, JSON.stringify(next, null, 2) + "\n", {
            mode: 0o600,
            flag: "wx",
          });
          await rename(temp, this.path);
        } finally {
          await unlink(temp).catch(() => {});
        }
      }
      this.value = next;
      this.revision++;
      return this.snapshot();
    } finally {
      this.busy = false;
    }
  }
  async update(aliases: any, expectedRevision: number) {
    return this.commit({ ...this.value, aliases }, expectedRevision);
  }
  async updateClients(clients: any, expectedRevision: number) {
    return this.commit({ ...this.value, clients }, expectedRevision);
  }
  async updateProviders(providers: any, expectedRevision: number) {
    return this.commit({ ...this.value, providers }, expectedRevision);
  }
  async updateHost(host: "127.0.0.1" | "0.0.0.0" | "::1", expectedRevision: number) {
    return this.commit({ ...this.value, host }, expectedRevision);
  }
  async updatePrivacyMasking(privacyMasking: boolean, expectedRevision: number) {
    return this.commit({ ...this.value, privacyMasking }, expectedRevision);
  }
}
