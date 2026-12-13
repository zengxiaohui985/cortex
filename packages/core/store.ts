import { DatabaseSync, type StatementSync } from "node:sqlite";
import { mkdirSync, chmodSync } from "node:fs";
import { dirname } from "node:path";
export const usageAggregate = `SUM(input_tokens) AS input_tokens,SUM(output_tokens) AS output_tokens,SUM(total_tokens) AS total_tokens,SUM(cached_input_tokens) AS cached_input_tokens,SUM(CASE WHEN cached_input_tokens IS NOT NULL THEN input_tokens END) AS cache_observed_input_tokens,SUM(cache_write_input_tokens) AS cache_write_input_tokens,SUM(reasoning_output_tokens) AS reasoning_output_tokens,SUM(CASE WHEN usage_status='reported' THEN 1 ELSE 0 END) AS usage_reported_requests,SUM(CASE WHEN usage_status='partial' THEN 1 ELSE 0 END) AS usage_partial_requests,SUM(CASE WHEN usage_status IS NULL OR usage_status='unavailable' THEN 1 ELSE 0 END) AS usage_missing_requests`;
const PRIVACY_REQUEST_RULES = [
  "api_key",
  "secret",
  "email",
  "phone",
  "id",
  "ip",
  "domain",
] as const;
function localDayKey(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}
export class RequestStore {
  db: DatabaseSync;
  private stmts = new Map<string, StatementSync>();
  private readCache = new Map<string, unknown>();
  constructor(path = ":memory:") {
    if (path !== ":memory:")
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    if (path !== ":memory:") chmodSync(path, 0o600);
    this.db.exec(
      "PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA temp_store=MEMORY; PRAGMA cache_size=-16000; CREATE TABLE IF NOT EXISTS requests (id TEXT PRIMARY KEY, timestamp TEXT NOT NULL, alias TEXT, backend TEXT, model TEXT, status TEXT, duration_ms INTEGER, error_code TEXT, input_tokens INTEGER, output_tokens INTEGER); CREATE INDEX IF NOT EXISTS requests_by_timestamp ON requests(timestamp)",
    );
    const columns = this.db.prepare("PRAGMA table_info(requests)").all();
    if (!columns.some((column) => column.name === "ignored_parameters"))
      this.db.exec(
        "ALTER TABLE requests ADD COLUMN ignored_parameters TEXT NOT NULL DEFAULT '[]'",
      );
    if (!columns.some((column) => column.name === "first_content_ms"))
      this.db.exec("ALTER TABLE requests ADD COLUMN first_content_ms INTEGER");
    if (!columns.some((column) => column.name === "first_reasoning_ms"))
      this.db.exec(
        "ALTER TABLE requests ADD COLUMN first_reasoning_ms INTEGER",
      );
    if (!columns.some((column) => column.name === "error_reason"))
      this.db.exec("ALTER TABLE requests ADD COLUMN error_reason TEXT");
    for (const name of ["backend_timings", "request_shape"])
      if (!columns.some((column) => column.name === name))
        this.db.exec(
          `ALTER TABLE requests ADD COLUMN ${name} TEXT NOT NULL DEFAULT '{}'`,
        );
    if (!columns.some((column) => column.name === "reasoning_status"))
      this.db.exec("ALTER TABLE requests ADD COLUMN reasoning_status TEXT");
    for (const name of [
      "total_tokens",
      "cached_input_tokens",
      "cache_write_input_tokens",
      "reasoning_output_tokens",
    ])
      if (!columns.some((column) => column.name === name))
        this.db.exec(`ALTER TABLE requests ADD COLUMN ${name} INTEGER`);
    for (const name of ["usage_status", "usage_source"])
      if (!columns.some((column) => column.name === name))
        this.db.exec(`ALTER TABLE requests ADD COLUMN ${name} TEXT`);
    for (const name of [
      "key_id",
      "key_name",
      "tool_round_id",
      "executor_id",
      "task_id",
      "workload",
      "workload_source",
    ])
      if (!columns.some((column) => column.name === name))
        this.db.exec(`ALTER TABLE requests ADD COLUMN ${name} TEXT`);
    if (!columns.some((column) => column.name === "reasoning_chars"))
      this.db.exec("ALTER TABLE requests ADD COLUMN reasoning_chars INTEGER");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS daily_usage_rollup (
        day TEXT NOT NULL,
        alias TEXT NOT NULL,
        backend TEXT NOT NULL,
        calls INTEGER NOT NULL DEFAULT 0,
        succeeded INTEGER NOT NULL DEFAULT 0,
        failed INTEGER NOT NULL DEFAULT 0,
        cancelled INTEGER NOT NULL DEFAULT 0,
        total_duration_ms INTEGER NOT NULL DEFAULT 0,
        duration_count INTEGER NOT NULL DEFAULT 0,
        max_duration_ms INTEGER NOT NULL DEFAULT 0,
        total_ttft_ms INTEGER NOT NULL DEFAULT 0,
        ttft_count INTEGER NOT NULL DEFAULT 0,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        total_tokens INTEGER NOT NULL DEFAULT 0,
        cached_input_tokens INTEGER NOT NULL DEFAULT 0,
        cache_observed_input_tokens INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (day, alias, backend)
      );
      CREATE INDEX IF NOT EXISTS daily_usage_rollup_by_day ON daily_usage_rollup(day);
    `);
    const existingRollup = this.db
      .prepare("SELECT COUNT(*) AS n FROM daily_usage_rollup")
      .get() as { n: number };
    if (existingRollup.n === 0) {
      this.backfillDailyRollup();
    }
  }
  private upsertRollupRow(row: {
    day: string;
    alias: string;
    backend: string;
    status: string;
    durationMs: number | null;
    ttftMs: number | null;
    inputTokens: number | null;
    outputTokens: number | null;
    totalTokens: number | null;
    cachedInputTokens: number | null;
  }) {
    const dur =
      typeof row.durationMs === "number" && Number.isFinite(row.durationMs)
        ? Math.max(0, Math.round(row.durationMs))
        : null;
    const ttft =
      typeof row.ttftMs === "number" && Number.isFinite(row.ttftMs)
        ? Math.max(0, Math.round(row.ttftMs))
        : null;
    const input =
      typeof row.inputTokens === "number" && Number.isFinite(row.inputTokens)
        ? Math.max(0, Math.round(row.inputTokens))
        : 0;
    const output =
      typeof row.outputTokens === "number" && Number.isFinite(row.outputTokens)
        ? Math.max(0, Math.round(row.outputTokens))
        : 0;
    const total =
      typeof row.totalTokens === "number" && Number.isFinite(row.totalTokens)
        ? Math.max(0, Math.round(row.totalTokens))
        : input + output;
    const cached =
      typeof row.cachedInputTokens === "number" &&
      Number.isFinite(row.cachedInputTokens)
        ? Math.max(0, Math.round(row.cachedInputTokens))
        : null;
    const cacheObserved = cached !== null ? input : 0;
    this.db
      .prepare(
        `INSERT INTO daily_usage_rollup (
          day, alias, backend, calls, succeeded, failed, cancelled,
          total_duration_ms, duration_count, max_duration_ms,
          total_ttft_ms, ttft_count,
          input_tokens, output_tokens, total_tokens,
          cached_input_tokens, cache_observed_input_tokens
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(day, alias, backend) DO UPDATE SET
          calls = calls + excluded.calls,
          succeeded = succeeded + excluded.succeeded,
          failed = failed + excluded.failed,
          cancelled = cancelled + excluded.cancelled,
          total_duration_ms = total_duration_ms + excluded.total_duration_ms,
          duration_count = duration_count + excluded.duration_count,
          max_duration_ms = MAX(max_duration_ms, excluded.max_duration_ms),
          total_ttft_ms = total_ttft_ms + excluded.total_ttft_ms,
          ttft_count = ttft_count + excluded.ttft_count,
          input_tokens = input_tokens + excluded.input_tokens,
          output_tokens = output_tokens + excluded.output_tokens,
          total_tokens = total_tokens + excluded.total_tokens,
          cached_input_tokens = cached_input_tokens + excluded.cached_input_tokens,
          cache_observed_input_tokens = cache_observed_input_tokens + excluded.cache_observed_input_tokens`,
      )
      .run(
        row.day,
        row.alias || "unknown",
        row.backend || "unknown",
        1,
        row.status === "succeeded" ? 1 : 0,
        row.status === "failed" ? 1 : 0,
        row.status === "cancelled" ? 1 : 0,
        dur ?? 0,
        dur !== null ? 1 : 0,
        dur ?? 0,
        ttft ?? 0,
        ttft !== null ? 1 : 0,
        input,
        output,
        total,
        cached ?? 0,
        cacheObserved,
      );
  }
  private backfillDailyRollup() {
    const rows = this.db
      .prepare(
        "SELECT timestamp, alias, backend, status, duration_ms, first_content_ms, first_reasoning_ms, input_tokens, output_tokens, total_tokens, cached_input_tokens FROM requests",
      )
      .all() as any[];
    if (!rows.length) return;
    this.db.exec("BEGIN");
    try {
      for (const r of rows) {
        const dt = new Date(r.timestamp);
        if (Number.isNaN(dt.getTime())) continue;
        const ttft =
          typeof r.first_reasoning_ms === "number" &&
          typeof r.first_content_ms === "number"
            ? Math.min(r.first_reasoning_ms, r.first_content_ms)
            : (r.first_content_ms ?? r.first_reasoning_ms ?? null);
        this.upsertRollupRow({
          day: localDayKey(dt),
          alias: r.alias ?? "unknown",
          backend: r.backend ?? "unknown",
          status: r.status ?? "failed",
          durationMs: r.duration_ms ?? null,
          ttftMs: ttft,
          inputTokens: r.input_tokens ?? null,
          outputTokens: r.output_tokens ?? null,
          totalTokens: r.total_tokens ?? null,
          cachedInputTokens: r.cached_input_tokens ?? null,
        });
      }
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  private stmt(sql: string): StatementSync {
    let s = this.stmts.get(sql);
    if (!s) {
      s = this.db.prepare(sql);
      this.stmts.set(sql, s);
    }
    return s;
  }
  private cached<T>(key: string, compute: () => T): T {
    if (this.readCache.has(key)) return this.readCache.get(key) as T;
    if (this.readCache.size >= 64) this.readCache.clear();
    const val = compute();
    this.readCache.set(key, val);
    return val;
  }
  record(r: any) {
    this.readCache.clear();
    const now = r.timestamp ? new Date(r.timestamp) : new Date();
    this.stmt(
      "INSERT INTO requests (id,timestamp,alias,backend,model,status,duration_ms,error_code,input_tokens,output_tokens,ignored_parameters,first_content_ms,first_reasoning_ms,reasoning_chars,error_reason,reasoning_status,backend_timings,request_shape,key_id,key_name,total_tokens,cached_input_tokens,cache_write_input_tokens,reasoning_output_tokens,usage_status,usage_source,tool_round_id,executor_id,task_id,workload,workload_source) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
    )
      .run(
        r.id,
        now.toISOString(),
        r.alias ?? null,
        r.backend ?? null,
        r.model ?? null,
        r.status,
        r.durationMs,
        r.errorCode ?? null,
        r.usage?.inputTokens ?? null,
        r.usage?.outputTokens ?? null,
        JSON.stringify(r.ignoredParameters ?? []),
        r.firstContentMs ?? null,
        r.firstReasoningMs ?? null,
        r.reasoningChars ?? null,
        r.errorReason ?? null,
        r.reasoningStatus ?? null,
        JSON.stringify(r.backendTimings ?? {}),
        JSON.stringify(r.requestShape ?? {}),
        r.keyId ?? null,
        r.keyName ?? null,
        r.usage?.totalTokens ?? null,
        r.usage?.cachedInputTokens ?? null,
        r.usage?.cacheWriteInputTokens ?? null,
        r.usage?.reasoningOutputTokens ?? null,
        r.usageStatus ?? "unavailable",
        r.usage?.source ?? null,
        r.toolRoundId ?? null,
        r.executorId ?? null,
        r.taskId ?? null,
        r.workload ?? null,
        r.workloadSource ?? null,
      );
    const ttft =
      typeof r.firstReasoningMs === "number" &&
      typeof r.firstContentMs === "number"
        ? Math.min(r.firstReasoningMs, r.firstContentMs)
        : (r.firstContentMs ?? r.firstReasoningMs ?? null);
    this.upsertRollupRow({
      day: localDayKey(now),
      alias: r.alias ?? "unknown",
      backend: r.backend ?? "unknown",
      status: r.status ?? "failed",
      durationMs: r.durationMs ?? null,
      ttftMs: ttft,
      inputTokens: r.usage?.inputTokens ?? null,
      outputTokens: r.usage?.outputTokens ?? null,
      totalTokens: r.usage?.totalTokens ?? null,
      cachedInputTokens: r.usage?.cachedInputTokens ?? null,
    });
    // Retain only metadata (max 30 days). No prompts, summary text, tool output, images, credentials or upstream bodies.
    // Daily aggregated totals remain in daily_usage_rollup for long-term activity heatmap.
    this.stmt("DELETE FROM requests WHERE timestamp < ?").run(
      new Date(Date.now() - 30 * 86400000).toISOString(),
    );
  }
  usageAnalytics(days = 365) {
    const span = Math.max(1, Math.min(730, Math.round(Number(days) || 365)));
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const todayKey = localDayKey(today);
    return this.cached(`usageAnalytics:${span}:${todayKey}`, () => {
      const start = new Date(today);
      start.setDate(today.getDate() - (span - 1));
      const fromDay = localDayKey(start);
      const rows = this.stmt(
        "SELECT * FROM daily_usage_rollup WHERE day >= ? ORDER BY day ASC",
      ).all(fromDay) as any[];
    const byDay = new Map<string, any>();
    for (const r of rows) {
      let d = byDay.get(r.day);
      if (!d) {
        d = {
          day: r.day,
          calls: 0,
          succeeded: 0,
          failed: 0,
          cancelled: 0,
          totalDurationMs: 0,
          durationCount: 0,
          maxLatencyMs: 0,
          totalTtftMs: 0,
          ttftCount: 0,
          inputTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          cachedInputTokens: 0,
          cacheObservedInputTokens: 0,
          models: [] as any[],
        };
        byDay.set(r.day, d);
      }
      d.calls += r.calls;
      d.succeeded += r.succeeded;
      d.failed += r.failed;
      d.cancelled += r.cancelled;
      d.totalDurationMs += r.total_duration_ms;
      d.durationCount += r.duration_count;
      d.maxLatencyMs = Math.max(d.maxLatencyMs, r.max_duration_ms);
      d.totalTtftMs += r.total_ttft_ms;
      d.ttftCount += r.ttft_count;
      d.inputTokens += r.input_tokens;
      d.outputTokens += r.output_tokens;
      d.totalTokens += r.total_tokens;
      d.cachedInputTokens += r.cached_input_tokens;
      d.cacheObservedInputTokens += r.cache_observed_input_tokens;
      if (r.alias && r.alias !== "unknown") {
        d.models.push({
          alias: r.alias,
          backend: r.backend,
          calls: r.calls,
          succeeded: r.succeeded,
          failed: r.failed,
          avgLatencyMs: r.duration_count
            ? Math.round(r.total_duration_ms / r.duration_count)
            : 0,
          inputTokens: r.input_tokens,
          outputTokens: r.output_tokens,
          totalTokens: r.total_tokens,
          cachedInputTokens: r.cached_input_tokens,
          cacheObservedInputTokens: r.cache_observed_input_tokens,
        });
      }
    }
    return {
      rangeDays: span,
      today: localDayKey(today),
      days: [...byDay.values()].map((d) => ({
        day: d.day,
        calls: d.calls,
        succeeded: d.succeeded,
        failed: d.failed,
        cancelled: d.cancelled,
        avgLatencyMs: d.durationCount
          ? Math.round(d.totalDurationMs / d.durationCount)
          : 0,
        avgTtftMs: d.ttftCount ? Math.round(d.totalTtftMs / d.ttftCount) : 0,
        maxLatencyMs: d.maxLatencyMs,
        inputTokens: d.inputTokens,
        outputTokens: d.outputTokens,
        totalTokens: d.totalTokens,
        cachedInputTokens: d.cachedInputTokens,
        cacheObservedInputTokens: d.cacheObservedInputTokens,
        models: d.models,
      })),
    };
    });
  }
  privacyStats() {
    const now = new Date();
    const todayStart = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate(),
    );
    const weekStart = new Date(todayStart);
    weekStart.setDate(todayStart.getDate() - 6);
    const rows = this.stmt(
      "SELECT timestamp, request_shape FROM requests WHERE timestamp >= ?",
    ).all(weekStart.toISOString()) as {
      timestamp: string;
      request_shape: string;
    }[];
    const empty = () => ({
      requests: 0,
      hits: 0,
      blocked: 0,
      byRule: {} as Record<string, number>,
    });
    const today = empty();
    const week = empty();
    const todayIso = todayStart.toISOString();
    const add = (target: ReturnType<typeof empty>, shape: any) => {
      if (!shape || typeof shape !== "object" || Array.isArray(shape)) return;
      const enabled =
        shape.privacy_enabled === 1 || shape.privacy_enabled === true;
      const blocked =
        shape.privacy_blocked === 1 || shape.privacy_blocked === true;
      if (!enabled && !blocked) return;
      target.requests += 1;
      if (blocked) target.blocked += 1;
      const hasHits =
        typeof shape.privacy_hits === "number" &&
        Number.isFinite(shape.privacy_hits);
      let ruleTotal = 0;
      for (const rule of PRIVACY_REQUEST_RULES) {
        const value = shape[`privacy_${rule}`];
        if (typeof value !== "number" || !Number.isFinite(value) || value <= 0)
          continue;
        const count = Math.round(value);
        target.byRule[rule] = (target.byRule[rule] ?? 0) + count;
        ruleTotal += count;
      }
      target.hits += hasHits
        ? Math.max(0, Math.round(shape.privacy_hits))
        : ruleTotal;
    };
    for (const row of rows) {
      let shape: any;
      try {
        shape = JSON.parse(row.request_shape || "{}");
      } catch {
        continue;
      }
      add(week, shape);
      if (row.timestamp >= todayIso) add(today, shape);
    }
    return { today, week };
  }
  recent() {
    return this.cached("recent", () =>
      this.stmt("SELECT * FROM requests ORDER BY timestamp DESC LIMIT 100").all(),
    );
  }
  stats(range?: { from?: string; to?: string }): Record<string, unknown> {
    const cacheKey =
      range?.from || range?.to
        ? `stats:${range.from ?? ""}:${range.to ?? ""}`
        : `stats:default:${localDayKey(new Date())}`;
    return this.cached(cacheKey, () => {
      const clauses: string[] = [];
      const params: string[] = [];
      const from =
        range?.from ?? new Date(Date.now() - 30 * 86400000).toISOString();
      if (from) {
        clauses.push("timestamp >= ?");
        params.push(from);
      }
      if (range?.to) {
        clauses.push("timestamp < ?");
        params.push(range.to);
      }
      const where = clauses.length ? " WHERE " + clauses.join(" AND ") : "";
      const summary = this.stmt(
        `SELECT COUNT(*) AS requests,SUM(CASE WHEN status='succeeded' THEN 1 ELSE 0 END) AS succeeded,SUM(CASE WHEN status='failed' THEN 1 ELSE 0 END) AS failed,SUM(CASE WHEN status='cancelled' THEN 1 ELSE 0 END) AS cancelled,AVG(duration_ms) AS average_ms,${usageAggregate} FROM requests${where}`,
      ).get(...params)!;
      const modelWhere = clauses.length
        ? `${where} AND alias IS NOT NULL`
        : " WHERE alias IS NOT NULL";
      const usageByModel = this.stmt(
        `SELECT alias,backend,model,COUNT(*) AS requests,${usageAggregate} FROM requests${modelWhere} GROUP BY alias,backend,model ORDER BY MAX(timestamp) DESC`,
      ).all(...params);
      return { ...summary, usageByModel };
    });
  }
  close() {
    this.db.close();
  }
}
