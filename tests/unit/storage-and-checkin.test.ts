import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CheckinStore,
  ConfigStore,
  PUBLIC_REFERENCE_PRICES,
  USD_TO_CNY,
  estimateUsageCostCny,
  listCoreTables,
  matchReferencePrice,
  openCortexDatabase,
  RequestStore,
  SwrCache,
} from "@cortex/storage";
import { CheckinService } from "@cortex/control-plane";

describe("SQLite 10 tables, checkin CHECK constraints & real success rate", () => {
  it("creates strictly 10 core tables (no dead tables) and uses idx_request_logs_day", () => {
    const db = openCortexDatabase(":memory:");
    const tables = listCoreTables(db);
    assert.equal(tables.length, 10, "Expected 10 tables, got: " + tables.join(","));
    assert.ok(!tables.includes("tool_ledger"), "tool_ledger must be deleted");
    assert.ok(!tables.includes("workspace_roots"), "workspace_roots must be deleted");
    assert.ok(!tables.includes("scope_grants"), "scope_grants must be deleted");
    assert.ok(!tables.includes("quota_snapshots"), "quota_snapshots must be deleted");

    const plan = db
      .prepare("EXPLAIN QUERY PLAN SELECT COUNT(*) FROM request_logs WHERE day = ?")
      .all("2026-12-29") as Array<{ detail: string }>;
    assert.ok(
      plan.some((p) => p.detail.includes("idx_request_logs_day")),
      "Expected query plan to use idx_request_logs_day, got: " + JSON.stringify(plan),
    );
    db.close();
  });

  it("enforces desktop_started non-final CHECK constraint", () => {
    const db = openCortexDatabase(":memory:");
    const ci = new CheckinStore(db);

    // PhanthyWork desktop_started must never be final=1 or earn points
    ci.record("2026-12-29", "phanthy", "default", {
      status: "desktop_started",
      final: true, // store forces 0
      earnedPoints: 50, // store forces 0
    });
    const rec = ci.get("2026-12-29", "phanthy");
    assert.equal(rec?.final, false);
    assert.equal(rec?.earnedPoints, 0);

    // Direct SQL violating CHECK must fail
    assert.throws(() => {
      db.prepare(
        "INSERT INTO checkin_records (day, channel_id, account_key, status, final, earned_points, created_at, updated_at) VALUES ('2026-12-30', 'phanthy', 'default', 'desktop_started', 1, 0, 1, 1)",
      ).run();
    });
    db.close();
  });

  it("computes real successRate (0 on empty table, excludes cancelled SSE 200)", () => {
    const db = openCortexDatabase(":memory:");
    const rs = new RequestStore(db);
    assert.equal(rs.getOverviewStats("2026-12-29").successRate, 0);

    const ts = new Date("2026-12-29T12:00:00+08:00").getTime();
    rs.insert({
      requestId: "r1", ts, alias: "daily", profilePreset: "enhanced", modelRequested: "daily",
      statusCode: 200, durationMs: 500, ttftMs: 120, decision: {},
    });
    rs.insert({
      requestId: "r2", ts: ts + 1000, alias: "daily", profilePreset: "enhanced", modelRequested: "daily",
      statusCode: 200, durationMs: 800, ttftMs: 150, cancelReason: "client_aborted", decision: {},
    });
    const stats = rs.getOverviewStats("2026-12-29");
    assert.equal(stats.todayRequests, 2);
    assert.equal(stats.failedRequests, 1);
    assert.equal(stats.successRate, 50);
    db.close();
  });

  it("maps usage report channels to brand names, excludes unrouted failures, and returns cached tokens", () => {
    const db = openCortexDatabase(":memory:");
    const rs = new RequestStore(db);
    const ts = Date.now();
    rs.insert({
      requestId: "u1", ts, alias: "glm", profilePreset: "enhanced", backendId: "phanthy",
      modelRequested: "glm", modelActual: "glm-5.3-flash", statusCode: 200, durationMs: 200,
      usage: { promptTokens: 1000, completionTokens: 50, totalTokens: 1050, cachedTokens: 800 },
      decision: {},
    });
    rs.insert({
      requestId: "u2", ts: ts + 100, alias: "glm", profilePreset: "enhanced", backendId: null,
      modelRequested: "glm", statusCode: 503, errorCode: "channel_unavailable", durationMs: 10,
      decision: {},
    });
    const names = new Map([["phanthy", "PhanthyWork"]]);
    const report = rs.getUsageReport("7d", "channel", names);
    assert.equal(report.totalRequests, 2);
    assert.equal(report.unroutedFailedRequests, 1);
    assert.equal(report.items.length, 1);
    assert.equal(report.items[0].id, "phanthy");
    assert.equal(report.items[0].name, "PhanthyWork");
    assert.equal(report.items[0].cached, 800);
    assert.equal(report.items[0].cachePct, 80);
    // GLM-5.3-Flash: 200 uncached * 0.80 + 800 cached * 0.23 + 50 out * 2.80 per 1M = 0.000484 CNY
    assert.equal(report.currency, "CNY");
    assert.equal(report.fxRateUsdCny, USD_TO_CNY);
    assert.equal(report.estimatedCostCny, 0.0005);
    assert.equal(report.items[0].costCny, 0.0005);
    db.close();
  });

  it("filters usage reports by Asia/Shanghai calendar days for 1d, 7d, and 30d", () => {
    const db = openCortexDatabase(":memory:");
    const rs = new RequestStore(db);
    const now = Date.parse("2026-12-30T00:50:00+08:00");
    const todayTs = Date.parse("2026-12-30T00:10:00+08:00");
    const yesterdayTs = Date.parse("2026-12-29T23:30:00+08:00"); // < 24h ago, previous calendar day
    const eightDaysAgoTs = Date.parse("2026-12-22T12:00:00+08:00");

    for (const [id, ts] of [
      ["d-today", todayTs],
      ["d-yesterday", yesterdayTs],
      ["d-8d", eightDaysAgoTs],
    ] as const) {
      rs.insert({
        requestId: id,
        ts,
        alias: "test",
        profilePreset: "enhanced",
        backendId: "phanthy",
        modelRequested: "glm",
        modelActual: "glm-5.3-flash",
        statusCode: 200,
        durationMs: 100,
        usage: { promptTokens: 100, completionTokens: 10, totalTokens: 110 },
        decision: {},
      });
    }

    assert.equal(rs.getUsageReport("1d", "channel", undefined, now).totalRequests, 1);
    assert.equal(rs.getUsageReport("7d", "channel", undefined, now).totalRequests, 2);
    assert.equal(rs.getUsageReport("30d", "channel", undefined, now).totalRequests, 3);
    db.close();
  });

  it("aggregates 365-day daily token activity and excludes records older than 365 days", () => {
    const db = openCortexDatabase(":memory:");
    const rs = new RequestStore(db);
    const now = Date.parse("2026-12-30T01:00:00+08:00");
    const day1 = Date.parse("2026-12-29T18:00:00+08:00");
    const day2a = Date.parse("2026-12-30T00:10:00+08:00");
    const day2b = Date.parse("2026-12-30T00:40:00+08:00");
    const tooOld = Date.parse("2025-12-20T12:00:00+08:00");

    for (const [id, ts, prompt, completion, cached] of [
      ["a1", day1, 1000, 100, 200],
      ["a2", day2a, 2000, 200, 500],
      ["a3", day2b, 500, 50, 100],
      ["a-old", tooOld, 9000, 900, 0],
    ] as const) {
      rs.insert({
        requestId: id,
        ts,
        alias: "glm",
        profilePreset: "enhanced",
        backendId: "phanthy",
        modelRequested: "glm",
        modelActual: "glm-5.3-flash",
        statusCode: 200,
        durationMs: 120,
        usage: { promptTokens: prompt, completionTokens: completion, totalTokens: prompt + completion, cachedTokens: cached },
        decision: {},
      });
    }

    const act = rs.getDailyActivity(365, now);
    assert.equal(act.spanDays, 365);
    assert.equal(act.endDay, "2026-12-30");
    assert.equal(act.activeDays, 2);
    assert.equal(act.totalRequests, 3);
    assert.equal(act.totalTokens, 3850);
    assert.equal(act.maxDayTokens, 2750);
    assert.equal(act.days.length, 2);
    assert.equal(act.days[0].day, "2026-12-29");
    assert.equal(act.days[0].requests, 1);
    assert.equal(act.days[0].totalTokens, 1100);
    assert.equal(act.days[1].day, "2026-12-30");
    assert.equal(act.days[1].requests, 2);
    assert.equal(act.days[1].totalTokens, 2750);
    assert.equal(act.days[1].cachedTokens, 600);
    assert.ok(act.totalCostCny > 0);
    db.close();
  });

  it("loads all 69 unified RMB API prices, matches longest-first, applies long-context tiers, and bills null-cache at input rate", () => {
    assert.equal(PUBLIC_REFERENCE_PRICES.length, 69);
    assert.equal(USD_TO_CNY, 6.706);

    assert.equal(matchReferencePrice("deepseek-v4.1-flash-1214")?.canonicalName, "deepseek-flash (V4.1)");
    assert.equal(matchReferencePrice("phanthy/glm-5.3-flash")?.canonicalName, "GLM-5.3-Flash");
    assert.equal(matchReferencePrice("GLM-5.3-FlashX")?.canonicalName, "GLM-5.3-FlashX");
    assert.equal(matchReferencePrice("MiniMax-M4")?.canonicalName, "MiniMax-M4");
    assert.equal(matchReferencePrice("MiniMax-M4-Highspeed")?.canonicalName, "MiniMax-M4-Highspeed");
    assert.equal(matchReferencePrice("xiaomi/mimo-v2.6-pro")?.canonicalName, "mimo-v2.6-pro");
    assert.equal(matchReferencePrice("mimo-v2.6-flash")?.canonicalName, "mimo-v2.6-flash");
    assert.equal(matchReferencePrice("unknown-private-model"), null);

    // Xiaomi MiMo: pro (¥3/¥6, cache ¥0.025) & flash (¥1/¥2, cache ¥0.02)
    assert.equal(
      estimateUsageCostCny("mimo-v2.6-pro", {
        promptTokens: 1_500_000,
        cachedTokens: 500_000,
        completionTokens: 200_000,
        totalTokens: 1_700_000,
      }),
      4.2125, // 1M * 3 + 0.5M * 0.025 + 0.2M * 6 = 3 + 0.0125 + 1.2
    );
    assert.equal(
      estimateUsageCostCny("mimo-v2.6-flash", {
        promptTokens: 1_500_000,
        cachedTokens: 500_000,
        completionTokens: 200_000,
        totalTokens: 1_700_000,
      }),
      1.41, // 1M * 1 + 0.5M * 0.02 + 0.2M * 2 = 1 + 0.01 + 0.4
    );

    // Overseas USD -> CNY conversion: gpt-6.3-astra 1M uncached = $8 * 6.706 = ¥53.648
    assert.equal(
      estimateUsageCostCny("gpt-6.3-astra", { promptTokens: 1_000_000, completionTokens: 0, totalTokens: 1_000_000 }),
      107.296, // >272K tier: $16 * 6.706
    );
    assert.equal(
      estimateUsageCostCny("gpt-6.3-astra", { promptTokens: 100_000, completionTokens: 0, totalTokens: 100_000 }),
      5.3648, // <=272K tier: $8 * 6.706 * 0.1
    );

    // Long-context tier jump: GLM-5 >=32K jumps from ¥4/¥18 to ¥6/¥22
    assert.equal(
      estimateUsageCostCny("glm-5", { promptTokens: 10_000, completionTokens: 0, totalTokens: 10_000 }),
      0.04,
    );
    assert.equal(
      estimateUsageCostCny("glm-5", { promptTokens: 40_000, completionTokens: 0, totalTokens: 40_000 }),
      0.24,
    );

    // Null cache price falls back to standard input price (qwen4-max: ¥10/M)
    assert.equal(
      estimateUsageCostCny("qwen4-max", { promptTokens: 1_000_000, completionTokens: 0, cachedTokens: 500_000, totalTokens: 1_000_000 }),
      10,
    );
  });

  it("schedules independent per-channel random auto-checkin times, persists across reads, rolls to tomorrow on claim, and fires one-shot timers", async () => {
    const db = openCortexDatabase(":memory:");
    const config = new ConfigStore(db);
    const ciStore = new CheckinStore(db);
    config.setCheckinSchedule({
      time: "10:00",
      randomWindowMinutes: 120,
      timezone: "Asia/Shanghai",
      autoOnStartup: true,
    });
    config.upsertChannelSetting("trae-bridge", { enabled: true, autoCheckin: true });
    config.upsertChannelSetting("lobsterai", { enabled: true, autoCheckin: true });
    config.upsertChannelSetting("qoder", { enabled: true, autoCheckin: true });

    const claimedCalls: string[] = [];
    const makeDesc = (id: string) => ({
      id,
      catalogId: id,
      name: id,
      family: "HTTP" as const,
      singleton: true,
      supportedPresets: ["enhanced" as const],
      toolPolicies: ["nativeHttp" as const],
      hostExec: false,
      nativeHttp: true,
      checkinMode: "auto" as const,
      filterSelfSkills: false,
      icon: "",
    });
    const registry = {
      get: (id: string) => (["trae-bridge", "lobsterai", "qoder"].includes(id) ? { descriptor: makeDesc(id), execute: async function* () {} } : undefined),
      getAdmin: (id: string) => ({
        probe: async () => ({ ok: id !== "qoder", latencyMs: 1 }),
        getAuthStatus: async () => ({ authenticated: id !== "qoder", accountLabel: id }),
        getQuota: async () => ({ type: "usage_only" as const, label: "ok", detail: "" }),
        listCatalogModels: async () => [],
        runCheckin: async () => {
          claimedCalls.push(id);
          return { status: "claimed" as const, final: true, earnedPoints: 20 };
        },
      }),
      list: () => [],
    };

    const rands = [0.1, 0.8, 0.5, 0.3, 0.6];
    let rIdx = 0;
    const baseNow = new Date("2026-12-29T18:00:00+08:00").getTime();
    const svc = new CheckinService(registry, config, ciStore, {
      now: () => baseNow,
      random: () => rands[rIdx++ % rands.length],
    });

    const trae1 = svc.getStatusForChannel("trae-bridge").nextCheckinAt!;
    const lb1 = svc.getStatusForChannel("lobsterai").nextCheckinAt!;
    assert.notEqual(trae1, lb1, "Each channel must get its own independent randomized time");
    assert.equal(svc.getStatusForChannel("trae-bridge").nextCheckinAt, trae1, "Persisted slot must not re-roll on refresh");
    assert.equal(svc.getStatusForChannel("lobsterai").nextCheckinAt, lb1);

    // Reroll updates unfired plans
    svc.rescheduleAll({ rerollUnfired: true });
    const traeRerolled = svc.getStatusForChannel("trae-bridge").nextCheckinAt!;
    assert.notEqual(traeRerolled, trae1);

    // Start one-shot scheduler: due (autoOnStartup=true) authenticated channels fire, unauthenticated qoder does NOT record failure
    svc.startScheduler();
    await new Promise((r) => setTimeout(r, 1_800));
    svc.stopScheduler();

    assert.ok(claimedCalls.includes("trae-bridge"));
    assert.ok(claimedCalls.includes("lobsterai"));
    assert.ok(!claimedCalls.includes("qoder"), "Unauthenticated/unadapted channel must not run claim");
    assert.equal(ciStore.get("2026-12-29", "qoder"), null);
    assert.equal(ciStore.get("2026-12-29", "trae-bridge")?.status, "claimed");

    const traeNextPlan = config.getCheckinChannelPlan("trae-bridge");
    assert.equal(traeNextPlan?.day, "2026-12-30", "Claimed channel must immediately roll to tomorrow");
    db.close();
  });

  it("SwrCache returns stale value immediately while refreshing in background", async () => {
    const cache = new SwrCache<number>(50);
    let calls = 0;
    const v1 = await cache.getOrFetch("k", async () => {
      calls += 1;
      return 1;
    }, { now: 1_000 });
    assert.equal(v1, 1);
    assert.equal(calls, 1);
    assert.equal(cache.getStale("k"), 1);

    // Expired call must return stale (1) immediately without waiting for slow refresh (2)
    let resolveRefresh: ((n: number) => void) | null = null;
    const v2 = await cache.getOrFetch(
      "k",
      () =>
        new Promise<number>((resolve) => {
          calls += 1;
          resolveRefresh = resolve;
        }),
      { now: Date.now() + 10_000 },
    );
    assert.equal(v2, 1);
    assert.equal(calls, 2);

    resolveRefresh!(2);
    await new Promise((r) => setTimeout(r, 15));
    const v3 = await cache.getOrFetch("k", async () => 3, { now: Date.now() });
    assert.equal(v3, 2);
  });

  it("SwrCache ttlForValue applies short TTL to degraded values and normal TTL to healthy values", async () => {
    const cache = new SwrCache<{ ok: boolean; v: number }>(60_000);
    let calls = 0;
    const fetcher = async () => {
      calls += 1;
      return calls === 1 ? { ok: false, v: 1 } : { ok: true, v: 2 };
    };
    const ttlForValue = (x: { ok: boolean }) => (x.ok ? 60_000 : 80);

    const first = await cache.getOrFetch("k", fetcher, { ttlForValue });
    assert.deepEqual(first, { ok: false, v: 1 });
    assert.equal(calls, 1);

    await new Promise((r) => setTimeout(r, 120));
    const stale = await cache.getOrFetch("k", fetcher, { ttlForValue });
    assert.deepEqual(stale, { ok: false, v: 1 });

    await new Promise((r) => setTimeout(r, 30));
    assert.equal(calls, 2);

    const fresh = await cache.getOrFetch("k", fetcher, { ttlForValue });
    assert.deepEqual(fresh, { ok: true, v: 2 });
    assert.equal(calls, 2);
  });

  it("schedules desktop_launch_only auto-checkin, runs silentAutoClose when offline, and skips when disabled", async () => {
    const db = openCortexDatabase(":memory:");
    const config = new ConfigStore(db);
    const ciStore = new CheckinStore(db);
    const nowMs = new Date("2026-12-30T10:00:00+08:00").getTime();
    config.setCheckinSchedule({
      time: "10:00",
      randomWindowMinutes: 0,
      timezone: "Asia/Shanghai",
      autoOnStartup: true,
    });
    config.upsertChannelSetting("phanthy", { enabled: true, autoCheckin: false });

    const seenOpts: Array<{ silentAutoClose?: boolean; confirmDesktopLaunch?: boolean }> = [];
    const registry = {
      get: (id: string) =>
        id === "phanthy"
          ? {
              descriptor: {
                id: "phanthy",
                catalogId: "phanthy",
                name: "PhanthyWork",
                family: "Codeo" as const,
                singleton: true,
                supportedPresets: ["enhanced" as const],
                toolPolicies: ["nativeHttp" as const],
                hostExec: false,
                nativeHttp: true,
                checkinMode: "desktop_launch_only" as const,
                filterSelfSkills: true,
                icon: "",
              },
              execute: async function* () {},
            }
          : undefined,
      getAdmin: (id: string) =>
        id === "phanthy"
          ? {
              probe: async () => ({ ok: false, latencyMs: 1 }),
              getAuthStatus: async () => ({ authenticated: false, accountLabel: "桌面端未启动" }),
              getQuota: async () => ({ type: "usage_only" as const, label: "桌面端未启动", detail: "" }),
              listCatalogModels: async () => [],
              runCheckin: async (opts: { silentAutoClose?: boolean; confirmDesktopLaunch?: boolean }) => {
                seenOpts.push(opts);
                return { status: "desktop_started" as const, final: false, earnedPoints: 0 };
              },
            }
          : undefined,
      list: () => [],
    };

    const svc = new CheckinService(registry, config, ciStore, {
      now: () => nowMs,
      random: () => 0,
    });
    assert.equal(svc.getStatusForChannel("phanthy").nextCheckinAt, null);
    assert.equal(svc.getStatusForChannel("phanthy").autoCheckin, false);

    config.upsertChannelSetting("phanthy", { enabled: true, autoCheckin: true });
    svc.startScheduler();
    try {
      const scheduled = svc.getStatusForChannel("phanthy").nextCheckinAt;
      assert.ok(scheduled !== null);
      await new Promise((r) => setTimeout(r, 1700));
      assert.equal(seenOpts.length, 1);
      assert.equal(seenOpts[0].silentAutoClose, true);
      assert.equal(seenOpts[0].confirmDesktopLaunch, true);

      const status = svc.getStatusForChannel("phanthy");
      assert.equal(status.checkinStatus, "launched");
      assert.ok((status.nextCheckinAt ?? 0) > nowMs, "should roll nextCheckinAt to tomorrow");
    } finally {
      svc.stopScheduler();
      db.close();
    }
  });
});
