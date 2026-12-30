import type { RouteEffortTarget } from "./model.ts";

export type ProfilePreset = "raw" | "enhanced" | "host";
export type ToolPolicyKind = "nativeHttp" | "hostExec" | "envelope";
export type EnhancedStyle = "coexist" | "compose";
export type SessionMode = "stateless" | "reuse" | "cacheAffinity" | "hostBinding";
export type SchedulingStrategy = "smart" | "order";

export interface Profile {
  id: string;
  name: string;
  preset: ProfilePreset;
  enhancedStyle: EnhancedStyle;
  unmatchedPolicy: "preserve";
  allowEnvelope: boolean;
  sessionMode: SessionMode;
  mirrorTranscript: boolean;
  preprocess: boolean;
}

export interface RouteTarget {
  channelId: string;
  model: string;
  /** Option B: every candidate explicitly binds its target effort (no "default"). */
  effort: RouteEffortTarget;
}

export interface RouteAlias {
  id: string;
  name: string;
  strategy: SchedulingStrategy;
  toolPolicy: ProfilePreset;
  targets: RouteTarget[];
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
}
