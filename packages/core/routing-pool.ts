import type { DatabaseSync } from "node:sqlite";
import type { RouteStage, RoutingStrategy, StickyMode } from "./config.ts";
import type { BackendQuota } from "./quota.ts";
import { modelLimits } from "./model-limits.ts";
import {
  BackendError,
  MAX_RETRY_AFTER_MS,
  MIN_RETRY_AFTER_MS,
} from "../backend-adapters/error.ts";

const EFFORT_LADDER = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
] as const;

/**
 * Automatically adapt a requested reasoning effort to the nearest tier supported
 * by the target model. Returns undefined when the model declares no effort levels.
 */
export function resolveEffortForModel(
  requested: string | undefined,
  supported: readonly string[] | undefined,
): string | undefined {
  if (requested === undefined) return undefined;
  if (!supported || supported.length === 0) return undefined;
  if (supported.includes(requested)) return requested;
  const reqIdx = EFFORT_LADDER.indexOf(requested as any);
  if (reqIdx < 0) return supported[0];
  let best: string | undefined;
  let bestDist = Infinity;
  let bestIdx = -1;
  for (const cand of supported) {
    const idx = EFFORT_LADDER.indexOf(cand as any);
    if (idx < 0) continue;
    const dist = Math.abs(idx - reqIdx);
    if (dist < bestDist || (dist === bestDist && idx < bestIdx)) {
      best = cand;
      bestDist = dist;
      bestIdx = idx;
    }
  }
  return best ?? supported[0];
}

const INTERNAL_CLIENT_NAME_RE =
  /\b(?:Trae|WorkBuddy|Codex|MiniMax\s*CLI|MiniMax|Qoder|PhanthyWork|Phanthy|Antigravity)\b/gi;

/** Neutralize internal local client names before returning error messages to OpenAI API callers. */
export function sanitizePublicErrorMessage(message: string): string {
  if (!message) return message;
  return message
    .replace(
      /当前\s*(?:Trae|WorkBuddy|Codex|MiniMax\s*CLI|MiniMax|Qoder|PhanthyWork|Phanthy|Antigravity)\s*模型/gi,
      "当前模型",
    )
    .replace(
      /不在\s*(?:Trae|WorkBuddy|Codex|MiniMax\s*CLI|MiniMax|Qoder|PhanthyWork|Phanthy|Antigravity)\s*当前/gi,
      "不在当前",
    )
    .replace(INTERNAL_CLIENT_NAME_RE, "上游后端")
    .replace(/\s{2,}/g, " ")
    .trim();
}

export type SelectedCandidate = {
  stageIndex: number;
  adapter: string;
  model: string;
  effort?: string;
  sticky?: boolean;
  switchedFrom?: string;
  score?: number;
};

export type CooldownTier =
  | "credit_exhausted"
  | "quota_exhausted"
  | "rate_limited"
  | "transient"
  | "per_request";

export type DecisionCandidateTrace = {
  stageIndex: number;
  adapter: string;
  model: string;
  score: number | null;
  status: "selected" | "candidate" | "skipped";
  reason?: string;
  cooldownLeftMs?: number;
};

export type RoutingDecisionRecord = {
  id: string;
  timestamp: string;
  alias: string;
  sessionKey?: string;
  strategy: RoutingStrategy;
  stickyMode: StickyMode;
  stickyHit: boolean;
  chosen: { adapter: string; model: string; effort?: string } | null;
  candidates: DecisionCandidateTrace[];
  effortRequested?: string;
  effortResolved?: string;
  failoverTrail: string[];
  ttftMs: number | null;
  emittedReasoning: boolean | null;
  cachedInputTokens: number | null;
  outcome: "pending" | "ok" | "error";
  errorReason?: string;
};

type CooldownEntry = {
  until: number;
  reason: string;
  tier?: CooldownTier;
};

type OutcomeSample = {
  ts: number;
  ok: boolean;
};

type TargetTelemetry = {
  outcomes: OutcomeSample[];
  ewmaTtftMs: number | null;
  reasoningObserved: number;
  reasoningChecked: number;
  consecutiveFailures: number;
  lastUpdated: number;
};

