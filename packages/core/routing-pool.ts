import type { RouteStage } from "./config.ts";
import type { BackendQuota } from "./quota.ts";
import { BackendError } from "../backend-adapters/error.ts";

export type SelectedCandidate = {
  stageIndex: number;
  adapter: string;
  model: string;
  effort?: string;
  sticky?: boolean;
  switchedFrom?: string;
};

type CooldownEntry = {
  until: number;
  reason: string;
};

export type RoutingContext = {
  sessionKey?: string;
  hasImages?: boolean;
  hasMedia?: boolean;
  quotaByBackend?: Map<string, BackendQuota>;
  todayTokensByBackend?: Map<string, number>;
  adapters?: Record<string, any>;
};

const FAILOVER_CODES = new Set([
  "quota_exceeded",
  "rate_limited",
  "usage_limit",
  "client_not_found",
  "local_rpc_unavailable",
  "local_auth_unavailable",
  "workbuddy_unavailable",
  "workbuddy_runtime_dormant",
  "workbuddy_runtime_unavailable",
  "workbuddy_runtime_failed",
  "workbuddy_connection_failed",
  "workbuddy_rpc_timeout",
  "workbuddy_sidecar_timeout",
  "workbuddy_model_unavailable",
  "phanthy_unavailable",
  "phanthy_connection_failed",
  "phanthy_catalog_unavailable",
  "codex_unavailable",
  "codex_disconnected",
  "codex_process_exit",
  "codex_transport_closed",
  "antigravity_unavailable",
  "minimax_unavailable",
  "minimax_login_required",
  "minimax_process_failed",
  "qoder_unavailable",
  "qoder_login_required",
  "qoder_catalog_unavailable",
  "qoder_session_closed",
  "trae_unavailable",
  "trae_disconnected",
  "trae_catalog_unavailable",
  "model_unavailable",
  "upstream_unavailable",
  "upstream_timeout",
  "openai_auth_error",
  "openai_connection_failed",
  "unsupported_media",
  "unsupported_image",
]);

/** Single-turn backend glitches: fail over this request & session without globally cooling down the backend. */
const PER_REQUEST_FAILOVER_CODES = new Set([
  "invalid_tool_response",
  "qoder_empty_response",
  "qoder_incomplete_response",
  "qoder_native_tool_blocked",
  "workbuddy_empty_response",
  "workbuddy_incomplete",
  "workbuddy_incomplete_response",
  "workbuddy_native_tool_blocked",
  "workbuddy_turn_failed",
  "trae_turn_failed",
  "minimax_turn_failed",
  "minimax_native_tool_blocked",
]);

export function isFailoverEligibleError(error: unknown): {
  eligible: boolean;
  cooldownMs: number;
  reason: string;
} {
  if (!(error instanceof BackendError)) {
    return { eligible: false, cooldownMs: 0, reason: "" };
  }
  if (FAILOVER_CODES.has(error.code)) {
    const isQuota =
      error.code === "quota_exceeded" ||
      error.code === "rate_limited" ||
      error.code === "usage_limit";
    return {
      eligible: true,
      cooldownMs: isQuota ? 30 * 60_000 : 60_000,
      reason: error.reason || error.code,
    };
  }
  if (PER_REQUEST_FAILOVER_CODES.has(error.code)) {
    return {
      eligible: true,
      cooldownMs: 0,
      reason: error.reason || error.code,
    };
  }
  const msg = String(error.message || "").toLowerCase();
  if (
    error.code === "codex_turn_failed" &&
    (msg.includes("quota") ||
      msg.includes("rate limit") ||
      msg.includes("usage limit") ||
      msg.includes("429") ||
      error.reason === "usage_limit")
  ) {
    return {
      eligible: true,
      cooldownMs: 30 * 60_000,
      reason: error.reason || "quota_exhausted",
    };
  }
  return { eligible: false, cooldownMs: 0, reason: "" };
}

