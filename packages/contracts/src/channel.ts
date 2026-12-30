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
