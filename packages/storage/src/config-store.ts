import type { DatabaseSync } from "node:sqlite";
import {
  CortexError,
  defaultPrivacySettings,
  type EffortMapping,
  type EffortMode,
  type PrivacySettings,
  type ProfilePreset,
  type RouteAlias,
  type RouteTarget,
  type SchedulingStrategy,
} from "@cortex/contracts";

export interface ChannelSettingRow {
  channelId: string;
  enabled: boolean;
  autoCheckin: boolean;
  updatedAt: number;
}

export interface ModelOverrideRow {
  backendId: string;
  modelId: string;
  contextTokens: number | null;
  maxOutputTokens: number | null;
  effortMapping: {
    mode?: EffortMode;
    nativeWords?: string[];
    cells?: EffortMapping;
  } | null;
  updatedAt: number;
}

export interface OpenAIInstanceRow {
  id: string;
  name: string;
  baseUrl: string;
  keyRef: string | null;
  effortFieldPath: string;
  defaultContextTokens: number | null;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface CheckinScheduleSettings {
  time: string;
  randomWindowMinutes: number;
  timezone: string;
  autoOnStartup: boolean;
}

export interface CheckinDailyPlan {
  day: string;
  scheduledAtMs: number;
  fired: boolean;
}

export interface CheckinChannelPlan {
  day: string;
  scheduledAtMs: number;
  fired: boolean;
}

export interface SandboxSettings {
  mode: "workspace-write" | "read-only";
  networkAccess: boolean;
}

export interface ClientSyncPref {
  syncedRoutes?: string[];
  primaryRoute?: string;
  fastRoute?: string;
  setAsDefault?: boolean;
  keyId?: string;
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export class ConfigStore {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  // ---- Generic app_settings ----
  getSetting<T>(key: string, fallback: T): T {
    const row = this.db
      .prepare("SELECT value_json FROM app_settings WHERE key = ?")
      .get(key) as { value_json: string } | undefined;
    if (!row) return fallback;
    try {
      return JSON.parse(row.value_json) as T;
    } catch {
      return fallback;
    }
  }

  setSetting(key: string, value: unknown): void {
    this.db
      .prepare(
        `INSERT INTO app_settings (key, value_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      )
      .run(key, JSON.stringify(value), Date.now());
  }

  getPrivacySettings(): PrivacySettings {
    return this.getSetting<PrivacySettings>("privacy", defaultPrivacySettings());
  }

  setPrivacySettings(settings: PrivacySettings): void {
    this.setSetting("privacy", settings);
  }

  getCheckinSchedule(): CheckinScheduleSettings {
    return this.getSetting<CheckinScheduleSettings>("checkin_schedule", {
      time: "10:00",
      randomWindowMinutes: 30,
      timezone: "Asia/Shanghai",
      autoOnStartup: true,
    });
  }

  setCheckinSchedule(schedule: CheckinScheduleSettings): void {
    this.setSetting("checkin_schedule", schedule);
  }

  getCheckinDailyPlan(): CheckinDailyPlan | null {
    return this.getSetting<CheckinDailyPlan | null>("checkin_daily_plan", null);
  }

  setCheckinDailyPlan(plan: CheckinDailyPlan): void {
    this.setSetting("checkin_daily_plan", plan);
  }

  getCheckinChannelPlans(): Record<string, CheckinChannelPlan> {
    return this.getSetting<Record<string, CheckinChannelPlan>>("checkin_channel_plans", {});
  }

  getCheckinChannelPlan(channelId: string): CheckinChannelPlan | null {
    const all = this.getCheckinChannelPlans();
    return all[channelId] ?? null;
  }

  setCheckinChannelPlan(channelId: string, plan: CheckinChannelPlan): void {
    const all = this.getCheckinChannelPlans();
    all[channelId] = plan;
    this.setSetting("checkin_channel_plans", all);
  }

  deleteCheckinChannelPlan(channelId: string): void {
    const all = this.getCheckinChannelPlans();
    if (!(channelId in all)) return;
    delete all[channelId];
    this.setSetting("checkin_channel_plans", all);
  }

  getSandboxSettings(): SandboxSettings {
    return this.getSetting<SandboxSettings>("sandbox", {
      mode: "workspace-write",
      networkAccess: false,
    });
  }

  setSandboxSettings(s: SandboxSettings): void {
    this.setSetting("sandbox", s);
  }

  getListenAddress(): string {
    return this.getSetting<string>("listen_address", "127.0.0.1:3425");
  }

  setListenAddress(addr: string): void {
    this.setSetting("listen_address", addr);
  }

  getClientPrefs(): Record<string, ClientSyncPref> {
    return this.getSetting<Record<string, ClientSyncPref>>("client_prefs", {});
  }

  setClientPref(clientId: string, pref: ClientSyncPref): void {
    const all = this.getClientPrefs();
    all[clientId] = { ...all[clientId], ...pref };
    this.setSetting("client_prefs", all);
  }

  // ---- channel_settings (row existence = added channel) ----
  listAddedChannels(): ChannelSettingRow[] {
    const rows = this.db
      .prepare("SELECT channel_id, enabled, auto_checkin, updated_at FROM channel_settings ORDER BY updated_at ASC")
      .all() as Array<{
      channel_id: string;
      enabled: number;
      auto_checkin: number;
      updated_at: number;
    }>;
    return rows.map((r) => ({
      channelId: r.channel_id,
      enabled: r.enabled === 1,
      autoCheckin: r.auto_checkin === 1,
      updatedAt: r.updated_at,
    }));
  }

  getChannelSetting(channelId: string): ChannelSettingRow | null {
    const r = this.db
      .prepare("SELECT channel_id, enabled, auto_checkin, updated_at FROM channel_settings WHERE channel_id = ?")
      .get(channelId) as
      | { channel_id: string; enabled: number; auto_checkin: number; updated_at: number }
      | undefined;
    if (!r) return null;
    return {
      channelId: r.channel_id,
      enabled: r.enabled === 1,
      autoCheckin: r.auto_checkin === 1,
      updatedAt: r.updated_at,
    };
  }

  upsertChannelSetting(channelId: string, patch: { enabled?: boolean; autoCheckin?: boolean }): void {
    const existing = this.getChannelSetting(channelId);
    const enabled = patch.enabled ?? existing?.enabled ?? true;
    const autoCheckin = patch.autoCheckin ?? existing?.autoCheckin ?? false;
    this.db
      .prepare(
        `INSERT INTO channel_settings (channel_id, enabled, auto_checkin, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(channel_id) DO UPDATE SET enabled = excluded.enabled, auto_checkin = excluded.auto_checkin, updated_at = excluded.updated_at`,
      )
      .run(channelId, enabled ? 1 : 0, autoCheckin ? 1 : 0, Date.now());
  }

  removeChannelSetting(channelId: string): void {
    this.db.prepare("DELETE FROM channel_settings WHERE channel_id = ?").run(channelId);
  }

  // ---- openai_instances ----
  listOpenAIInstances(): OpenAIInstanceRow[] {
    const rows = this.db
      .prepare(
        "SELECT id, name, base_url, key_ref, effort_field_path, default_context_tokens, enabled, created_at, updated_at FROM openai_instances ORDER BY created_at ASC",
      )
      .all() as Array<{
      id: string;
      name: string;
      base_url: string;
      key_ref: string | null;
      effort_field_path: string;
      default_context_tokens: number | null;
      enabled: number;
      created_at: number;
      updated_at: number;
    }>;
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      baseUrl: r.base_url,
      keyRef: r.key_ref,
      effortFieldPath: r.effort_field_path,
      defaultContextTokens: r.default_context_tokens,
      enabled: r.enabled === 1,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  upsertOpenAIInstance(input: {
    id: string;
    name: string;
    baseUrl: string;
    keyRef?: string | null;
    effortFieldPath?: string;
    defaultContextTokens?: number | null;
    enabled?: boolean;
  }): void {
    const now = Date.now();
    const existing =
      input.keyRef === undefined
        ? (this.db
            .prepare("SELECT key_ref FROM openai_instances WHERE id = ?")
            .get(input.id) as { key_ref: string | null } | undefined)
        : undefined;
    const effectiveKeyRef = input.keyRef === undefined ? (existing?.key_ref ?? null) : input.keyRef;
    this.db
      .prepare(
        `INSERT INTO openai_instances (id, name, base_url, key_ref, effort_field_path, default_context_tokens, enabled, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           base_url = excluded.base_url,
           key_ref = excluded.key_ref,
           effort_field_path = excluded.effort_field_path,
           default_context_tokens = excluded.default_context_tokens,
           enabled = excluded.enabled,
           updated_at = excluded.updated_at`,
      )
      .run(
        input.id,
        input.name,
        input.baseUrl,
        effectiveKeyRef,
        input.effortFieldPath ?? "reasoning_effort",
        input.defaultContextTokens ?? null,
        input.enabled === false ? 0 : 1,
        now,
        now,
      );
  }

  deleteOpenAIInstance(id: string): void {
    this.db.prepare("DELETE FROM openai_instances WHERE id = ?").run(id);
  }

  // ---- model_overrides (row existence = added model) ----
  listModelOverrides(backendId?: string): ModelOverrideRow[] {
    const rows = (
      backendId
        ? this.db
            .prepare(
              "SELECT backend_id, model_id, context_tokens, max_output_tokens, effort_mapping_json, updated_at FROM model_overrides WHERE backend_id = ? ORDER BY updated_at DESC",
            )
            .all(backendId)
        : this.db
            .prepare(
              "SELECT backend_id, model_id, context_tokens, max_output_tokens, effort_mapping_json, updated_at FROM model_overrides ORDER BY updated_at DESC",
            )
            .all()
    ) as Array<{
      backend_id: string;
      model_id: string;
      context_tokens: number | null;
      max_output_tokens: number | null;
      effort_mapping_json: string | null;
      updated_at: number;
    }>;

    return rows.map((r) => ({
      backendId: r.backend_id,
      modelId: r.model_id,
      contextTokens: r.context_tokens,
      maxOutputTokens: r.max_output_tokens,
      effortMapping: safeJsonParse<ModelOverrideRow["effortMapping"]>(r.effort_mapping_json, null),
      updatedAt: r.updated_at,
    }));
  }

  getModelOverride(backendId: string, modelId: string): ModelOverrideRow | null {
    const r = this.db
      .prepare(
        "SELECT backend_id, model_id, context_tokens, max_output_tokens, effort_mapping_json, updated_at FROM model_overrides WHERE backend_id = ? AND model_id = ?",
      )
      .get(backendId, modelId) as
      | {
          backend_id: string;
          model_id: string;
          context_tokens: number | null;
          max_output_tokens: number | null;
          effort_mapping_json: string | null;
          updated_at: number;
        }
      | undefined;
    if (!r) return null;
    return {
      backendId: r.backend_id,
      modelId: r.model_id,
      contextTokens: r.context_tokens,
      maxOutputTokens: r.max_output_tokens,
      effortMapping: safeJsonParse<ModelOverrideRow["effortMapping"]>(r.effort_mapping_json, null),
      updatedAt: r.updated_at,
    };
  }

  upsertModelOverride(input: {
    backendId: string;
    modelId: string;
    contextTokens?: number | null;
    maxOutputTokens?: number | null;
    effortMapping?: { mode?: EffortMode; nativeWords?: string[]; cells?: EffortMapping } | null;
  }): void {
    const mappingJson =
      input.effortMapping === undefined || input.effortMapping === null
        ? null
        : JSON.stringify(input.effortMapping);
    this.db
      .prepare(
        `INSERT INTO model_overrides (backend_id, model_id, context_tokens, max_output_tokens, effort_mapping_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(backend_id, model_id) DO UPDATE SET
           context_tokens = excluded.context_tokens,
           max_output_tokens = excluded.max_output_tokens,
           effort_mapping_json = excluded.effort_mapping_json,
           updated_at = excluded.updated_at`,
      )
      .run(
        input.backendId,
        input.modelId,
        input.contextTokens ?? null,
        input.maxOutputTokens ?? null,
        mappingJson,
        Date.now(),
      );
  }

  /** Resets effort mapping to NULL while keeping the row (model stays added). */
  resetModelEffortMapping(backendId: string, modelId: string): void {
    this.db
      .prepare(
        "UPDATE model_overrides SET effort_mapping_json = NULL, updated_at = ? WHERE backend_id = ? AND model_id = ?",
      )
      .run(Date.now(), backendId, modelId);
  }

  deleteModelOverride(backendId: string, modelId: string): void {
    this.db
      .prepare("DELETE FROM model_overrides WHERE backend_id = ? AND model_id = ?")
      .run(backendId, modelId);
  }

  deleteModelOverridesByBackend(backendId: string): void {
    this.db.prepare("DELETE FROM model_overrides WHERE backend_id = ?").run(backendId);
  }

  // ---- route_aliases + 1:1 profiles ----
  listRoutes(): RouteAlias[] {
    const rows = this.db
      .prepare(
        `SELECT r.alias, r.pool_json, r.enabled, r.created_at, r.updated_at, p.preset
         FROM route_aliases r
         JOIN profiles p ON p.id = r.profile_id
         ORDER BY r.created_at ASC`,
      )
      .all() as Array<{
      alias: string;
      pool_json: string;
      enabled: number;
      created_at: number;
      updated_at: number;
      preset: ProfilePreset;
    }>;

    return rows.map((r) => {
      const parsed = safeJsonParse<{
        strategy?: SchedulingStrategy;
        targets: RouteTarget[];
      }>(r.pool_json, { strategy: "smart", targets: [] });
      return {
        id: `route:${r.alias}`,
        name: r.alias,
        strategy: parsed.strategy === "order" ? "order" : "smart",
        toolPolicy: r.preset,
        targets: Array.isArray(parsed.targets) ? parsed.targets : [],
        enabled: r.enabled === 1,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      };
    });
  }

  getRoute(aliasOrId: string): RouteAlias | null {
    const alias = aliasOrId.startsWith("route:") ? aliasOrId.slice("route:".length) : aliasOrId;
    const r = this.db
      .prepare(
        `SELECT r.alias, r.pool_json, r.enabled, r.created_at, r.updated_at, p.preset
         FROM route_aliases r
         JOIN profiles p ON p.id = r.profile_id
         WHERE r.alias = ?`,
      )
      .get(alias) as
      | {
          alias: string;
          pool_json: string;
          enabled: number;
          created_at: number;
          updated_at: number;
          preset: ProfilePreset;
        }
      | undefined;
    if (!r) return null;
    const parsed = safeJsonParse<{
      strategy?: SchedulingStrategy;
      targets: RouteTarget[];
    }>(r.pool_json, { strategy: "smart", targets: [] });
    return {
      id: `route:${r.alias}`,
      name: r.alias,
      strategy: parsed.strategy === "order" ? "order" : "smart",
      toolPolicy: r.preset,
      targets: Array.isArray(parsed.targets) ? parsed.targets : [],
      enabled: r.enabled === 1,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  saveRoute(input: {
    previousAlias?: string;
    name: string;
    strategy: SchedulingStrategy;
    toolPolicy: ProfilePreset;
    targets: RouteTarget[];
    enabled?: boolean;
  }): RouteAlias {
    const alias = input.name.trim();
    if (!alias) {
      throw new CortexError("invalid_request", "路由名称不能为空");
    }
    if (alias.startsWith("route:")) {
      throw new CortexError("invalid_request", "路由名称不能以 route: 开头");
    }
    const profileId = `route:${alias}`;
    const now = Date.now();
    const profileJson = JSON.stringify({
      preset: input.toolPolicy,
      enhancedStyle: "coexist",
      unmatchedPolicy: "preserve",
      allowEnvelope: input.toolPolicy === "enhanced",
      sessionMode: input.toolPolicy === "host" ? "hostBinding" : "reuse",
    });
    const poolJson = JSON.stringify({
      strategy: input.strategy === "order" ? "order" : "smart",
      targets: input.targets,
    });

    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const normalizedPrev = input.previousAlias
        ? input.previousAlias.startsWith("route:")
          ? input.previousAlias.slice("route:".length)
          : input.previousAlias
        : undefined;
      if (normalizedPrev && normalizedPrev !== alias) {
        const collision = this.db
          .prepare("SELECT 1 FROM route_aliases WHERE alias = ?")
          .get(alias);
        if (collision) {
          throw new CortexError("invalid_request", `目标路由名称已存在: ${alias}`, {
            httpStatus: 409,
          });
        }
        this.db.prepare("DELETE FROM route_aliases WHERE alias = ?").run(normalizedPrev);
        this.db.prepare("DELETE FROM profiles WHERE id = ?").run(`route:${normalizedPrev}`);
      }
      this.db
        .prepare(
          `INSERT INTO profiles (id, name, preset, profile_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET name = excluded.name, preset = excluded.preset, profile_json = excluded.profile_json, updated_at = excluded.updated_at`,
        )
        .run(profileId, alias, input.toolPolicy, profileJson, now, now);

      this.db
        .prepare(
          `INSERT INTO route_aliases (alias, profile_id, pool_json, advertised_context, enabled, created_at, updated_at)
           VALUES (?, ?, ?, NULL, ?, ?, ?)
           ON CONFLICT(alias) DO UPDATE SET profile_id = excluded.profile_id, pool_json = excluded.pool_json, enabled = excluded.enabled, updated_at = excluded.updated_at`,
        )
        .run(alias, profileId, poolJson, input.enabled === false ? 0 : 1, now, now);
      this.db.exec("COMMIT;");
    } catch (err) {
      this.db.exec("ROLLBACK;");
      throw err;
    }

    return this.getRoute(alias)!;
  }

  deleteRoute(aliasOrId: string): void {
    const alias = aliasOrId.startsWith("route:") ? aliasOrId.slice("route:".length) : aliasOrId;
    this.db.exec("BEGIN;");
    try {
      const del = this.db.prepare("DELETE FROM route_aliases WHERE alias = ?").run(alias);
      this.db.prepare("DELETE FROM profiles WHERE id = ?").run(`route:${alias}`);
      // Also allow cleaning up any legacy ghost row whose literal alias started with "route:".
      if (del.changes === 0 && aliasOrId.startsWith("route:")) {
        this.db.prepare("DELETE FROM route_aliases WHERE alias = ?").run(aliasOrId);
        this.db.prepare("DELETE FROM profiles WHERE id = ?").run(`route:${aliasOrId}`);
      }
      this.db.exec("COMMIT;");
    } catch (err) {
      this.db.exec("ROLLBACK;");
      throw err;
    }
  }
}
