import {
  EFFORT_GEARS,
  SwrCache,
  type AdvertisedModelLimits,
  type ChannelRegistryReader,
  type EffortGear,
  type ModelCatalogReader,
  type ModelDescriptor,
  type RouteAlias,
} from "@cortex/contracts";
import type { ConfigStore, ModelOverrideRow } from "@cortex/storage";

/**
 * Computes conservative advertised limits for GET /v1/models and read-only route context badge.
 * - Context window: strict Math.min of known REAL contextTokens (never publishedContextTokens).
 * - Reasoning flag: eligibleModels.some(m => m.effort.mode !== "none") (fixes inverted bug).
 * - Reasoning efforts: only gears backed by (mapped|modelSuffix) && exact && value !== null.
 */
export function computeAdvertisedLimits(eligibleModels: ModelDescriptor[]): AdvertisedModelLimits {
  const realWins = eligibleModels
    .map((m) => m.context.contextTokens)
    .filter((n): n is number => typeof n === "number" && n > 0);
  const outWins = eligibleModels
    .map((m) => m.context.maxOutputTokens)
    .filter((n): n is number => typeof n === "number" && n > 0);

  const reasoning = eligibleModels.some((m) => m.effort.mode !== "none");
  const effortSet = new Set<EffortGear>();
  for (const m of eligibleModels) {
    if (m.effort.mode !== "mapped" && m.effort.mode !== "modelSuffix") continue;
    for (const gear of EFFORT_GEARS) {
      const cell = m.effort.cells[gear];
      if (cell && cell.exact && cell.value !== null) {
        effortSet.add(gear);
      }
    }
  }

  return {
    ...(realWins.length ? { context_window: Math.min(...realWins) } : {}),
    ...(outWins.length ? { max_output_tokens: Math.min(...outWins) } : {}),
    reasoning,
    reasoning_efforts: EFFORT_GEARS.filter((g) => effortSet.has(g)),
  };
}

export class ModelCatalogService implements ModelCatalogReader {
  private readonly registry: ChannelRegistryReader;
  private readonly config: ConfigStore;
  private readonly cache = new SwrCache<ModelDescriptor[]>(5 * 60_000);

  constructor(registry: ChannelRegistryReader, config: ConfigStore) {
    this.registry = registry;
    this.config = config;
  }

  invalidate(backendId?: string): void {
    this.cache.invalidate(backendId);
  }

  async listCatalogForChannel(backendId: string, forceRefresh = false): Promise<ModelDescriptor[]> {
    const admin = this.registry.getAdmin(backendId);
    if (!admin) return [];
    if (forceRefresh) {
      admin.invalidateCatalogCache?.();
    }
    return this.cache.getOrFetch(
      backendId,
      () => admin.listCatalogModels(),
      { forceRefresh },
    );
  }

  private buildFromOverride(
    override: ModelOverrideRow,
    cachedBase?: ModelDescriptor | null,
  ): ModelDescriptor {
    if (!cachedBase) {
      return {
        id: override.modelId,
        backendId: override.backendId,
        context: {
          contextTokens: override.contextTokens,
          maxOutputTokens: override.maxOutputTokens,
          source: override.contextTokens ? "manual" : "unknown",
        },
        toolsHttp:
          this.registry.get(override.backendId)?.descriptor.nativeHttp ??
          override.backendId.startsWith("openai:"),
        effort: {
          mode:
            override.effortMapping?.mode ??
            (override.effortMapping?.nativeWords?.length ? "mapped" : "none"),
          nativeWords: override.effortMapping?.nativeWords ?? [],
          cells: override.effortMapping?.cells ?? {
            low: { value: null, exact: false },
            medium: { value: null, exact: false },
            high: { value: null, exact: false },
            max: { value: null, exact: false },
            off: { value: null, exact: true },
          },
        },
        source: "manual",
      };
    }

    const contextTokens = override.contextTokens ?? cachedBase.context.contextTokens;
    const maxOutputTokens = override.maxOutputTokens ?? cachedBase.context.maxOutputTokens;
    return {
      ...cachedBase,
      context: {
        ...cachedBase.context,
        contextTokens,
        maxOutputTokens,
        source: override.contextTokens != null ? "manual" : cachedBase.context.source,
      },
      effort: override.effortMapping?.cells
        ? {
            mode: override.effortMapping.mode ?? cachedBase.effort.mode,
            nativeWords: override.effortMapping.nativeWords ?? cachedBase.effort.nativeWords,
            cells: override.effortMapping.cells,
          }
        : cachedBase.effort,
      source: override.effortMapping?.cells ? "manual" : cachedBase.source,
    };
  }

  peekModel(backendId: string, modelId: string): ModelDescriptor | null {
    const local = this.getModelLocal(backendId, modelId);
    if (!this.cache.getStale(backendId)) {
      void this.listCatalogForChannel(backendId).catch(() => {});
    }
    return local;
  }

  getModelLocal(backendId: string, modelId: string): ModelDescriptor | null {
    const override = this.config.getModelOverride(backendId, modelId);
    const cachedBase =
      this.cache.getStale(backendId)?.find((m) => m.id === modelId) ?? null;
    if (!override && !cachedBase) return null;
    if (override) return this.buildFromOverride(override, cachedBase);
    return cachedBase;
  }

  async getModel(backendId: string, modelId: string): Promise<ModelDescriptor | null> {
    const override = this.config.getModelOverride(backendId, modelId);
    const cachedBase =
      this.cache.getStale(backendId)?.find((m) => m.id === modelId) ?? null;
    if (override?.effortMapping?.cells && (override.contextTokens !== null || cachedBase !== null)) {
      return this.buildFromOverride(override, cachedBase);
    }

    const catalog = await this.listCatalogForChannel(backendId).catch(() => []);
    const base = catalog.find((m) => m.id === modelId) ?? cachedBase;

    if (!base && !override) return null;
    if (base && !override) return base;
    return this.buildFromOverride(override!, base);
  }

  /** Lists explicitly added models directly from SQLite overrides (never blocks on upstream catalogs). */
  async listModels(backendId?: string): Promise<ModelDescriptor[]> {
    const overrides = this.config.listModelOverrides(backendId);
    return overrides.map((ov) => {
      const cachedBase =
        this.cache.getStale(ov.backendId)?.find((m) => m.id === ov.modelId) ?? null;
      return this.buildFromOverride(ov, cachedBase);
    });
  }

  computeRouteAdvertisedLimits(route: RouteAlias): AdvertisedModelLimits {
    const models: ModelDescriptor[] = [];
    for (const t of route.targets) {
      const setting = this.config.getChannelSetting(t.channelId);
      if (!setting || !setting.enabled) continue;
      if (!this.registry.get(t.channelId) && !this.registry.getAdmin(t.channelId)) continue;
      const m = this.peekModel(t.channelId, t.model);
      if (m) models.push(m);
    }
    return computeAdvertisedLimits(models);
  }

  async computeRouteEffectiveContext(route: RouteAlias): Promise<number | null> {
    return this.computeRouteAdvertisedLimits(route).context_window ?? null;
  }
}