export type RoutingContext = {
  sessionKey?: string;
  hasImages?: boolean;
  hasMedia?: boolean;
  hasTools?: boolean;
  preferReasoning?: boolean;
  estimatedTokens?: number;
  quotaByBackend?: Map<string, BackendQuota>;
  inFlightByBackend?: Map<string, number>;
  adapters?: Record<string, any>;
  excludedAdapters?: ReadonlySet<string>;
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
  "workbuddy_initialization_failed",
  "workbuddy_connection_failed",
  "workbuddy_rpc_timeout",
  "workbuddy_sidecar_timeout",
  "workbuddy_model_unavailable",
  "phanthy_unavailable",
  "phanthy_connection_failed",
  "phanthy_catalog_unavailable",
  "phanthy_service_error",
  "phanthy_rate_limited",
  "phanthy_quota_exceeded",
  "codex_unavailable",
  "codex_disconnected",
  "codex_process_exit",
  "codex_transport_closed",
  "antigravity_unavailable",
  "minimax_unavailable",
  "minimax_login_required",
  "minimax_process_failed",
  "lobsterai_unavailable",
  "lobsterai_login_required",
  "lobsterai_catalog_unavailable",
  "lobsterai_connection_failed",
  "doubao_unavailable",
  "doubao_login_required",
  "doubao_catalog_unavailable",
  "qoder_unavailable",
  "qoder_login_required",
  "qoder_catalog_unavailable",
  "qoder_session_closed",
  "trae_unavailable",
  "trae_disconnected",
  "trae_catalog_unavailable",
  "backend_not_ready",
  "model_unavailable",
  "upstream_unavailable",
  "upstream_timeout",
  "openai_auth_error",
  "openai_connection_failed",
  "unsupported_media",
  "phanthy_transient",
]);

/** Single-turn backend glitches: fail over this request & session without globally cooling down the backend. */
const PER_REQUEST_FAILOVER_CODES = new Set([
  "unsupported_image",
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
  "lobsterai_stream_error",
  "lobsterai_rejected",
]);

const TELEMETRY_WINDOW_MS = 15 * 60_000;
const TELEMETRY_MAX_SAMPLES = 20;
const EWMA_ALPHA = 0.35;
const DEFAULT_STICKY_TTL_MS = 30 * 60_000;
const IN_FLIGHT_PENALTY = 8;
const ACTIVE_STICKY_PENALTY = 1.5;
const CACHE_MISS_SWITCH_THRESHOLD = 15;
const MAX_RECENT_DECISIONS = 50;

const TRANSIENT_BACKOFF_MS = [30_000, 60_000, 120_000, 300_000, 600_000];
const CREDIT_EXHAUSTED_COOLDOWN_MS = 30 * 60_000;
const QUOTA_EXHAUSTED_COOLDOWN_MS = 15 * 60_000;
const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 2 * 60_000;

function boundByReset(
  defaultMs: number,
  resetsAtMs: number | null | undefined,
  now: number,
): number {
  if (typeof resetsAtMs !== "number" || !Number.isFinite(resetsAtMs)) {
    return defaultMs;
  }
  const untilReset = resetsAtMs - now;
  if (untilReset <= MIN_RETRY_AFTER_MS) return defaultMs;
  return Math.min(defaultMs, Math.max(MIN_RETRY_AFTER_MS, untilReset));
}

const DOUBAO_NO_FAILOVER_CODES = new Set([
  "doubao_disconnected",
  "doubao_turn_failed",
  "doubao_native_tool_blocked",
  "doubao_image_unseen",
  "doubao_execution_disabled",
  "doubao_image_disabled",
]);