function readQuotaMetrics(quota?: BackendQuota): {
  todayUsedPoints: number | null;
  remainingPoints: number | null;
  minRemainingPct: number | null;
} {
  if (!quota || quota.status !== "available" || !quota.groups?.length) {
    return {
      todayUsedPoints: null,
      remainingPoints: null,
      minRemainingPct: null,
    };
  }
  let todayUsedPoints: number | null = null;
  let remainingPoints: number | null = null;
  let minRemainingPct: number | null = null;
  for (const g of quota.groups) {
    const c = g.credits;
    if (c) {
      if (typeof c.remainingPercent === "number")
        minRemainingPct =
          minRemainingPct === null
            ? c.remainingPercent
            : Math.min(minRemainingPct, c.remainingPercent);
      if (typeof c.todayUsedPoints === "number") {
        todayUsedPoints = (todayUsedPoints ?? 0) + c.todayUsedPoints;
      }
      const rem =
        typeof c.availablePoints === "number"
          ? c.availablePoints
          : typeof c.balancePoints === "number"
            ? c.balancePoints
            : typeof c.planRemainingCredits === "number"
              ? c.planRemainingCredits
              : null;
      if (rem !== null) {
        remainingPoints =
          remainingPoints === null ? rem : Math.max(remainingPoints, rem);
      }
    }
    for (const w of g.windows ?? []) {
      if (typeof w.remainingPercent === "number") {
        minRemainingPct =
          minRemainingPct === null
            ? w.remainingPercent
            : Math.min(minRemainingPct, w.remainingPercent);
      }
    }
  }
  return { todayUsedPoints, remainingPoints, minRemainingPct };
}

type StickyEntry = {
  stageIndex: number;
  adapter?: string;
  model?: string;
};

export class RoutingPool {
  private cooldowns = new Map<string, CooldownEntry>();
  private stickySessions = new Map<string, StickyEntry>();
  private maxStickySessions: number;
  private now: () => number;

  constructor(
    options: { maxStickySessions?: number; now?: () => number } = {},
  ) {
    this.maxStickySessions = options.maxStickySessions ?? 256;
    this.now = options.now ?? (() => Date.now());
  }

  private targetKey(adapter: string, model: string): string {
    return `${adapter}\0${model}`;
  }

  private stickyKey(sessionKey: string, alias?: string): string {
    return alias ? `${alias}\0${sessionKey}` : sessionKey;
  }

  markCooldown(
    adapter: string,
    model: string,
    reason: string,
    cooldownMs = 60_000,
  ) {
    if (cooldownMs <= 0) return;
    this.cooldowns.set(this.targetKey(adapter, model), {
      until: this.now() + cooldownMs,
      reason,
    });
  }

  getCooldown(adapter: string, model: string): CooldownEntry | undefined {
    const key = this.targetKey(adapter, model);
    const entry = this.cooldowns.get(key);
    if (!entry) return undefined;
    if (entry.until <= this.now()) {
      this.cooldowns.delete(key);
      return undefined;
    }
    return entry;
  }

  recordSessionStage(
    sessionKey: string | undefined,
    stageIndex: number,
    target?: { adapter: string; model: string },
    alias?: string,
  ) {
    if (!sessionKey) return;
    const key = this.stickyKey(sessionKey, alias);
    if (this.stickySessions.has(key)) {
      this.stickySessions.delete(key);
    }
    while (this.stickySessions.size >= this.maxStickySessions) {
      const oldest = this.stickySessions.keys().next().value;
      if (oldest === undefined) break;
      this.stickySessions.delete(oldest);
    }
    this.stickySessions.set(key, {
      stageIndex,
      ...(target ? { adapter: target.adapter, model: target.model } : {}),
    });
  }

  clearSession(sessionKey: string | undefined, alias?: string) {
    if (!sessionKey) return;
    this.stickySessions.delete(this.stickyKey(sessionKey, alias));
    if (alias) this.stickySessions.delete(sessionKey);
  }

  checkBudget(
    stage: RouteStage,
    ctx: RoutingContext,
  ): { ok: boolean; reason?: string } {
    const type = stage.budgetType ?? "none";
    const limit = Number(stage.budgetValue ?? 0);
    if (type === "none") return { ok: true };
    if (type === "daily_tokens_wan") {
      const used = ctx.todayTokensByBackend?.get(stage.adapter) ?? 0;
      if (used >= limit * 10_000) {
        return { ok: false, reason: "budget_daily_tokens_reached" };
      }
      return { ok: true };
    }
    const q = readQuotaMetrics(ctx.quotaByBackend?.get(stage.adapter));
    if (type === "daily_credits") {
      if (q.todayUsedPoints !== null && q.todayUsedPoints >= limit) {
        return { ok: false, reason: "budget_daily_credits_reached" };
      }
      return { ok: true };
    }
    if (type === "min_remaining_credits") {
      if (q.remainingPoints !== null && q.remainingPoints <= limit) {
        return { ok: false, reason: "budget_min_credits_reached" };
      }
      return { ok: true };
    }
    if (type === "min_remaining_pct") {
      if (q.minRemainingPct !== null && q.minRemainingPct <= limit) {
        return { ok: false, reason: "budget_min_pct_reached" };
      }
      return { ok: true };
    }
    return { ok: true };
  }

  private supportsRequest(stage: RouteStage, ctx: RoutingContext): boolean {
    if (ctx.hasMedia && stage.adapter !== "antigravity-client") {
      return false;
    }
    if (
      ctx.hasImages &&
      ctx.adapters?.[stage.adapter]?.supportsImages === false
    ) {
      return false;
    }
    return true;
  }

