export type EffortGear = "low" | "medium" | "high" | "max";
export type RouteEffortTarget = EffortGear | "off";
export type EffortMode = "mapped" | "modelSuffix" | "fixed" | "none";

export const EFFORT_GEARS: readonly EffortGear[] = ["low", "medium", "high", "max"];
export const ROUTE_EFFORT_TARGETS: readonly RouteEffortTarget[] = [
  "low",
  "medium",
  "high",
  "max",
  "off",
];

export interface GearCell {
  value: string | null;
  exact: boolean;
}

export interface EffortMapping {
  low: GearCell;
  medium: GearCell;
  high: GearCell;
  max: GearCell;
  off: GearCell;
}

export interface ContextSpec {
  /** Real verified context window tokens; null means unknown (never fabricated). */
  contextTokens: number | null;
  maxOutputTokens: number | null;
  /** Optional inflated marketing context figure; never used for routing/broadcasting. */
  publishedContextTokens?: number | null;
  source: "catalog" | "manual" | "unknown";
}

export interface ModelDescriptor {
  id: string;
  backendId: string;
  context: ContextSpec;
  toolsHttp: boolean;
  /** True when the upstream catalog explicitly restricts this model to paid/member tiers. */
  paidOnly?: boolean;
  /** Short badge label such as "付费", "订阅", "Pro", "Ultra". */
  paidLabel?: string;
  /** Upstream access restriction hint when provided. */
  paidHint?: string;
  /** Upstream credit multiplier or free badge such as "免费", "x0.69", "x4.34". */
  creditBadge?: string;
  effort: {
    mode: EffortMode;
    nativeWords: string[];
    cells: EffortMapping;
  };
  source: "catalog" | "manual";
}

export interface AdvertisedModelLimits {
  context_window?: number;
  max_output_tokens?: number;
  reasoning: boolean;
  reasoning_efforts: EffortGear[];
}

export interface ModelCatalogReader {
  peekModel?(backendId: string, modelId: string): ModelDescriptor | null;
  getModel(backendId: string, modelId: string): Promise<ModelDescriptor | null>;
  listModels(backendId?: string): Promise<ModelDescriptor[]>;
}