export function isFailoverEligibleError(
  error: unknown,
  options: {
    adapter?: string;
    consecutiveFailures?: number;
    resetsAtMs?: number | null;
    now?: number;
  } = {},
): {
  eligible: boolean;
  cooldownMs: number;
  reason: string;
  tier?: CooldownTier;
} {
  if (!(error instanceof BackendError)) {
    return { eligible: false, cooldownMs: 0, reason: "" };
  }
  // Security aborts, post-submission disconnects/timeouts, and format errors on Doubao
  // must never silently failover to another channel.
  if (
    DOUBAO_NO_FAILOVER_CODES.has(error.code) ||
    error.reason === "doubao_rpc_timeout" ||
    error.reason === "doubao_image_timeout" ||
    (options.adapter === "doubao-client" &&
      (error.code === "upstream_timeout" ||
        error.code === "invalid_tool_response" ||
        error.code === "invalid_upstream_response"))
  ) {
    return {
      eligible: false,
      cooldownMs: 0,
      reason: error.reason || error.code,
    };
  }
  const now = options.now ?? Date.now();

  if (FAILOVER_CODES.has(error.code)) {
    // 1. Out of credit / billing exhausted (HTTP 402 / quota_exceeded) -> 30m (or until reset if sooner)
    if (error.code === "quota_exceeded") {
      return {
        eligible: true,
        cooldownMs: boundByReset(
          CREDIT_EXHAUSTED_COOLDOWN_MS,
          options.resetsAtMs,
          now,
        ),
        reason: error.reason || error.code,
        tier: "credit_exhausted",
      };
    }
    // 2. Period usage limit -> 15m (or until reset if sooner)
    if (error.code === "usage_limit") {
      return {
        eligible: true,
        cooldownMs: boundByReset(
          QUOTA_EXHAUSTED_COOLDOWN_MS,
          options.resetsAtMs,
          now,
        ),
        reason: error.reason || error.code,
        tier: "quota_exhausted",
      };
    }
    // 3. Rate limited (HTTP 429) -> trust Retry-After (5s..60m) else 2m
    if (error.code === "rate_limited") {
      const ms =
        typeof error.retryAfterMs === "number" &&
        Number.isFinite(error.retryAfterMs)
          ? clamp(error.retryAfterMs, MIN_RETRY_AFTER_MS, MAX_RETRY_AFTER_MS)
          : DEFAULT_RATE_LIMIT_COOLDOWN_MS;
      return {
        eligible: true,
        cooldownMs: ms,
        reason: error.reason || error.code,
        tier: "rate_limited",
      };
    }
    // 4. Transient disconnect / 5xx / timeout -> exponential backoff 30s..10m
    const streak = Math.max(0, options.consecutiveFailures ?? 0);
    const backoff =
      TRANSIENT_BACKOFF_MS[
        Math.min(streak, TRANSIENT_BACKOFF_MS.length - 1)
      ];
    const ms =
      typeof error.retryAfterMs === "number" &&
      Number.isFinite(error.retryAfterMs)
        ? clamp(error.retryAfterMs, MIN_RETRY_AFTER_MS, MAX_RETRY_AFTER_MS)
        : backoff;
    return {
      eligible: true,
      cooldownMs: ms,
      reason: error.reason || error.code,
      tier: "transient",
    };
  }

  if (PER_REQUEST_FAILOVER_CODES.has(error.code)) {
    return {
      eligible: true,
      cooldownMs: 0,
      reason: error.reason || error.code,
      tier: "per_request",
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
    const isRate = msg.includes("rate limit") || msg.includes("429");
    return {
      eligible: true,
      cooldownMs: isRate
        ? error.retryAfterMs ?? DEFAULT_RATE_LIMIT_COOLDOWN_MS
        : boundByReset(QUOTA_EXHAUSTED_COOLDOWN_MS, options.resetsAtMs, now),
      reason: error.reason || (isRate ? "rate_limited" : "quota_exhausted"),
      tier: isRate ? "rate_limited" : "quota_exhausted",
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

/** Find the earliest upcoming reset/expiration timestamp (ms) among active quota windows/packs. */
export function readEarliestResetMs(
  quota?: BackendQuota,
  now = Date.now(),
): number | null {
  if (!quota || quota.status !== "available" || !quota.groups?.length) {
    return null;
  }
  let earliest: number | null = null;
  const consider = (raw: string | null | undefined) => {
    if (!raw) return;
    const ts = Date.parse(raw);
    if (!Number.isFinite(ts) || ts <= now) return;
    if (earliest === null || ts < earliest) earliest = ts;
  };
  for (const g of quota.groups) {
    for (const w of g.windows ?? []) {
      if (!w.disabled) consider(w.resetsAt);
    }
    if (g.credits) {
      consider(g.credits.refreshesAt);
      consider(g.credits.planExpiresAt);
      for (const b of g.credits.breakdown ?? []) {
        if (b.availablePoints === null || b.availablePoints > 0) {
          consider(b.expiresAt);
        }
      }
    }
  }
  return earliest;
}

/**
 * Bonus (+0..+8 pts) for quotas with >10% remaining that reset soon, so
 * daily/weekly expiring buckets are consumed before monthly ones.
 */
export function computeResetUrgencyBonus(
  remPct: number | null,
  earliestResetMs: number | null,
  now: number,
): number {
  if (remPct === null || remPct <= 10) return 0;
  if (earliestResetMs === null || earliestResetMs <= now) return 0;
  const hoursLeft = (earliestResetMs - now) / 3_600_000;
  if (hoursLeft <= 24) {
    return Math.round(8 * (1 - hoursLeft / 24) * 10) / 10;
  }
  if (hoursLeft <= 168) {
    return Math.round(3 * (1 - (hoursLeft - 24) / 144) * 10) / 10;
  }
  return 0;
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

type StickyEntry = {
  stageIndex: number;
  adapter?: string;
  model?: string;
  consecutiveCacheMisses: number;
  lastCachedInputTokens: number | null;
  updatedAt: number;
};

export class RoutingPool {
  private cooldowns = new Map<string, CooldownEntry>();
  private stickySessions = new Map<string, StickyEntry>();
  private telemetry = new Map<string, TargetTelemetry>();
  private reservedByTarget = new Map<string, number>();
  private reservedByBackend = new Map<string, number>();
  private recentDecisions: RoutingDecisionRecord[] = [];
  private decisionSeq = 0;
  private maxStickySessions: number;
  private stickyTtlMs: number;
  private now: () => number;
  private db: DatabaseSync | null;

  constructor(
    options: {
      maxStickySessions?: number;
      stickyTtlMs?: number;
      now?: () => number;
      db?: DatabaseSync;
    } = {},
  ) {
    this.maxStickySessions = options.maxStickySessions ?? 256;
    this.stickyTtlMs = options.stickyTtlMs ?? DEFAULT_STICKY_TTL_MS;
    this.now = options.now ?? (() => Date.now());
    this.db = options.db ?? null;
    if (this.db) {
      this.initDecisionStore(this.db);
    }
  }

  private initDecisionStore(db: DatabaseSync) {
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS routing_decisions (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          id TEXT NOT NULL UNIQUE,
          created_at TEXT NOT NULL,
          payload TEXT NOT NULL
        );
      `);
      const rows = db
        .prepare(
          "SELECT payload FROM routing_decisions ORDER BY seq DESC LIMIT ?",
        )
        .all(MAX_RECENT_DECISIONS) as Array<{ payload: string }>;
      const hydrated: RoutingDecisionRecord[] = [];
      for (const row of rows) {
        try {
          const parsed = JSON.parse(row.payload);
          if (parsed && typeof parsed === "object" && typeof parsed.id === "string") {
            hydrated.push(parsed as RoutingDecisionRecord);
          }
        } catch {}
      }
      this.recentDecisions = hydrated;
    } catch {
      this.db = null;
    }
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
    tier?: CooldownTier,
  ) {
    if (cooldownMs <= 0) return;
    this.cooldowns.set(this.targetKey(adapter, model), {
      until: this.now() + cooldownMs,
      reason,
      tier,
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

  getConsecutiveFailures(adapter: string, model: string): number {
    return (
      this.telemetry.get(this.targetKey(adapter, model))?.consecutiveFailures ??
      0
    );
  }

  /** Classify a failure with current target failure streak and quota reset window. */
  classifyFailure(
    error: unknown,
    adapter: string,
    model: string,
    quota?: BackendQuota,
  ) {
    const now = this.now();
    return isFailoverEligibleError(error, {
      adapter,
      consecutiveFailures: this.getConsecutiveFailures(adapter, model),
      resetsAtMs: readEarliestResetMs(quota, now),
      now,
    });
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
    result: {
      ok: boolean;
      ttftMs?: number | null;
      emittedReasoning?: boolean;
    },
  ) {
    const now = this.now();
    const key = this.targetKey(adapter, model);
    const entry: TargetTelemetry = this.telemetry.get(key) ?? {
      outcomes: [],
      ewmaTtftMs: null,
      reasoningObserved: 0,
      reasoningChecked: 0,
      consecutiveFailures: 0,
      lastUpdated: now,
    };
    const cutoff = now - TELEMETRY_WINDOW_MS;
    entry.outcomes = entry.outcomes.filter((o) => o.ts >= cutoff);
    entry.outcomes.push({ ts: now, ok: result.ok });
    if (entry.outcomes.length > TELEMETRY_MAX_SAMPLES) {
      entry.outcomes = entry.outcomes.slice(-TELEMETRY_MAX_SAMPLES);
    }
    entry.consecutiveFailures = result.ok ? 0 : entry.consecutiveFailures + 1;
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
    if (result.ok && typeof result.emittedReasoning === "boolean") {
      entry.reasoningChecked = Math.min(20, entry.reasoningChecked + 1);
      if (result.emittedReasoning) {
        entry.reasoningObserved = Math.min(
          entry.reasoningChecked,
          entry.reasoningObserved + 1,
        );
      }
    }
    entry.lastUpdated = now;
    this.telemetry.set(key, entry);
  }

  /** Record observed Prompt Cache hit/miss on a sticky session for adaptive affinity. */
  recordCacheUsage(
    sessionKey: string | undefined,
    cachedInputTokens: number | null | undefined,
    alias?: string,
  ) {
    if (!sessionKey) return;
    const key = this.stickyKey(sessionKey, alias);
    const entry =
      this.stickySessions.get(key) ??
      (alias ? this.stickySessions.get(sessionKey) : undefined);
    if (!entry) return;
    if (typeof cachedInputTokens === "number" && cachedInputTokens > 0) {
      entry.consecutiveCacheMisses = 0;
      entry.lastCachedInputTokens = cachedInputTokens;
    } else if (cachedInputTokens === 0) {
      entry.consecutiveCacheMisses = Math.min(
        10,
        entry.consecutiveCacheMisses + 1,
      );
      entry.lastCachedInputTokens = 0;
    }
  }

  private healthStats(adapter: string, model: string, now = this.now()) {
    const entry = this.telemetry.get(this.targetKey(adapter, model));
    if (!entry) {
      return {
        successRate: 0.9,
        samples: 0,
        ewmaTtftMs: null as number | null,
        reasoningChecked: 0,
        reasoningObserved: 0,
        consecutiveFailures: 0,
      };
    }
    const cutoff = now - TELEMETRY_WINDOW_MS;
    const recent = entry.outcomes.filter((o) => o.ts >= cutoff);
    if (recent.length !== entry.outcomes.length) entry.outcomes = recent;
    const samples = recent.length;
    const successRate =
      samples > 0 ? recent.filter((o) => o.ok).length / samples : 0.9;
    return {
      successRate,
      samples,
      ewmaTtftMs: entry.ewmaTtftMs,
      reasoningChecked: entry.reasoningChecked,
      reasoningObserved: entry.reasoningObserved,
      consecutiveFailures: entry.consecutiveFailures,
    };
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
    const prev = this.stickySessions.get(key);
    const sameTarget =
      prev &&
      prev.adapter === target?.adapter &&
      prev.model === target?.model &&
      prev.stageIndex === stageIndex;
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
      consecutiveCacheMisses: sameTarget ? prev.consecutiveCacheMisses : 0,
      lastCachedInputTokens: sameTarget ? prev.lastCachedInputTokens : null,
      updatedAt: now,
    });
  }

  clearSession(sessionKey: string | undefined, alias?: string) {
    if (!sessionKey) return;
    this.stickySessions.delete(this.stickyKey(sessionKey, alias));
    if (alias) this.stickySessions.delete(sessionKey);
  }

  /** Record a live routing decision in the ring buffer (and SQLite when attached). */
  recordDecision(
    input: Omit<RoutingDecisionRecord, "id" | "timestamp">,
  ): RoutingDecisionRecord {
    const rec: RoutingDecisionRecord = {
      id: `dec_${++this.decisionSeq}_${this.now().toString(36)}`,
      timestamp: new Date(this.now()).toISOString(),
      ...input,
    };
    this.recentDecisions.unshift(rec);
    if (this.recentDecisions.length > MAX_RECENT_DECISIONS) {
      this.recentDecisions.length = MAX_RECENT_DECISIONS;
    }
    if (this.db) {
      try {
        this.db
          .prepare(
            "INSERT OR REPLACE INTO routing_decisions (id, created_at, payload) VALUES (?, ?, ?)",
          )
          .run(rec.id, rec.timestamp, JSON.stringify(rec));
        this.db
          .prepare(
            "DELETE FROM routing_decisions WHERE seq NOT IN (SELECT seq FROM routing_decisions ORDER BY seq DESC LIMIT ?)",
          )
          .run(MAX_RECENT_DECISIONS);
      } catch {}
    }
    return rec;
  }

  updateDecision(
    id: string | undefined,
    patch: Partial<
      Pick<
        RoutingDecisionRecord,
        | "chosen"
        | "effortRequested"
        | "effortResolved"
        | "failoverTrail"
        | "ttftMs"
        | "emittedReasoning"
        | "cachedInputTokens"
        | "outcome"
        | "errorReason"
      >
    >,
  ) {
    if (!id) return;
    const rec = this.recentDecisions.find((r) => r.id === id);
    if (!rec) return;
    Object.assign(rec, patch);
    if (this.db) {
      try {
        this.db
          .prepare("UPDATE routing_decisions SET payload = ? WHERE id = ?")
          .run(JSON.stringify(rec), rec.id);
      } catch {}
    }
  }

  getRecentDecisions(limit = MAX_RECENT_DECISIONS): RoutingDecisionRecord[] {
    const n = Math.max(1, Math.min(MAX_RECENT_DECISIONS, limit));
    return this.recentDecisions.slice(0, n).map((r) => structuredClone(r));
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

    const quota = ctx.quotaByBackend?.get(stage.adapter);
    const remPct = readMinRemainingPct(quota);
    const quotaScore = remPct !== null ? clamp(remPct / 100, 0, 1) : 0.75;
    const urgencyBonus = computeResetUrgencyBonus(
      remPct,
      readEarliestResetMs(quota, now),
      now,
    );

    let fitScore =
      0.85 - (totalStages > 1 ? 0.3 * (stageIndex / (totalStages - 1)) : 0);
    if (
      typeof ctx.estimatedTokens === "number" &&
      ctx.estimatedTokens >= 32_000
    ) {
      const known = modelLimits(stage.adapter, stage.model);
      if (known && known.limit.context >= 400_000) {
        fitScore = Math.max(fitScore, 0.95);
      }
    }

    let reasoningAdjust = 0;
    if (ctx.preferReasoning && stats.reasoningChecked >= 1) {
      if (stats.reasoningObserved > 0) {
        reasoningAdjust = 6;
      } else if (stats.reasoningChecked >= 2) {
        reasoningAdjust = -6;
      }
    }
    const baseScore =
      35 * healthScore +
      25 * latencyScore +
      20 * quotaScore +
      20 * fitScore +
      urgencyBonus +
      reasoningAdjust;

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
    traceOut?: { candidates: DecisionCandidateTrace[]; stickyHit: boolean },
  ): SelectedCandidate[] {
    if (
      !route?.fallbackEnabled ||
      !Array.isArray(route.stages) ||
      route.stages.length === 0
    ) {
      const single = {
        stageIndex: 0,
        adapter: route.adapter,
        model: route.model,
        effort: route.effort,
      };
      if (ctx.excludedAdapters?.has(route.adapter)) {
        if (traceOut) {
          traceOut.stickyHit = false;
          traceOut.candidates = [
            {
              stageIndex: 0,
              adapter: route.adapter,
              model: route.model,
              score: null,
              status: "skipped",
              reason: "excluded_caller",
            },
          ];
        }
        return [];
      }
      if (traceOut) {
        traceOut.stickyHit = false;
        traceOut.candidates = [
          {
            stageIndex: 0,
            adapter: route.adapter,
            model: route.model,
            score: null,
            status: "selected",
          },
        ];
      }
      return [single];
    }

    const now = this.now();
    this.pruneSticky(now);
    const stages: RouteStage[] = route.stages;
    const strategy: RoutingStrategy =
      route.routingStrategy === "ordered" ? "ordered" : "smart";
    const stickyMode: StickyMode =
      route.stickyMode === "session" ||
      route.stickyMode === "turn" ||
      route.stickyMode === "off"
        ? route.stickyMode
        : "auto";

    const stickyEntry =
      stickyMode !== "off" && stickyMode !== "turn" && ctx.sessionKey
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

    const eligible: { stageIndex: number; stage: RouteStage }[] = [];
    const skippedReasons: string[] = [];
    const traceMap = new Map<number, DecisionCandidateTrace>();

    for (let i = 0; i < stages.length; i++) {
      const st = stages[i];
      if (ctx.excludedAdapters?.has(st.adapter)) {
        skippedReasons.push(`#${i + 1}:${st.adapter}:excluded_caller`);
        traceMap.set(i, {
          stageIndex: i,
          adapter: st.adapter,
          model: st.model,
          score: null,
          status: "skipped",
          reason: "excluded_caller",
        });
        continue;
      }
      if (!this.supportsRequest(st, ctx)) {
        skippedReasons.push(`#${i + 1}:${st.adapter}:capability`);
        traceMap.set(i, {
          stageIndex: i,
          adapter: st.adapter,
          model: st.model,
          score: null,
          status: "skipped",
          reason: "capability",
        });
        continue;
      }
      const cd = this.getCooldown(st.adapter, st.model);
      if (cd) {
        skippedReasons.push(`#${i + 1}:${st.adapter}:cooldown:${cd.reason}`);
        traceMap.set(i, {
          stageIndex: i,
          adapter: st.adapter,
          model: st.model,
          score: null,
          status: "skipped",
          reason: `cooldown:${cd.reason}`,
          cooldownLeftMs: Math.max(0, cd.until - now),
        });
        continue;
      }
      eligible.push({ stageIndex: i, stage: st });
    }

    // Compute smart scores for all eligible stages (also used by auto cache-aware sticky)
    const scoreByIdx = new Map<number, number>();
    if (strategy === "smart" && eligible.length > 0) {
      const observedTtfts = eligible
        .map(
          (e) =>
            this.healthStats(e.stage.adapter, e.stage.model, now).ewmaTtftMs,
        )
        .filter((v): v is number => v !== null)
        .sort((a, b) => a - b);
      const poolMedianTtft = observedTtfts.length
        ? observedTtfts[Math.floor(observedTtfts.length / 2)]
        : null;
      for (const e of eligible) {
        scoreByIdx.set(
          e.stageIndex,
          this.scoreStage(
            e.stage,
            e.stageIndex,
            stages.length,
            ctx,
            poolMedianTtft,
            now,
          ),
        );
      }
    }

    const preferred: SelectedCandidate[] = [];
    let stickyHit = false;

    const stickyEligible =
      stickyIdx !== undefined &&
      eligible.some((e) => e.stageIndex === stickyIdx);
    if (stickyEligible && stickyIdx !== undefined) {
      let allowStickyPin = true;
      // In auto mode, if the sticky target has >= 2 consecutive Prompt Cache misses
      // and another candidate scores >= 15 points higher, release stickiness smoothly.
      if (
        stickyMode === "auto" &&
        strategy === "smart" &&
        stickyEntry &&
        stickyEntry.consecutiveCacheMisses >= 2
      ) {
        const stickyScore = scoreByIdx.get(stickyIdx) ?? 0;
        const bestOtherScore = Math.max(
          ...eligible
            .filter((e) => e.stageIndex !== stickyIdx)
            .map((e) => scoreByIdx.get(e.stageIndex) ?? -Infinity),
          -Infinity,
        );
        if (bestOtherScore - stickyScore >= CACHE_MISS_SWITCH_THRESHOLD) {
          allowStickyPin = false;
          skippedReasons.push(`#${stickyIdx + 1}:cache_miss_switch`);
        }
      }
      if (allowStickyPin) {
        const st = stages[stickyIdx];
        stickyHit = true;
        preferred.push({
          stageIndex: stickyIdx,
          adapter: st.adapter,
          model: st.model,
          effort: st.effort,
          sticky: true,
          ...(scoreByIdx.has(stickyIdx)
            ? { score: scoreByIdx.get(stickyIdx) }
            : {}),
        });
      }
    }

    const remaining = eligible.filter(
      (e) => !preferred.some((p) => p.stageIndex === e.stageIndex),
    );
    if (strategy === "smart" && remaining.length > 0) {
      remaining.sort((a, b) => {
        const sa = scoreByIdx.get(a.stageIndex) ?? 0;
        const sb = scoreByIdx.get(b.stageIndex) ?? 0;
        return sb !== sa ? sb - sa : a.stageIndex - b.stageIndex;
      });
    }
    for (const item of remaining) {
      preferred.push({
        stageIndex: item.stageIndex,
        adapter: item.stage.adapter,
        model: item.stage.model,
        effort: item.stage.effort,
        ...(scoreByIdx.has(item.stageIndex)
          ? { score: scoreByIdx.get(item.stageIndex) }
          : {}),
        ...(skippedReasons.length
          ? { switchedFrom: skippedReasons.join(",") }
          : {}),
      });
    }

    let result: SelectedCandidate[];
    if (preferred.length) {
      result = preferred;
    } else {
      const allowedStages = stages
        .map((s, idx) => ({ s, idx }))
        .filter(({ s }) => !ctx.excludedAdapters?.has(s.adapter));
      if (allowedStages.length === 0) {
        result = [];
      } else {
        const compat =
          allowedStages.find(({ s }) => this.supportsRequest(s, ctx)) ??
          allowedStages[0];
        result = [
          {
            stageIndex: compat.idx,
            adapter: compat.s.adapter,
            model: compat.s.model,
            effort: compat.s.effort,
          },
        ];
      }
    }

    if (traceOut) {
      const chosenIdx = result[0]?.stageIndex;
      traceOut.stickyHit = stickyHit;
      traceOut.candidates = stages.map((st, i) => {
        const skipped = traceMap.get(i);
        if (skipped) return skipped;
        return {
          stageIndex: i,
          adapter: st.adapter,
          model: st.model,
          score: scoreByIdx.get(i) ?? null,
          status: i === chosenIdx ? "selected" : "candidate",
          ...(i === chosenIdx && stickyHit ? { reason: "sticky" } : {}),
        };
      });
    }

    return result;
  }

  snapshot() {
    const now = this.now();
    this.pruneSticky(now);
    const cooldowns: {
      adapter: string;
      model: string;
      reason: string;
      tier?: CooldownTier;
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
        ...(entry.tier ? { tier: entry.tier } : {}),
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
        consecutiveFailures: stats.consecutiveFailures,
        cooldownRemainingMs: cd ? Math.max(0, cd.until - now) : 0,
        cooldownReason: cd?.reason ?? null,
        cooldownTier: cd?.tier ?? null,
      };
    });
    return {
      cooldowns,
      stickySessions: this.stickySessions.size,
      targets,
      recentDecisionsCount: this.recentDecisions.length,
    };
  }
}
