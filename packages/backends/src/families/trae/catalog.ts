import { existsSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ModelDescriptor } from "@cortex/contracts";
import { autoMapCellsFromWords } from "@cortex/protocol";
import { assertOwnedRegularFileSync } from "../../shared/async-utils.ts";

export interface TraeBridgeModelMeta {
  configName: string;
  modelName: string;
  displayName: string;
  configSource: number;
  provider: string;
  isPreset: boolean;
  multimodal: boolean;
  promptMaxTokens?: number;
  defaultEffort?: string;
}

export interface ParsedTraeModel {
  descriptor: ModelDescriptor;
  meta: TraeBridgeModelMeta;
}

function resolveContextTokens(m: Record<string, unknown>): number | null {
  const cwt = m.context_window_tokens as { dev?: number; max?: number } | number | undefined;
  const cws = m.context_window_size as { default?: number } | number | undefined;
  const raw =
    (typeof cwt === "object" && cwt !== null ? cwt.dev ?? cwt.max : cwt) ??
    (typeof cws === "object" && cws !== null ? cws.default : cws);
  const n = Number(raw);
  return Number.isFinite(n) && n >= 4096 ? n : null;
}

export function parseTraeBridgeModelList(rawList: unknown[]): ParsedTraeModel[] {
  const seen = new Set<string>();
  const out: ParsedTraeModel[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== "object") continue;
    const m = item as Record<string, unknown>;
    if (m.selectable === false || m.status === false) continue;
    const id = typeof m.name === "string" ? m.name.trim() : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);

    const ctx = resolveContextTokens(m) ?? 524288;
    const maxOutRaw = Number(m.max_tokens);
    const maxOut = Number.isFinite(maxOutRaw) && maxOutRaw >= 256 ? maxOutRaw : 65536;
    const recCfg = m.reasoning_effort_config as
      | { support_thinking?: boolean; options?: unknown[]; default_level?: string }
      | undefined;
    const supportThinking = recCfg?.support_thinking !== false;
    const nativeWords =
      supportThinking && Array.isArray(recCfg?.options)
        ? recCfg.options
            .map((o) =>
              typeof o === "string"
                ? o.trim()
                : o && typeof o === "object" && typeof (o as { value?: string }).value === "string"
                  ? (o as { value: string }).value.trim()
                  : "",
            )
            .filter(Boolean)
        : [];
    const effortMode = nativeWords.length > 0 ? "mapped" : "none";
    const access = (m.features as { access?: { enable?: boolean; data?: { identity_list?: unknown[] } } } | undefined)
      ?.access;
    const identityList = Array.isArray(access?.data?.identity_list) ? access.data.identity_list : [];
    const paidOnly = Boolean(
      access?.enable === true &&
        identityList.length > 0 &&
        !identityList.some((v) => Number(v) === 0),
    );
    const meta: TraeBridgeModelMeta = {
      configName: String(m.config_name || id),
      modelName: id,
      displayName: String(m.display_name || id),
      configSource: typeof m.config_source === "number" ? m.config_source : 1,
      provider: typeof m.provider === "string" ? m.provider : "",
      isPreset: m.is_preset !== false,
      multimodal: Boolean(m.multimodal),
      ...(typeof m.prompt_max_tokens === "number" ? { promptMaxTokens: m.prompt_max_tokens } : {}),
      ...(typeof recCfg?.default_level === "string" ? { defaultEffort: recCfg.default_level } : {}),
    };

    out.push({
      descriptor: {
        id,
        backendId: "trae-bridge",
        context: { contextTokens: ctx, maxOutputTokens: maxOut, source: "catalog" },
        toolsHttp: false,
        ...(paidOnly
          ? {
              paidOnly: true,
              paidLabel: "付费",
              paidHint: "TRAE 付费会员专享，Free 账号调用可能失败",
            }
          : {}),
        effort: {
          mode: effortMode,
          nativeWords,
          cells: autoMapCellsFromWords(nativeWords, effortMode),
        },
        source: "catalog",
      },
      meta,
    });
  }
  return out;
}

export function readTraeOfflineModels(dataDir: string, uid?: string): ParsedTraeModel[] {
  const dbPath = path.join(dataDir, "User", "globalStorage", "state.vscdb");
  if (!existsSync(dbPath)) return [];
  let db: DatabaseSync | null = null;
  try {
    const safePath = assertOwnedRegularFileSync(dbPath);
    db = new DatabaseSync(safePath, { readOnly: true });
    const rows = db
      .prepare("SELECT key, value FROM ItemTable WHERE key LIKE '%AI.agent.model.model_list_map'")
      .all() as Array<{ key: string; value: string }>;
    if (rows.length === 0) return [];
    const preferredKey = uid ? `${uid}:AI.agent.model.model_list_map` : "";
    const row = rows.find((r) => r.key === preferredKey) ?? rows[0];
    const parsed = JSON.parse(row.value) as Record<string, unknown[]>;
    const priority = ["solo_agent", "chat_v3", "solo_work_lite", "solo_agent_lite", "builder_v3", "builder"];
    for (const fn of priority) {
      if (Array.isArray(parsed[fn]) && parsed[fn].length > 0) {
        const models = parseTraeBridgeModelList(parsed[fn]);
        if (models.length > 0) return models;
      }
    }
    return [];
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}
