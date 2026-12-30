import { existsSync } from "node:fs";
import path from "node:path";
import type { ChannelQuota, EffortMode, ModelDescriptor } from "@cortex/contracts";
import { autoMapCellsFromWords } from "@cortex/protocol";
import { readOwnedPrivateFile } from "../../shared/local-files.ts";

export interface PhanthySidecarAuth {
  loggedIn: boolean;
  label: string | null;
}

function maskMobile(raw: string): string {
  const s = raw.trim();
  if (/^1\d{10}$/.test(s)) return `${s.slice(0, 3)}****${s.slice(-4)}`;
  return s;
}

export async function fetchPhanthySidecarAuth(
  controlUrl: string,
  fetchImpl: typeof fetch = fetch,
): Promise<PhanthySidecarAuth | null> {
  const base = controlUrl.replace(/\/+$/, "");
  const getJson = async (urlPath: string) => {
    const res = await fetchImpl(`${base}${urlPath}`, {
      method: "GET",
      redirect: "error",
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(5_000),
    });
    return {
      ok: res.ok,
      json: (await res.json().catch(() => ({}))) as Record<string, unknown>,
    };
  };

  try {
    const [statusRes, profileRes] = await Promise.all([
      getJson("/api/cli/auth/status"),
      getJson("/api/cli/auth/profile").catch(() => ({
        ok: false,
        json: {} as Record<string, unknown>,
      })),
    ]);
    if (!statusRes.ok) return null;

    const authObj = (statusRes.json.auth && typeof statusRes.json.auth === "object"
      ? statusRes.json.auth
      : {}) as Record<string, unknown>;
    const loggedIn = Boolean(authObj.loggedIn);
    if (!loggedIn) return { loggedIn: false, label: null };

    const prof = (profileRes.ok && profileRes.json.profile && typeof profileRes.json.profile === "object"
      ? profileRes.json.profile
      : profileRes.ok
        ? profileRes.json
        : {}) as Record<string, unknown>;

    const displayName = [prof.displayName, prof.display_name, prof.name].find(
      (v): v is string => typeof v === "string" && v.trim().length > 0,
    );
    const email = typeof prof.email === "string" && prof.email.trim() ? prof.email.trim() : "";
    const rawPhone = [prof.phone, prof.phone_number, prof.mobile].find(
      (v): v is string => typeof v === "string" && v.trim().length > 0,
    );
    const phone = rawPhone ? maskMobile(rawPhone) : "";
    const parts = [displayName?.trim(), email || phone].filter(
      (v): v is string => Boolean(v && v.trim()),
    );
    const label = [...new Set(parts)].join(" · ");
    return { loggedIn: true, label: label || null };
  } catch {
    return null;
  }
}

