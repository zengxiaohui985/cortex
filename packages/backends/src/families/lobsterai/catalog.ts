import type { EffortMode, ModelDescriptor } from "@cortex/contracts";
import { autoMapCellsFromWords } from "@cortex/protocol";
import type { LobsterAIAuthContext } from "./auth.ts";
import { LOBSTERAI_ORIGIN } from "./credits-and-checkin.ts";

export const LOBSTERAI_CLIENT_CAPABILITIES =
  "virtual-models-v1,kimi-k3-agentic-v1,thinking-level-control-v1,upstream-error-details-v1,context-window-selection-v1";

export interface LobsterAIModelMeta {
  supportsOptionsV1: boolean;
  defaultLevel: string | null;
  levels: string[];
}

export interface ParsedLobsterAIModel {
  descriptor: ModelDescriptor;
  meta: LobsterAIModelMeta;
}

export async function fetchLobsterAIModels(
  auth: LobsterAIAuthContext,
  appVersion: string,
  fetchImpl: typeof fetch = fetch,
  origin: string = LOBSTERAI_ORIGIN,
): Promise<ParsedLobsterAIModel[]> {
  const res = await fetchImpl(`${origin}/api/models/available`, {
    method: "GET",
    redirect: "error",
    headers: {
      authorization: `Bearer ${auth.accessToken}`,
      accept: "application/json",
      "cache-control": "no-store",
      "x-lobsterai-client-version": appVersion || "0.0.0",
      "x-lobsterai-client-capabilities": LOBSTERAI_CLIENT_CAPABILITIES,
    },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) return [];
  const payload = (await res.json().catch(() => ({}))) as {
    code?: number;
    data?: Array<Record<string, unknown>>;
  };
  if (payload.code !== 0 || !Array.isArray(payload.data)) return [];

  const seen = new Set<string>();
  const out: ParsedLobsterAIModel[] = [];
  for (const raw of payload.data) {
    const id = String(raw.modelId ?? raw.id ?? "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);

    const ctxRaw = Number(raw.contextWindow ?? raw.maxContextTokens ?? raw.contextLength);
    const contextTokens = Number.isFinite(ctxRaw) && ctxRaw > 0 ? Math.floor(ctxRaw) : null;
    const outRaw = Number(raw.maxOutputTokens ?? raw.maxTokens);
    const maxOutputTokens =
      Number.isFinite(outRaw) && outRaw > 0
        ? Math.floor(outRaw)
        : contextTokens
          ? Math.min(65536, Math.max(4096, Math.floor(contextTokens / 4)))
          : null;

    const reqCaps = Array.isArray(raw.requestCapabilities)
      ? raw.requestCapabilities.map(String)
      : [];
    const supportsOptionsV1 = reqCaps.includes("lobsterai-options-v1");
    const tc = raw.thinkingConfig as
      | { defaultLevel?: string; levels?: unknown[]; supportedLevels?: unknown[]; options?: unknown[] }
      | undefined;
    const rawLevels = tc?.levels ?? tc?.supportedLevels ?? tc?.options ?? [];
    const levels = Array.isArray(rawLevels)
      ? rawLevels
          .map((item) => {
            if (typeof item === "string") return item.trim();
            if (item && typeof item === "object") {
              const o = item as { level?: string; value?: string };
              return String(o.level ?? o.value ?? "").trim();
            }
            return "";
          })
          .filter(Boolean)
      : [];
    const effortMode: EffortMode = levels.length > 0 ? "mapped" : tc ? "fixed" : "none";
    const isSubscriptionOnly = raw.accessible === false || raw.subscriptionPriority === true;
    const restrictionHint =
      typeof raw.restrictionHint === "string" && raw.restrictionHint.trim()
        ? raw.restrictionHint.trim()
        : "该模型仅限有效订阅用户使用";

    out.push({
      descriptor: {
        id,
        backendId: "lobsterai",
        context: { contextTokens, maxOutputTokens, source: contextTokens ? "catalog" : "unknown" },
        // Preserve unknown (null) as usable rather than coercing to false
        toolsHttp: raw.supportsToolCalling !== false,
        ...(isSubscriptionOnly
          ? { paidOnly: true, paidLabel: "订阅", paidHint: restrictionHint }
          : {}),
        effort: {
          mode: effortMode,
          nativeWords: levels,
          cells: autoMapCellsFromWords(levels, effortMode),
        },
        source: "catalog",
      },
      meta: {
        supportsOptionsV1,
        defaultLevel: typeof tc?.defaultLevel === "string" ? tc.defaultLevel : null,
        levels,
      },
    });
  }
  return out;
}

export function resolveLobsterAIThinkingLevel(
  meta: LobsterAIModelMeta | undefined,
  effortWord: string | null,
): string | null {
  if (!meta || !meta.supportsOptionsV1 || meta.levels.length === 0 || !effortWord) {
    return null;
  }
  let norm = effortWord.trim().toLowerCase();
  if (norm === "xhigh" || norm === "ultra") norm = "max";
  if (norm === "minimal") norm = "low";
  if (meta.levels.includes(norm)) return norm;
  if (norm === "max" && meta.levels.includes("high")) return "high";
  if (meta.defaultLevel && meta.levels.includes(meta.defaultLevel)) return meta.defaultLevel;
  return null;
}
