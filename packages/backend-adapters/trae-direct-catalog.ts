/**
 * Trae 直连的模型目录：只读 Trae CN 客户端 `state.vscdb` 里上游下发的
 * `<uid><分隔符>AI.agent.model.model_list_map`。
 *
 * 与 `trae-client`（官方 CLI `model/list`）不同，直连模式不依赖 CLI 运行；
 * 目录来自客户端自己缓存的清单。清单缺失/结构变化时返回空并让就绪检查失败，
 * 不猜模型、不虚构窗口。
 */
import { DatabaseSync } from "node:sqlite";

export const TRAE_MODEL_LIST_SUFFIX = "AI.agent.model.model_list_map";

/** 合并版 Trae CN 客户端的可对话 function 优先级链（主组 chat_v3 在前）。 */
export const TRAE_CHAT_FUNCTIONS_MERGED = [
  "chat_v3",
  "solo_work_lite",
  "solo_agent",
  "solo_agent_lite",
  "solo_coder",
  "builder_v3",
  "builder",
] as const;

/** TraeWork（SOLO）客户端的可对话 function 优先级链。 */
export const TRAE_CHAT_FUNCTIONS_WORK = [
  "solo_work_lite",
  "solo_agent",
  "solo_agent_lite",
  "solo_coder",
  "chat_v3",
  "builder_v3",
  "builder",
] as const;

export type TraeDirectModelEntry = {
  id: string;
  name: string;
  inputModalities: string[];
  reasoningEfforts: { reasoningEffort: string }[];
  reasoning: true;
  source: "client_catalog";
  verification: "declared";
  limits?: {
    limit: { context: number; output: number };
    publishedContext: number;
    publishedSource: string;
    runtimeSource: string;
    verifiedAt: string;
  };
  traeDirect: {
    function: string;
    promptMaxTokens: number | null;
    maxTokens: number | null;
    devWindow: number | null;
    maxWindow: number | null;
    declaredEfforts: string[];
    defaultEffort: string | null;
  };
};

function asInt(value: unknown): number | null {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0)
    return value;
  if (typeof value === "string" && /^\d{1,12}$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return parsed > 0 ? parsed : null;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const parsed = asInt(item);
      if (parsed !== null) return parsed;
    }
  }
  return null;
}

function configSwitchOff(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === "boolean") return !value;
  if (typeof value === "number") return value === 0;
  if (typeof value === "string")
    return ["false", "0", "off", "disabled"].includes(
      value.trim().toLowerCase(),
    );
  if (typeof value === "object" && !Array.isArray(value)) {
    const flag = (value as any).enable ?? (value as any).enabled;
    return flag === false;
  }
  return false;
}

function servable(model: any): boolean {
  if (!model || typeof model !== "object") return false;
  if (model.is_invisible_to_user === true) return false;
  if (model.status === false) return false;
  if (configSwitchOff(model.config_switch)) return false;
  if (model.is_custom_model === true) return false;
  if (typeof model.provider === "string" && model.provider.trim())
    return false;
  if (model.config_source === 3) return false;
  if (typeof model.usage === "string" && model.usage.trim()) {
    if (model.usage.trim().toLowerCase() !== "chat_completion") return false;
  }
  return true;
}

function parseThinking(value: any): {
  efforts: string[];
  defaultEffort: string | null;
} {
  if (!value || typeof value !== "object") return { efforts: [], defaultEffort: null };
  if (value.support_thinking === false) return { efforts: [], defaultEffort: null };
  const efforts = Array.isArray(value.options)
    ? value.options
        .filter((item: any): item is string => typeof item === "string" && !!item.trim())
        .map((item: string) => item.trim())
    : [];
  const defaultEffort =
    typeof value.default_level === "string" && value.default_level.trim()
      ? value.default_level.trim()
      : null;
  return { efforts, defaultEffort };
}

/**
 * 解析客户端模型清单 JSON（`{ function: [model, ...] }`）。
 * 按 `line` 的 function 优先级链去重：同名模型优先取高优先级分组的条目。
 */
