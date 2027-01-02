import type { CanonicalEvent, CanonicalRequest } from "./ir.ts";
import type { ModelDescriptor } from "./model.ts";
import type { ProfilePreset, ToolPolicyKind } from "./profile.ts";

export type CheckinMode = "none" | "auto" | "desktop_launch_only";

export interface CycleQuotaWindow {
  label: string;
  usedPct: number;
  resetText: string;
  resetAtMs?: number;
}

export type ChannelQuota =
  | { type: "cycle"; windows: CycleQuotaWindow[] }
  | { type: "points"; used: number | null; total: number | null; remaining: number; unit: string; resetText?: string }
  | { type: "usage_only"; label: string; detail: string };

export function computeQuotaScore(quota: ChannelQuota | null): number {
  if (!quota || quota.type === "usage_only") return 0.5;
  if (quota.type === "points") {
    if (!Number.isFinite(quota.remaining)) return 0.5;
    if (quota.total === null || !Number.isFinite(quota.total) || quota.total <= 0) {
      return quota.remaining > 0 ? 0.65 : 0;
    }
    const used = quota.used != null && Number.isFinite(quota.used)
      ? quota.used
      : Math.max(0, quota.total - quota.remaining);
    if (used >= quota.total || quota.remaining <= 0) return 0;
    const score = Math.min(quota.total, quota.remaining) / quota.total;
    return Number.isFinite(score) ? Number(score.toFixed(3)) : 0.5;
  }
  if (!Array.isArray(quota.windows) || quota.windows.length === 0) return 0.5;
  const pcts = quota.windows.map((w) => Number(w?.usedPct)).filter(Number.isFinite);
  if (pcts.length === 0) return 0.5;
  const maxUsed = Math.max(...pcts);
  if (maxUsed >= 100) return 0;
  return Number((Math.max(0, 100 - maxUsed) / 100).toFixed(3));
}

export interface ChannelDescriptor {
  id: string;
  catalogId: string;
  name: string;
  family: string;
  singleton: boolean;
  supportedPresets: ProfilePreset[];
  toolPolicies: ToolPolicyKind[];
  hostExec: boolean;
  nativeHttp: boolean;
  checkinMode: CheckinMode;
  filterSelfSkills: boolean;
  icon: string;
}

export interface AuthStatus {
  authenticated: boolean;
  accountLabel: string;
  expiresAt?: number;
}

export interface ProbeResult {
  ok: boolean;
  latencyMs: number;
  message?: string;
}

export interface CheckinOutcome {
  status:
    | "available"
    | "claimed"
    | "already_running_desktop"
    | "desktop_started"
    | "unverified"
    | "failed";
  final: boolean;
  earnedPoints?: number;
  pointsBalance?: number;
  detail?: Record<string, unknown>;
}

export interface ResolvedBackendRequest {
  request: CanonicalRequest;
  actualModel: string;
  resolvedEffortWord: string | null;
  preset: ProfilePreset;
  effortFieldPath?: string;
  signal: AbortSignal;
}

export interface Backend {
  readonly descriptor: ChannelDescriptor;
  execute(req: ResolvedBackendRequest): AsyncIterable<CanonicalEvent>;
}

export interface BackendAdmin {
  probe(signal?: AbortSignal): Promise<ProbeResult>;
  getAuthStatus(): Promise<AuthStatus>;
  getQuota(): Promise<ChannelQuota>;
  listCatalogModels(signal?: AbortSignal): Promise<ModelDescriptor[]>;
  invalidateCatalogCache?(): void;
  runCheckin?(opts: {
    day: string;
    action: "status" | "claim";
    confirmDesktopLaunch?: boolean;
    silentAutoClose?: boolean;
  }): Promise<CheckinOutcome>;
  getExtraStatus?(): Promise<Record<string, unknown>>;
  runAction?(action: string, params?: Record<string, unknown>): Promise<Record<string, unknown>>;
  close?(): Promise<void> | void;
}

export interface ChannelRegistryReader {
  list(): Backend[];
  get(id: string): Backend | undefined;
  getAdmin(id: string): BackendAdmin | undefined;
}

export interface SecretStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
  has(key: string): Promise<boolean>;
  healthCheck(): Promise<boolean>;
}