export async function fetchPhanthyQuota(
  controlUrl: string | null,
  fetchImpl: typeof fetch = fetch,
): Promise<ChannelQuota> {
  if (!controlUrl) {
    return { type: "usage_only", label: "桌面端未启动", detail: "请先启动 PhanthyWork 桌面端" };
  }
  const base = controlUrl.replace(/\/+$/, "");
  try {
    const res = await fetchImpl(`${base}/api/credits-usage`, {
      method: "GET",
      redirect: "error",
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) {
      return { type: "usage_only", label: "额度查询失败", detail: `HTTP ${res.status}` };
    }
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (json.available === false) {
      return { type: "usage_only", label: "未登录", detail: "请在 PhanthyWork 桌面端登录" };
    }

    const balance = (json.balance && typeof json.balance === "object"
      ? json.balance
      : {}) as Record<string, unknown>;
    const availRaw = Number(balance.availablePoints ?? balance.balancePoints);
    if (!Number.isFinite(availRaw)) {
      return { type: "usage_only", label: "暂无积分数据", detail: "sidecar 响应缺少 balance" };
    }

    const totalRaw = Number(balance.totalPoints);
    const total = Number.isFinite(totalRaw) && totalRaw > 0 ? Math.round(totalRaw * 100) / 100 : null;
    const remaining = Math.round(availRaw * 100) / 100;
    const used = total !== null ? Math.round(Math.max(0, total - remaining) * 100) / 100 : null;

    const currentPlan = (json.currentPlan && typeof json.currentPlan === "object"
      ? json.currentPlan
      : {}) as Record<string, unknown>;
    const plan = (json.plan && typeof json.plan === "object"
      ? json.plan
      : {}) as Record<string, unknown>;
    const resetsAt = String(currentPlan.resetsAt ?? plan.expiresAt ?? "");

    return {
      type: "points",
      remaining,
      total,
      used,
      unit: "积分",
      resetText: resetsAt ? `${new Date(resetsAt).toLocaleDateString("zh-CN")} 重置` : "每日可领",
    };
  } catch (err) {
    return {
      type: "usage_only",
      label: "额度查询失败",
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

interface RawPhanthyModel {
  id?: string;
  tier?: string;
  contextWindow?: number;
  context_window?: number;
  maxOutputTokens?: number;
  max_output_tokens?: number;
  reasoningVariants?: unknown[];
  limits?: { context_window?: number; max_input_tokens?: number; max_output_tokens?: number };
  capabilities?: {
    vision?: boolean;
    thinking?: boolean;
    adaptive_thinking?: boolean;
    adaptiveThinking?: boolean;
    glm_reasoning_effort?: boolean;
    glmReasoningEffort?: boolean;
    gpt_reasoning_effort?: boolean;
    gptReasoningEffort?: boolean;
    effort?: boolean;
    max_effort?: boolean;
    maxEffort?: boolean;
    reasoning_efforts?: unknown[];
  };
}

function convertCatalog(rawModels: RawPhanthyModel[]): ModelDescriptor[] {
  const seen = new Set<string>();
  const out: ModelDescriptor[] = [];
  for (const m of rawModels) {
    const rawId = typeof m.id === "string" ? m.id.trim() : "";
    const id = rawId.replace(/^phanthy\//, "");
    if (!id || seen.has(id)) continue;
    seen.add(id);

    const ctxRaw =
      m.contextWindow ?? m.context_window ?? m.limits?.context_window ?? m.limits?.max_input_tokens;
    const contextTokens = typeof ctxRaw === "number" && ctxRaw > 0 ? ctxRaw : null;
    const outRaw = m.maxOutputTokens ?? m.max_output_tokens ?? m.limits?.max_output_tokens;
    const maxOutputTokens =
      typeof outRaw === "number" && outRaw > 0 ? outRaw : contextTokens ? 16384 : null;

    const caps = m.capabilities ?? {};
    const rawWords = Array.isArray(m.reasoningVariants)
      ? m.reasoningVariants
      : Array.isArray(caps.reasoning_efforts)
        ? caps.reasoning_efforts
        : null;
    let nativeWords: string[] = [];
    if (rawWords) {
      nativeWords = rawWords
        .filter((w): w is string => typeof w === "string" && w.trim().length > 0 && w.length <= 32)
        .map((w) => w.trim());
    } else if (caps.glmReasoningEffort === true || caps.glm_reasoning_effort === true) {
      nativeWords = ["low", "high", "max"];
    } else if (id === "deepseek-v4.1-flash") {
      nativeWords = ["none", "high"];
    }

    const isReasoning = Boolean(
      nativeWords.length > 0 ||
        caps.thinking ||
        caps.adaptiveThinking ||
        caps.adaptive_thinking ||
        caps.glmReasoningEffort ||
        caps.glm_reasoning_effort ||
        caps.gptReasoningEffort ||
        caps.gpt_reasoning_effort ||
        caps.effort ||
        caps.maxEffort ||
        caps.max_effort,
    );
    const effortMode: EffortMode = nativeWords.length > 0 ? "mapped" : isReasoning ? "fixed" : "none";
    const tierNorm = typeof m.tier === "string" ? m.tier.trim().toLowerCase() : "";
    const tierLabel = tierNorm === "ultra" ? "Ultra" : tierNorm === "pro" ? "Pro" : null;

    out.push({
      id,
      backendId: "phanthy",
      context: { contextTokens, maxOutputTokens, source: contextTokens ? "catalog" : "unknown" },
      toolsHttp: true,
      ...(tierLabel
        ? {
            paidOnly: true,
            paidLabel: tierLabel,
            paidHint: `需要 PhanthyWork ${tierLabel} 会员权限`,
          }
        : {}),
      effort: {
        mode: effortMode,
        nativeWords,
        cells: autoMapCellsFromWords(nativeWords, effortMode),
      },
      source: "catalog",
    });
  }
  return out;
}

export async function fetchPhanthyModels(
  controlUrl: string | null,
  configDir: string,
  fetchImpl: typeof fetch = fetch,
): Promise<ModelDescriptor[]> {
  if (controlUrl) {
    const base = controlUrl.replace(/\/+$/, "");
    try {
      const res = await fetchImpl(`${base}/api/models`, {
        method: "GET",
        redirect: "error",
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(8_000),
      });
      if (res.ok) {
        const json = (await res.json().catch(() => ({}))) as { models?: RawPhanthyModel[] };
        if (Array.isArray(json.models)) {
          return convertCatalog(json.models);
        }
      }
    } catch {
      // fall through to read-only cache fallback
    }
  }

  // Read-only fallback to existing cache file when desktop is offline (never writes)
  const cachePath = path.join(configDir, "phanthywork-models-cache.json");
  if (existsSync(cachePath)) {
    try {
      const cached = JSON.parse(await readOwnedPrivateFile(cachePath, 2 * 1024 * 1024)) as {
        models?: RawPhanthyModel[];
      };
      if (Array.isArray(cached.models)) return convertCatalog(cached.models);
    } catch {
      // ignore
    }
  }
  return [];
}