export function parseTraeModelList(
  raw: string,
  line: "trae" | "solo" = "trae",
  now = new Date(),
): TraeDirectModelEntry[] {
  let parsed: any;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
  const chain =
    line === "solo" ? TRAE_CHAT_FUNCTIONS_WORK : TRAE_CHAT_FUNCTIONS_MERGED;
  const seen = new Set<string>();
  const entries: TraeDirectModelEntry[] = [];
  const verifiedAt = now.toISOString().slice(0, 10);
  for (const functionName of chain) {
    const group = parsed[functionName];
    if (!Array.isArray(group)) continue;
    for (const model of group) {
      if (!servable(model)) continue;
      const name =
        typeof model.name === "string" ? model.name.trim() : "";
      if (!name || seen.has(name)) continue;
      seen.add(name);
      const displayName =
        typeof model.display_name === "string" && model.display_name.trim()
          ? model.display_name.trim()
          : name;
      const multimodal = model.multimodal === true;
      const { efforts, defaultEffort } = parseThinking(
        model.reasoning_effort_config,
      );
      const cwt = model.context_window_tokens;
      const cws = model.context_window_size;
      const devWindow =
        asInt(cwt?.dev) ?? asInt(cws?.default) ?? null;
      const maxWindow = asInt(cwt?.max) ?? asInt(cws?.max) ?? null;
      const maxTokens = asInt(model.max_tokens);
      const promptMaxTokens = asInt(model.prompt_max_tokens);
      const entry: TraeDirectModelEntry = {
        id: name,
        name: displayName,
        inputModalities: multimodal ? ["text", "image"] : ["text"],
        reasoningEfforts: efforts.map((reasoningEffort) => ({ reasoningEffort })),
        reasoning: true,
        source: "client_catalog",
        verification: "declared",
        traeDirect: {
          function: functionName,
          promptMaxTokens,
          maxTokens,
          devWindow,
          maxWindow,
          declaredEfforts: efforts,
          defaultEffort,
        },
      };
      if (devWindow) {
        entry.limits = {
          limit: {
            context: devWindow,
            output: maxTokens ?? 0,
          },
          publishedContext:
            maxWindow && maxWindow > devWindow ? maxWindow : devWindow,
          publishedSource: "Trae CN client state.vscdb model_list_map",
          runtimeSource: `Trae CN ${functionName} entry (dev window; llm_utils_chat __dev channel)`,
          verifiedAt,
        };
      }
      entries.push(entry);
    }
  }
  return entries;
}

/**
 * 从 state.vscdb 读取模型清单。返回空数组表示客户端尚未刷新清单或结构已变化。
 * 只读打开，不修改客户端数据库。
 */
export function readTraeModelListFromDb(
  dbPath: string,
  line: "trae" | "solo" = "trae",
): TraeDirectModelEntry[] {
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec("PRAGMA busy_timeout = 1000");
    const rows = db
      .prepare(
        "SELECT key, value FROM ItemTable WHERE key LIKE ?",
      )
      .all(`%${TRAE_MODEL_LIST_SUFFIX}`) as { key: string; value: string }[];
    const primary = line === "solo" ? "solo_work_lite" : "chat_v3";
    const candidates = rows
      .map((row) => {
        let parsed: any = null;
        try {
          parsed = JSON.parse(String(row.value));
        } catch {
          parsed = null;
        }
        return { key: String(row.key), value: String(row.value), parsed };
      })
      .filter((item) => item.parsed && typeof item.parsed === "object");
    if (!candidates.length) return [];
    candidates.sort((a, b) => {
      const aHas = Array.isArray(a.parsed?.[primary]) && a.parsed[primary].length > 0;
      const bHas = Array.isArray(b.parsed?.[primary]) && b.parsed[primary].length > 0;
      return Number(bHas) - Number(aHas);
    });
    for (const candidate of candidates) {
      const entries = parseTraeModelList(candidate.value, line);
      if (entries.length) return entries;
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
