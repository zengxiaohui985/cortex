import type { DatabaseSync } from "node:sqlite";
import type { PrivacyHit, ProfilePreset, UsageInfo } from "@cortex/contracts";
import { USD_TO_CNY, estimateUsageCostCny } from "./reference-pricing.ts";

export interface RequestLogInput {
  requestId: string;
  apiKeyId?: string | null;
  clientKeyId?: string | null;
  ts?: number;
  alias: string;
  profilePreset: ProfilePreset;
  backendId?: string | null;
  modelRequested: string;
  modelActual?: string | null;
  statusCode: number;
  errorCode?: string | null;
  ttftMs?: number | null;
  durationMs: number;
  usage?: UsageInfo | null;
  decision: Record<string, unknown>;
  privacyHits?: PrivacyHit[] | null;
  toolSummary?: Record<string, unknown> | null;
  cancelReason?: string | null;
}

export interface RequestLogEntry {
  id: string;
  ts: number;
  day: string;
  client: string;
  route: string;
  channel: string | null;
  model: string | null;
  mode: ProfilePreset;
  statusCode: number;
  status: "ok" | "error";
  errorCode: string | null;
  ttftMs: number | null;
  durationMs: number;
  usage: UsageInfo | null;
  decision: Record<string, unknown>;
  privacyHits: PrivacyHit[];
  toolSummary: Record<string, unknown> | null;
  cancelReason: string | null;
}

export function formatDayInTz(ts: number, timeZone: string = "Asia/Shanghai"): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(ts));
  const y = parts.find((p) => p.type === "year")?.value ?? "1970";
  const m = parts.find((p) => p.type === "month")?.value ?? "01";
  const d = parts.find((p) => p.type === "day")?.value ?? "01";
  return `${y}-${m}-${d}`;
}

function safeJsonParse<T>(raw: unknown, fallback: T): T {
  if (raw === null || raw === undefined || raw === "") return fallback;
  try {
    return JSON.parse(String(raw)) as T;
  } catch {
    return fallback;
  }
}