  selectCandidates(
    _alias: string,
    route: any,
    ctx: RoutingContext = {},
  ): SelectedCandidate[] {
    if (
      !route?.fallbackEnabled ||
      !Array.isArray(route.stages) ||
      route.stages.length === 0
    ) {
      return [
        {
          stageIndex: 0,
          adapter: route.adapter,
          model: route.model,
          effort: route.effort,
        },
      ];
    }
    const stages: RouteStage[] = route.stages;
    const stickyEntry = ctx.sessionKey
      ? (this.stickySessions.get(this.stickyKey(ctx.sessionKey, _alias)) ??
        this.stickySessions.get(ctx.sessionKey))
      : undefined;
    let stickyIdx: number | undefined;
    if (stickyEntry) {
      if (stickyEntry.adapter && stickyEntry.model) {
        const matched = stages.findIndex(
          (s) =>
            s.adapter === stickyEntry.adapter && s.model === stickyEntry.model,
        );
        stickyIdx = matched >= 0 ? matched : undefined;
      } else {
        stickyIdx = stickyEntry.stageIndex;
      }
    }

    const preferred: SelectedCandidate[] = [];
    const deferred: SelectedCandidate[] = [];
    const skippedReasons: string[] = [];

    // Soft-budget session stickiness: if this session is already running on a stage
    // that is NOT hard-cooled and supports this request, keep it first so cloud
    // Prompt Cache is preserved until the session finishes.
    if (
      stickyIdx !== undefined &&
      stickyIdx >= 0 &&
      stickyIdx < stages.length
    ) {
      const st = stages[stickyIdx];
      if (
        this.supportsRequest(st, ctx) &&
        !this.getCooldown(st.adapter, st.model)
      ) {
        preferred.push({
          stageIndex: stickyIdx,
          adapter: st.adapter,
          model: st.model,
          effort: st.effort,
          sticky: true,
        });
      }
    }

    for (let i = 0; i < stages.length; i++) {
      if (preferred.some((p) => p.stageIndex === i)) continue;
      const st = stages[i];
      if (!this.supportsRequest(st, ctx)) {
        skippedReasons.push(`#${i + 1}:${st.adapter}:capability`);
        continue;
      }
      const cd = this.getCooldown(st.adapter, st.model);
      if (cd) {
        skippedReasons.push(`#${i + 1}:${st.adapter}:cooldown:${cd.reason}`);
        continue;
      }
      const budget = this.checkBudget(st, ctx);
      if (!budget.ok) {
        skippedReasons.push(`#${i + 1}:${st.adapter}:${budget.reason}`);
        deferred.push({
          stageIndex: i,
          adapter: st.adapter,
          model: st.model,
          effort: st.effort,
        });
        continue;
      }
      preferred.push({
        stageIndex: i,
        adapter: st.adapter,
        model: st.model,
        effort: st.effort,
        ...(skippedReasons.length
          ? { switchedFrom: skippedReasons.join(",") }
          : {}),
      });
    }

    if (preferred.length) return preferred;
    // If all stages were soft-budget-exceeded (none hard-cooled), allow the last
    // stage only if it has no budget, otherwise fail clearly so budgets are honored.
    if (deferred.length) {
      throw new BackendError(
        "quota_exceeded",
        "该模型所有路由阶段均已达到设定的预算上限，请在管理台调整预算或添加兜底阶段。",
        "routing_budget_exhausted",
      );
    }
    // Every stage is in cooldown or incompatible: prefer the first
    // capability-compatible stage so we never dispatch unsupported media/images.
    const compatIdx = stages.findIndex((s) => this.supportsRequest(s, ctx));
    const fallbackIdx = compatIdx >= 0 ? compatIdx : 0;
    const fallback = stages[fallbackIdx];
    return [
      {
        stageIndex: fallbackIdx,
        adapter: fallback.adapter,
        model: fallback.model,
        effort: fallback.effort,
      },
    ];
  }

  snapshot() {
    const now = this.now();
    const cooldowns: {
      adapter: string;
      model: string;
      reason: string;
      until: string;
      remainingMs: number;
    }[] = [];
    for (const [key, entry] of this.cooldowns.entries()) {
      if (entry.until <= now) {
        this.cooldowns.delete(key);
        continue;
      }
      const [adapter, model] = key.split("\0");
      cooldowns.push({
        adapter,
        model,
        reason: entry.reason,
        until: new Date(entry.until).toISOString(),
        remainingMs: entry.until - now,
      });
    }
    return { cooldowns, stickySessions: this.stickySessions.size };
  }
}
