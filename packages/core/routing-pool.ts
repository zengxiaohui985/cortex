import type { RouteStage, RoutingStrategy } from "./config.ts";
import type { BackendQuota } from "./quota.ts";
import { modelLimits } from "./model-limits.ts";
import { BackendError } from "../backend-adapters/error.ts";

export type SelectedCandidate = {
  stageIndex: number;
  adapter: string;
  model: string;
  effort?: string;
  sticky?: boolean;
  switchedFrom?: string;
  score?: number;
};

type CooldownEntry = {
  until: number;
  reason: string;
};

type OutcomeSample = {
  ts: number;
  ok: boolean;
};

type TargetTelemetry = {
  outcomes: OutcomeSample[];
  ewmaTtftMs: number | null;
  lastUpdated: number;
};

export type RoutingContext = {
  sessionKey?: string;
  hasImages?: boolean;
  hasMedia?: boolean;
  hasTools?: boolean;
  estimatedTokens?: number;
  quotaByBackend?: Map<string, BackendQuota>;
  inFlightByBackend?: Map<string, number>;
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

const TELEMETRY_WINDOW_MS = 15 * 60_000;
const TELEMETRY_MAX_SAMPLES = 20;
const EWMA_ALPHA = 0.35;
const DEFAULT_STICKY_TTL_MS = 30 * 60_000;
const IN_FLIGHT_PENALTY = 8;
const ACTIVE_STICKY_PENALTY = 1.5;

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

function readMinRemainingPct(quota?: BackendQuota): number | null {
  if (!quota || quota.status !== "available" || !quota.groups?.length) {
    return null;
  }
  let minRemainingPct: number | null = null;
  for (const g of quota.groups) {
    if (typeof g.credits?.remainingPercent === "number") {
      minRemainingPct =
        minRemainingPct === null
          ? g.credits.remainingPercent
          : Math.min(minRemainingPct, g.credits.remainingPercent);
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
  return minRemainingPct;
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

type StickyEntry = {
  stageIndex: number;
  adapter?: string;
  model?: string;
  updatedAt: number;
};

export class RoutingPool {
  private cooldowns = new Map<string, CooldownEntry>();
  private stickySessions = new Map<string, StickyEntry>();
  private telemetry = new Map<string, TargetTelemetry>();
  private reservedByTarget = new Map<string, number>();
  private reservedByBackend = new Map<string, number>();
  private maxStickySessions: number;
  private stickyTtlMs: number;
  private now: () => number;

  constructor(
    options: {
      maxStickySessions?: number;
      stickyTtlMs?: number;
      now?: () => number;
    } = {},
  ) {
    this.maxStickySessions = options.maxStickySessions ?? 256;
    this.stickyTtlMs = options.stickyTtlMs ?? DEFAULT_STICKY_TTL_MS;
    this.now = options.now ?? (() => Date.now());
  }

  private targetKey(adapter: string, model: string): string {
    return `${adapter}\0${model}`;
  }

  private stickyKey(sessionKey: string, alias?: string): string {
    return alias ? `${alias}\0${sessionKey}` : sessionKey;
  }

  private pruneSticky(now = this.now()) {
    for (const [k, entry] of this.stickySessions.entries()) {
      if (now - entry.updatedAt > this.stickyTtlMs) {
        this.stickySessions.delete(k);
      }
    }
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

  /** Synchronously reserve an in-flight slot on selection to prevent concurrent thundering herd. */
  reserveCandidate(adapter: string, model: string) {
    const tKey = this.targetKey(adapter, model);
    this.reservedByTarget.set(tKey, (this.reservedByTarget.get(tKey) ?? 0) + 1);
    this.reservedByBackend.set(
      adapter,
      (this.reservedByBackend.get(adapter) ?? 0) + 1,
    );
  }

  /** Release a previously reserved in-flight slot. */
  releaseCandidate(adapter: string, model: string) {
    const tKey = this.targetKey(adapter, model);
    const nextT = (this.reservedByTarget.get(tKey) ?? 0) - 1;
    if (nextT <= 0) this.reservedByTarget.delete(tKey);
    else this.reservedByTarget.set(tKey, nextT);

    const nextB = (this.reservedByBackend.get(adapter) ?? 0) - 1;
    if (nextB <= 0) this.reservedByBackend.delete(adapter);
    else this.reservedByBackend.set(adapter, nextB);
  }

  /** Record request outcome and optional time-to-first-token (TTFT) for smart scoring. */
  recordOutcome(
    adapter: string,
    model: string,
    result: { ok: boolean; ttftMs?: number | null },
  ) {
    const now = this.now();
    const key = this.targetKey(adapter, model);
    const entry: TargetTelemetry = this.telemetry.get(key) ?? {
      outcomes: [],
      ewmaTtftMs: null,
      lastUpdated: now,
    };
    const cutoff = now - TELEMETRY_WINDOW_MS;
    entry.outcomes = entry.outcomes.filter((o) => o.ts >= cutoff);
    entry.outcomes.push({ ts: now, ok: result.ok });
    if (entry.outcomes.length > TELEMETRY_MAX_SAMPLES) {
      entry.outcomes = entry.outcomes.slice(-TELEMETRY_MAX_SAMPLES);
    }
    if (
      result.ok &&
      typeof result.ttftMs === "number" &&
      Number.isFinite(result.ttftMs) &&
      result.ttftMs > 0
    ) {
      entry.ewmaTtftMs =
        entry.ewmaTtftMs === null
          ? result.ttftMs
          : EWMA_ALPHA * result.ttftMs + (1 - EWMA_ALPHA) * entry.ewmaTtftMs;
    }
    entry.lastUpdated = now;
    this.telemetry.set(key, entry);
  }

  private healthStats(adapter: string, model: string, now = this.now()) {
    const entry = this.telemetry.get(this.targetKey(adapter, model));
    if (!entry) {
      return { successRate: 0.9, samples: 0, ewmaTtftMs: null as number | null };
    }
    const cutoff = now - TELEMETRY_WINDOW_MS;
    const recent = entry.outcomes.filter((o) => o.ts >= cutoff);
    if (recent.length !== entry.outcomes.length) entry.outcomes = recent;
    const samples = recent.length;
    const successRate =
      samples > 0
        ? recent.filter((o) => o.ok).length / samples
        : 0.9;
    return { successRate, samples, ewmaTtftMs: entry.ewmaTtftMs };
  }

  private activeStickyCount(adapter: string, model: string): number {
    let count = 0;
    for (const entry of this.stickySessions.values()) {
      if (entry.adapter === adapter && entry.model === model) count++;
    }
    return count;
  }

  recordSessionStage(
    sessionKey: string | undefined,
    stageIndex: number,
    target?: { adapter: string; model: string },
    alias?: string,
  ) {
    if (!sessionKey) return;
    const now = this.now();
    this.pruneSticky(now);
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
      updatedAt: now,
    });
  }

  clearSession(sessionKey: string | undefined, alias?: string) {
    if (!sessionKey) return;
    this.stickySessions.delete(this.stickyKey(sessionKey, alias));
    if (alias) this.stickySessions.delete(sessionKey);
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
    if (typeof ctx.estimatedTokens === "number" && ctx.estimatedTokens > 0) {
      const known = modelLimits(stage.adapter, stage.model);
      if (known && ctx.estimatedTokens > known.limit.context * 0.92) {
        return false;
      }
    }
    return true;
  }

  private scoreStage(
    stage: RouteStage,
    stageIndex: number,
    totalStages: number,
    ctx: RoutingContext,
    poolMedianTtft: number | null,
    now: number,
  ): number {
    const stats = this.healthStats(stage.adapter, stage.model, now);
    const healthScore = stats.successRate;

    const ttft = stats.ewmaTtftMs ?? poolMedianTtft ?? 2400;
    const clampedTtft = clamp(ttft, 400, 8000);
    const latencyScore = 1 - 0.9 * ((clampedTtft - 400) / (8000 - 400));

    const remPct = readMinRemainingPct(ctx.quotaByBackend?.get(stage.adapter));
    const quotaScore = remPct !== null ? clamp(remPct / 100, 0, 1) : 0.75;

    let fitScore =
      0.85 - (totalStages > 1 ? 0.3 * (stageIndex / (totalStages - 1)) : 0);
    if (typeof ctx.estimatedTokens === "number" && ctx.estimatedTokens >= 32_000) {
      const known = modelLimits(stage.adapter, stage.model);
      if (known && known.limit.context >= 400_000) {
        fitScore = Math.max(fitScore, 0.95);
      }
    }

    const baseScore =
      35 * healthScore + 25 * latencyScore + 20 * quotaScore + 20 * fitScore;

    const inFlight = Math.max(
      ctx.inFlightByBackend?.get(stage.adapter) ?? 0,
      this.reservedByBackend.get(stage.adapter) ?? 0,
    );
    const activeSticky = this.activeStickyCount(stage.adapter, stage.model);
    const loadPenalty =
      IN_FLIGHT_PENALTY * inFlight + ACTIVE_STICKY_PENALTY * activeSticky;

    return Math.round((baseScore - loadPenalty) * 10) / 10;
  }

  selectCandidates(
    alias: string,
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

    const now = this.now();
    this.pruneSticky(now);
    const stages: RouteStage[] = route.stages;
    const strategy: RoutingStrategy =
      route.routingStrategy === "ordered" ? "ordered" : "smart";

    const stickyEntry = ctx.sessionKey
      ? (this.stickySessions.get(this.stickyKey(ctx.sessionKey, alias)) ??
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
    const skippedReasons: string[] = [];

    // Session stickiness: keep an ongoing conversation on its active stage while
    // it supports the request (including capability & context window) and is not
    // in cooldown, preserving cloud Prompt Cache and multi-turn consistency.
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

    const eligible: { stageIndex: number; stage: RouteStage }[] = [];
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
      eligible.push({ stageIndex: i, stage: st });
    }

    if (strategy === "smart" && eligible.length > 0) {
      const observedTtfts = eligible
        .map((e) => this.healthStats(e.stage.adapter, e.stage.model, now).ewmaTtftMs)
        .filter((v): v is number => v !== null)
        .sort((a, b) => a - b);
      const poolMedianTtft = observedTtfts.length
        ? observedTtfts[Math.floor(observedTtfts.length / 2)]
        : null;

      const scored = eligible.map((e) => ({
        ...e,
        score: this.scoreStage(
          e.stage,
          e.stageIndex,
          stages.length,
          ctx,
          poolMedianTtft,
          now,
        ),
      }));
      scored.sort((a, b) =>
        b.score !== a.score ? b.score - a.score : a.stageIndex - b.stageIndex,
      );
      for (const item of scored) {
        preferred.push({
          stageIndex: item.stageIndex,
          adapter: item.stage.adapter,
          model: item.stage.model,
          effort: item.stage.effort,
          score: item.score,
          ...(skippedReasons.length
            ? { switchedFrom: skippedReasons.join(",") }
            : {}),
        });
      }
    } else {
      for (const item of eligible) {
        preferred.push({
          stageIndex: item.stageIndex,
          adapter: item.stage.adapter,
          model: item.stage.model,
          effort: item.stage.effort,
          ...(skippedReasons.length
            ? { switchedFrom: skippedReasons.join(",") }
            : {}),
        });
      }
    }

    if (preferred.length) return preferred;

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
    this.pruneSticky(now);
    const cooldowns: {
      adapter: string;
      model: string;
      reason: string;
      until: string;
      remainingMs: number;
    }[] = [];
    const targetKeys = new Set<string>([
      ...this.cooldowns.keys(),
      ...this.telemetry.keys(),
      ...this.reservedByTarget.keys(),
    ]);
    for (const entry of this.stickySessions.values()) {
      if (entry.adapter && entry.model) {
        targetKeys.add(this.targetKey(entry.adapter, entry.model));
      }
    }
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
    const targets = [...targetKeys].map((key) => {
      const [adapter, model] = key.split("\0");
      const stats = this.healthStats(adapter, model, now);
      const cd = this.getCooldown(adapter, model);
      return {
        adapter,
        model,
        successRate: Math.round(stats.successRate * 1000) / 10,
        samples: stats.samples,
        ewmaTtftMs:
          stats.ewmaTtftMs !== null ? Math.round(stats.ewmaTtftMs) : null,
        inFlight: this.reservedByTarget.get(key) ?? 0,
        activeSticky: this.activeStickyCount(adapter, model),
        cooldownRemainingMs: cd ? Math.max(0, cd.until - now) : 0,
        cooldownReason: cd?.reason ?? null,
      };
    });
    return {
      cooldowns,
      stickySessions: this.stickySessions.size,
      targets,
    };
  }
}