export class RequestStore {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  insert(input: RequestLogInput): void {
    const ts = input.ts ?? Date.now();
    const day = formatDayInTz(ts);
    this.db
      .prepare(
        `INSERT INTO request_logs (
          request_id, api_key_id, client_key_id, ts, day, alias, profile_preset,
          backend_id, model_requested, model_actual, status_code, error_code,
          ttft_ms, duration_ms, usage_json, decision_json, privacy_hits_json,
          tool_summary_json, cancel_reason
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.requestId,
        input.apiKeyId ?? null,
        input.clientKeyId ?? null,
        ts,
        day,
        input.alias,
        input.profilePreset,
        input.backendId ?? null,
        input.modelRequested,
        input.modelActual ?? null,
        input.statusCode,
        input.errorCode ?? null,
        input.ttftMs ?? null,
        Math.max(0, Math.round(input.durationMs)),
        input.usage ? JSON.stringify(input.usage) : null,
        JSON.stringify(input.decision),
        input.privacyHits && input.privacyHits.length ? JSON.stringify(input.privacyHits) : null,
        input.toolSummary ? JSON.stringify(input.toolSummary) : null,
        input.cancelReason ?? null,
      );
  }

  private mapRow(r: Record<string, unknown>): RequestLogEntry {
    const statusCode = Number(r.status_code);
    const cancelReason = (r.cancel_reason as string | null) ?? null;
    const isOk = statusCode < 400 && cancelReason === null;
    return {
      id: String(r.request_id),
      ts: Number(r.ts),
      day: String(r.day),
      client: String(r.client_name || r.client_key_id || "local"),
      route: String(r.alias),
      channel: (r.backend_id as string | null) ?? null,
      model: (r.model_actual as string | null) ?? (r.model_requested as string | null) ?? null,
      mode: r.profile_preset as ProfilePreset,
      statusCode,
      status: isOk ? "ok" : "error",
      errorCode: (r.error_code as string | null) ?? null,
      ttftMs: r.ttft_ms == null ? null : Number(r.ttft_ms),
      durationMs: Number(r.duration_ms),
      usage: safeJsonParse<UsageInfo | null>(r.usage_json, null),
      decision: safeJsonParse<Record<string, unknown>>(r.decision_json, {}),
      privacyHits: safeJsonParse<PrivacyHit[]>(r.privacy_hits_json, []),
      toolSummary: safeJsonParse<Record<string, unknown> | null>(r.tool_summary_json, null),
      cancelReason,
    };
  }

  list(opts?: {
    search?: string;
    mode?: string;
    limit?: number;
    offset?: number;
    cursorTs?: number;
    cursorId?: string;
  }): { items: RequestLogEntry[]; total: number; nextCursor?: { ts: number; id: string } } {
    const where: string[] = [];
    const params: Array<string | number> = [];

    if (opts?.mode && opts.mode !== "all") {
      where.push("l.profile_preset = ?");
      params.push(opts.mode);
    }
    if (opts?.search && opts.search.trim()) {
      const escaped = opts.search.trim().toLowerCase().replace(/[\\%_]/g, "\\$&");
      const like = `%${escaped}%`;
      where.push(
        "(LOWER(l.alias) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(l.model_actual,'')) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(l.backend_id,'')) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(k.name,'')) LIKE ? ESCAPE '\\')",
      );
      params.push(like, like, like, like);
    }

    const countSql = `SELECT COUNT(*) AS cnt FROM request_logs l LEFT JOIN api_keys k ON k.id = l.api_key_id${where.length ? " WHERE " + where.join(" AND ") : ""}`;
    const totalRow = this.db.prepare(countSql).get(...params) as { cnt: number };

    const keysetWhere = [...where];
    const keysetParams = [...params];
    const hasCursor = opts?.cursorTs != null && Boolean(opts?.cursorId);
    if (hasCursor) {
      keysetWhere.push("(l.ts < ? OR (l.ts = ? AND l.request_id < ?))");
      keysetParams.push(opts!.cursorTs!, opts!.cursorTs!, opts!.cursorId!);
    }

    const limit = Math.min(200, Math.max(1, opts?.limit ?? 50));
    const offset = hasCursor ? 0 : Math.max(0, Math.floor(opts?.offset ?? 0));
    const sql = `
      SELECT l.*, k.name AS client_name
      FROM request_logs l
      LEFT JOIN api_keys k ON k.id = l.api_key_id
      ${keysetWhere.length ? "WHERE " + keysetWhere.join(" AND ") : ""}
      ORDER BY l.ts DESC, l.request_id DESC
      LIMIT ?${hasCursor ? "" : " OFFSET ?"}
    `;
    const queryParams = hasCursor ? [...keysetParams, limit] : [...keysetParams, limit, offset];
    const rows = this.db.prepare(sql).all(...queryParams) as Array<Record<string, unknown>>;
    const items = rows.map((r) => this.mapRow(r));
    const last = items[items.length - 1];
    return {
      items,
      total: totalRow.cnt,
      ...(items.length === limit && last ? { nextCursor: { ts: last.ts, id: last.id } } : {}),
    };
  }

  getById(id: string): RequestLogEntry | null {
    const row = this.db
      .prepare(
        `SELECT l.*, k.name AS client_name FROM request_logs l LEFT JOIN api_keys k ON k.id = l.api_key_id WHERE l.request_id = ?`,
      )
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapRow(row) : null;
  }

  getOverviewStats(day: string = formatDayInTz(Date.now())): {
    todayRequests: number;
    failedRequests: number;
    successRate: number;
    avgTtftMs: number;
    hourlySeries: number[];
  } {
    // Uses idx_request_logs_day; excludes SSE mid-stream cancels from success count
    const row = this.db
      .prepare(
        `SELECT
           COUNT(*) AS total,
           SUM(CASE WHEN status_code < 400 AND cancel_reason IS NULL THEN 1 ELSE 0 END) AS ok_cnt,
           AVG(CASE WHEN ttft_ms IS NOT NULL THEN ttft_ms END) AS avg_ttft
         FROM request_logs
         WHERE day = ?`,
      )
      .get(day) as { total: number; ok_cnt: number | null; avg_ttft: number | null };

    const total = Number(row.total || 0);
    const ok = Number(row.ok_cnt || 0);
    const successRate = total === 0 ? 0 : Number(((ok / total) * 100).toFixed(1));
    const now = Date.now();
    const start = now - 12 * 3_600_000;
    const hourlySeries = new Array<number>(12).fill(0);
    const hrRows = this.db
      .prepare(
        `SELECT CAST((ts - ?) / 3600000 AS INTEGER) AS bucket, COUNT(*) AS cnt
         FROM request_logs
         WHERE ts >= ? AND ts < ?
         GROUP BY bucket`,
      )
      .all(start, start, now) as Array<{ bucket: number; cnt: number }>;
    for (const hr of hrRows) {
      const b = Number(hr.bucket);
      if (b >= 0 && b < 12) hourlySeries[b] = Number(hr.cnt || 0);
    }

    return {
      todayRequests: total,
      failedRequests: Math.max(0, total - ok),
      successRate,
      avgTtftMs: row.avg_ttft ? Math.round(row.avg_ttft) : 0,
      hourlySeries,
    };
  }

  countByAlias(): Map<string, number> {
    const rows = this.db
      .prepare("SELECT alias, COUNT(*) AS cnt FROM request_logs GROUP BY alias")
      .all() as Array<{ alias: string; cnt: number }>;
    const counts = new Map<string, number>();
    for (const r of rows) {
      counts.set(String(r.alias), Number(r.cnt || 0));
    }
    return counts;
  }

  getChannelMetrics(
    days: number = 7,
  ): Map<string, { latencyMs: number | null; successRate: number | null; totalRequests: number }> {
    const sinceTs = Date.now() - days * 86_400_000;
    const rows = this.db
      .prepare(
        `SELECT
           backend_id,
           COUNT(*) AS total,
           SUM(CASE WHEN status_code < 400 AND cancel_reason IS NULL THEN 1 ELSE 0 END) AS ok_cnt,
           AVG(CASE WHEN status_code < 400 THEN COALESCE(ttft_ms, duration_ms) END) AS avg_lat
         FROM request_logs
         WHERE ts >= ? AND backend_id IS NOT NULL
         GROUP BY backend_id`,
      )
      .all(sinceTs) as Array<{
      backend_id: string;
      total: number;
      ok_cnt: number | null;
      avg_lat: number | null;
    }>;

    const map = new Map<
      string,
      { latencyMs: number | null; successRate: number | null; totalRequests: number }
    >();
    for (const r of rows) {
      const total = Number(r.total || 0);
      if (total <= 0) continue;
      const ok = Number(r.ok_cnt || 0);
      map.set(String(r.backend_id), {
        latencyMs: r.avg_lat == null ? null : Math.round(Number(r.avg_lat)),
        successRate: Number(((ok / total) * 100).toFixed(1)),
        totalRequests: total,
      });
    }
    return map;
  }

  getUsageReport(
    range: "1d" | "7d" | "30d",
    group: "channel" | "model",
    channelNames?: ReadonlyMap<string, string>,
    now: number = Date.now(),
  ) {
    const spanDays = range === "1d" ? 0 : range === "30d" ? 29 : 6;
    const startDay = formatDayInTz(now - spanDays * 86_400_000);
    const rows = this.db
      .prepare(
        `SELECT l.ts, l.backend_id, l.model_actual, l.model_requested, l.usage_json, k.name AS client_name
         FROM request_logs l
         LEFT JOIN api_keys k ON k.id = l.api_key_id
         WHERE l.day >= ?`,
      )
      .all(startDay) as Array<{
      ts: number;
      backend_id: string | null;
      model_actual: string | null;
      model_requested: string;
      usage_json: string | null;
      client_name: string | null;
    }>;

    let totalIn = 0;
    let totalOut = 0;
    let totalCached = 0;
    let totalCostCny = 0;
    let unroutedFailedRequests = 0;

    const clientTotals = new Map<string, number>();
    const groupMap = new Map<
      string,
      { id: string; name: string; reqs: number; inp: number; out: number; cached: number; costCny: number; hasPrice: boolean }
    >();

    for (const r of rows) {
      const usage = safeJsonParse<UsageInfo | null>(r.usage_json, null);
      const inp = usage?.promptTokens ?? 0;
      const out = usage?.completionTokens ?? 0;
      const cached = usage?.cachedTokens ?? 0;
      const modelId = r.model_actual || r.model_requested;
      const est = estimateUsageCostCny(modelId, usage);

      totalIn += inp;
      totalOut += out;
      totalCached += cached;
      if (est !== null) {
        totalCostCny += est;
      }

      const clientName = r.client_name || "local";
      clientTotals.set(clientName, (clientTotals.get(clientName) ?? 0) + inp + out);

      if (!r.backend_id) {
        unroutedFailedRequests += 1;
        if (group === "channel" || (inp === 0 && out === 0)) {
          continue;
        }
      }

      const gKey = group === "model" ? modelId : r.backend_id!;
      const gName =
        group === "model"
          ? modelId
          : channelNames?.get(r.backend_id!) ?? r.backend_id!;
      const cur = groupMap.get(gKey) ?? {
        id: gKey,
        name: gName,
        reqs: 0,
        inp: 0,
        out: 0,
        cached: 0,
        costCny: 0,
        hasPrice: false,
      };
      cur.reqs += 1;
      cur.inp += inp;
      cur.out += out;
      cur.cached += cached;
      if (est !== null) {
        cur.hasPrice = true;
        cur.costCny += est;
      }
      groupMap.set(gKey, cur);
    }

    const totalTokens = totalIn + totalOut;
    const cacheHitPct = totalIn > 0 ? Number(((totalCached / totalIn) * 100).toFixed(1)) : 0;

    const clients = [...clientTotals.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([name, tokens]) => ({
        name,
        tokens,
        pct: totalTokens > 0 ? Math.round((tokens / totalTokens) * 100) : 0,
      }));

    const items = [...groupMap.values()]
      .sort((a, b) => b.reqs - a.reqs)
      .map((g) => ({
        id: g.id,
        name: g.name,
        reqs: g.reqs,
        inp: g.inp,
        out: g.out,
        cached: g.cached,
        cachePct: g.inp > 0 ? Math.round((g.cached / g.inp) * 100) : 0,
        costCny: g.hasPrice ? Number(g.costCny.toFixed(4)) : null,
      }));

    return {
      range,
      group,
      currency: "CNY",
      fxRateUsdCny: USD_TO_CNY,
      totalRequests: rows.length,
      unroutedFailedRequests,
      totalTokens,
      inputTokens: totalIn,
      outputTokens: totalOut,
      cachedTokens: totalCached,
      cacheHitPct,
      estimatedCostCny: Number(totalCostCny.toFixed(4)),
      clients,
      items,
    };
  }

  getDailyActivity(days: number = 365, now: number = Date.now()) {
    const spanDays = Math.max(1, Math.min(730, Math.round(days) || 365));
    const endDay = formatDayInTz(now);
    const startDay = formatDayInTz(now - (spanDays - 1) * 86_400_000);
    const rows = this.db
      .prepare(
        `SELECT day, model_actual, model_requested, usage_json
         FROM request_logs
         WHERE day >= ? AND day <= ?`,
      )
      .all(startDay, endDay) as Array<{
      day: string;
      model_actual: string | null;
      model_requested: string;
      usage_json: string | null;
    }>;

    const byDay = new Map<
      string,
      {
        day: string;
        requests: number;
        inputTokens: number;
        outputTokens: number;
        cachedTokens: number;
        totalTokens: number;
        costCny: number;
      }
    >();

    let totalRequests = 0;
    let totalTokens = 0;
    let totalCostCny = 0;

    for (const r of rows) {
      const usage = safeJsonParse<UsageInfo | null>(r.usage_json, null);
      const inp = usage?.promptTokens ?? 0;
      const out = usage?.completionTokens ?? 0;
      const cached = usage?.cachedTokens ?? 0;
      const tok = inp + out;
      const modelId = r.model_actual || r.model_requested;
      const est = estimateUsageCostCny(modelId, usage) ?? 0;

      totalRequests += 1;
      totalTokens += tok;
      totalCostCny += est;

      const cur = byDay.get(r.day) ?? {
        day: r.day,
        requests: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedTokens: 0,
        totalTokens: 0,
        costCny: 0,
      };
      cur.requests += 1;
      cur.inputTokens += inp;
      cur.outputTokens += out;
      cur.cachedTokens += cached;
      cur.totalTokens += tok;
      cur.costCny += est;
      byDay.set(r.day, cur);
    }

    const dayItems = [...byDay.values()]
      .sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0))
      .map((d) => ({
        ...d,
        costCny: Number(d.costCny.toFixed(4)),
      }));

    let maxDayTokens = 0;
    for (const d of dayItems) {
      if (d.totalTokens > maxDayTokens) maxDayTokens = d.totalTokens;
    }

    return {
      startDay,
      endDay,
      spanDays,
      activeDays: dayItems.length,
      totalRequests,
      totalTokens,
      totalCostCny: Number(totalCostCny.toFixed(4)),
      maxDayTokens,
      days: dayItems,
    };
  }
}
