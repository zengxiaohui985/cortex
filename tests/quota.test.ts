import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import {
  codexQuota,
  antigravityQuota,
  phanthyCreditQuota,
  workBuddyCreditQuota,
  QuotaService,
} from "../packages/core/quota.ts";
import {
  readCodexQuota,
  readPhanthyCredits,
  readWorkBuddyCredits,
} from "../packages/backend-adapters/quota.ts";
import { fetchPhanthyCloudCredits } from "../packages/backend-adapters/phanthywork/credits.mjs";
import { createGateway } from "../apps/gateway/main.ts";

test("Codex uses real window durations, Unix seconds and distinct multi-buckets without double counting", () => {
  const bucket = {
    limitId: "codex",
    planType: "plus",
    primary: { usedPercent: 17, windowDurationMins: 300, resetsAt: 1796209509 },
    secondary: {
      usedPercent: 3,
      windowDurationMins: 10080,
      resetsAt: 1796796309,
    },
    secret: "PRIVATE",
  };
  const q = codexQuota({
    rateLimits: bucket,
    rateLimitsByLimitId: {
      codex: bucket,
      other: {
        limitId: "other",
        primary: { usedPercent: 0, windowDurationMins: 60 },
      },
    },
    account: { email: "PRIVATE" },
  });
  assert.equal(q.groups.length, 2);
  assert.deepEqual(
    q.groups[0].windows.map((w) => [w.label, w.remainingPercent]),
    [
      ["5 小时额度", 83],
      ["每周额度", 97],
    ],
  );
  assert.equal(Date.parse(q.groups[0].windows[0].resetsAt!), 1796209509000);
  assert.equal(q.groups[1].windows[0].label, "1 小时额度");
  assert.equal(q.groups[1].windows[0].remainingPercent, 100);
  assert.ok(!JSON.stringify(q).includes("PRIVATE"));
});
test("missing, invalid and zero quota values remain distinct; absent windows are never invented", () => {
  const windows = codexQuota({
    rateLimits: {
      primary: { usedPercent: 100 },
      secondary: { usedPercent: null, resetsAt: "1796209509" },
    },
  }).groups[0].windows;
  assert.equal(windows[0].remainingPercent, 0);
  assert.equal(windows[0].windowMinutes, null);
  assert.equal(windows[1].remainingPercent, null);
  assert.equal(windows[1].resetsAt, null);
  for (const value of [-1, 101, NaN, Infinity, "0", undefined]) {
    assert.equal(
      codexQuota({ rateLimits: { primary: { usedPercent: value } } }).groups[0]
        .windows[0].remainingPercent,
      null,
    );
  }
  assert.deepEqual(codexQuota({}), { groups: [] });
});
test("Antigravity uses the View Usage summary groups, weekly and 5h windows, not model quotaInfo", () => {
  const gemini = [
    {
      bucketId: "gemini-weekly",
      window: "weekly",
      remainingFraction: 0.78149146,
      resetTime: "2026-12-08T08:09:58Z",
    },
    {
      bucketId: "gemini-5h",
      window: "5h",
      remainingFraction: 0,
      resetTime: "2026-12-02T06:44:20Z",
    },
  ];
  const q = antigravityQuota({
    response: {
      groups: [
        { displayName: "Gemini Models", buckets: gemini },
        {
          displayName: "Claude and GPT models",
          buckets: [{ bucketId: "3p-5h", window: "5h", remainingFraction: 1 }],
        },
      ],
      buckets: gemini,
    },
    userStatus: { email: "PRIVATE" },
  });
  assert.equal(q.groups.length, 2);
  assert.equal(q.groups[0].name, "Gemini 模型");
  assert.equal(q.groups[0].windows.length, 2);
  assert.equal(q.groups[0].windows[0].label, "每周额度");
  assert.equal(q.groups[0].windows[0].remainingPercent, 78.149146);
  assert.equal(q.groups[0].windows[1].remainingPercent, 0);
  assert.equal(q.groups[1].windows[0].remainingPercent, 100);
  assert.equal(q.groups[1].windows[0].resetsAt, null);
  assert.ok(!JSON.stringify(q).includes("PRIVATE"));
  assert.deepEqual(
    antigravityQuota({ userStatus: { cascadeModelConfigData: {} } }),
    { groups: [] },
  );
});
test("Antigravity preserves unknown and amount-only quotas and disabled windows", () => {
  const q = antigravityQuota({
    response: {
      buckets: [
        {
          bucketId: "unknown",
          window: "monthly",
          remainingFraction: 1.2,
          resetTime: "invalid",
        },
        { bucketId: "count", remainingAmount: "123", disabled: true },
        { bucketId: "missing" },
      ],
    },
  });
  const w = q.groups[0].windows;
  assert.equal(w[0].remainingPercent, null);
  assert.equal(w[0].windowMinutes, null);
  assert.equal(w[0].resetsAt, null);
  assert.equal(w[1].remainingAmount, 123);
  assert.equal(w[1].disabled, true);
  assert.equal(w[2].remainingPercent, null);
  assert.equal(w[2].remainingAmount, null);
});
test("quota cache coalesces concurrent refreshes, retries failures and drops old data on failure", async () => {
  let now = 100000,
    calls = 0,
    fail = false;
  const q = new QuotaService(
    {
      "codex-client": async () => {
        calls++;
        await new Promise((r) => setTimeout(r, 1));
        if (fail) throw Error("PRIVATE_TOKEN upstream account data");
        return codexQuota({ rateLimits: { primary: { usedPercent: 10 } } });
      },
      "antigravity-client": async () => {
        throw Error("PRIVATE_ACCOUNT");
      },
    },
    () => now,
  );
  const reports = await Promise.all(
    Array.from({ length: 10 }, () => q.report(true)),
  );
  assert.equal(calls, 1);
  assert.equal(reports[0].backends[0].status, "available");
  assert.equal(reports[0].backends[1].status, "unavailable");
  await q.report(true);
  assert.equal(calls, 1, "manual refresh has a five second cooldown");
  now += 5001;
  await q.report();
  assert.equal(calls, 1, "normal refresh caches success for one minute");
  fail = true;
  const failed = await q.report(true);
  assert.equal(calls, 2);
  assert.equal(failed.backends[0].status, "unavailable");
  assert.deepEqual(failed.backends[0].groups, []);
  assert.ok(!JSON.stringify(failed).includes("PRIVATE"));
  fail = false;
  now += 10001;
  assert.equal((await q.report()).backends[0].status, "available");
  assert.equal(calls, 3);
});
test("Codex quota connection performs only initialization and account read, always shuts down", async () => {
  for (const failure of [false, true]) {
    const calls: string[] = [];
    const client = {
      initialize: async () => {
        calls.push("initialize");
      },
      request: async (method: string) => {
        calls.push(method);
        if (failure) throw Error("fixture");
        return { rateLimits: { primary: { usedPercent: 10 } } };
      },
      close: () => {},
      shutdown: async () => {
        calls.push("shutdown");
      },
    };
    if (failure) await assert.rejects(readCodexQuota(() => client as any));
    else
      assert.equal(
        (await readCodexQuota(() => client as any)).groups[0].windows[0]
          .remainingPercent,
        90,
      );
    assert.deepEqual(calls, [
      "initialize",
      "account/rateLimits/read",
      "shutdown",
    ]);
  }
});
test("membership endpoint is local admin-only and never dispatches inference or records model usage", async () => {
  let reads = 0,
    inference = 0;
  const quota = new QuotaService({
    "codex-client": async () => {
      reads++;
      return codexQuota({ rateLimits: { primary: { usedPercent: 20 } } });
    },
  });
  const server = createGateway(
    { port: 18870, aliases: {} },
    "fixture-inference-key-".repeat(2),
    {
      adminKey: "fixture-admin-key-".repeat(2),
      quotas: quota,
      adapters: {
        "codex-client": {
          complete: async () => {
            inference++;
          },
        },
      },
    },
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  const headers = { authorization: "Bearer " + "fixture-admin-key-".repeat(2) };
  try {
    assert.equal((await fetch(base + "/admin/api/quotas")).status, 401);
    assert.equal(
      (
        await fetch(base + "/admin/api/quotas", {
          headers: {
            authorization: "Bearer " + "fixture-inference-key-".repeat(2),
          },
        })
      ).status,
      401,
    );
    assert.equal(
      (
        await fetch(base + "/admin/api/quotas", {
          headers: { ...headers, origin: "https://other.invalid" },
        })
      ).status,
      403,
    );
    assert.equal(reads, 0);
    const response = await fetch(base + "/admin/api/quotas?refresh=1", {
      headers,
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const report = await response.json();
    assert.equal(report.inferencePerformed, false);
    assert.equal(report.backends[0].groups[0].windows[0].remainingPercent, 80);
    assert.equal(inference, 0);
    const stats = await (
      await fetch(base + "/admin/api/stats", { headers })
    ).json();
    assert.equal(stats.requests, 0);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});
test("admin reset text never invents a reset or reports a past snapshot as replenished", () => {
  const html = readFileSync(
    new URL("../apps/admin/index.html", import.meta.url),
    "utf8",
  );
  const script = html.match(/<script>([\s\S]*?)<\/script>/)![1];
  const begin = script.indexOf("      function quotaReset(");
  const end = script.indexOf("      function renderQuotas(", begin);
  const context = vm.createContext({});
  vm.runInContext(script.slice(begin, end), context);
  assert.match(context.quotaReset(null), /官方未提供/);
  assert.match(context.quotaReset("invalid"), /官方未提供/);
  const reset = "2026-12-08T08:09:58Z",
    at = Date.parse(reset);
  assert.match(context.quotaReset(reset, at - 3600000), /约 1 小时 0 分钟后/);
  assert.match(context.quotaReset(reset, at + 1), /等待官方更新/);
});

test("Phanthy credits match official wallet fields and never substitute exhausted plan credits", () => {
  const q = phanthyCreditQuota({
    available: true,
    balance: {
      availablePoints: 6358,
      balancePoints: 6500.5,
      reservedPoints: 142.5,
    },
    currentPlan: { remainingCredits: 0, totalCredits: 3000 },
    email: "PRIVATE",
    recentUsage: ["PRIVATE"],
    fetchedAt: "2026-12-02T07:39:39Z",
    balanceFetchedAt: "2026-12-02T07:41:26Z",
  });
  assert.equal(q.groups.length, 1);
  assert.deepEqual(q.groups[0].windows, []);
  assert.deepEqual(q.groups[0].credits, {
    availablePoints: 6358,
    balancePoints: 6500.5,
    reservedPoints: 142.5,
    updatedAt: "2026-12-02T07:41:26.000Z",
    planRemainingCredits: 0,
    planTotalCredits: 3000,
  });
  assert.ok(!JSON.stringify(q).includes("PRIVATE"));
});
test("Phanthy point precision, zero, missing and invalid amounts remain distinct without estimated balances", () => {
  const parse = (balance: any) =>
    phanthyCreditQuota({ available: true, balance }).groups[0]?.credits;
  assert.equal(parse({ availablePoints: 0 })?.availablePoints, 0);
  assert.equal(parse({ availablePoints: "0.25" })?.availablePoints, 0.25);
  assert.equal(parse({ availablePoints: -2.5 })?.availablePoints, -2.5);
  assert.equal(
    parse({ balancePoints: 100, reservedPoints: 20 })?.availablePoints,
    null,
  );
  assert.equal(
    parse({ balancePoints: 100, reservedPoints: -20 })?.reservedPoints,
    null,
  );
  for (const value of [
    null,
    undefined,
    "unknown",
    "",
    NaN,
    Infinity,
    Number.MAX_SAFE_INTEGER + 1,
  ])
    assert.equal(parse({ availablePoints: value }), undefined);
  assert.deepEqual(
    phanthyCreditQuota({ available: false, balance: { availablePoints: 100 } }),
    { groups: [] },
  );
  assert.deepEqual(
    phanthyCreditQuota({
      available: true,
      currentPlan: { remainingCredits: 100 },
    }),
    { groups: [] },
  );
});
test("official wallet query is GET-only, limited to the verified desktop control port and carries no model credentials", async () => {
  let calls = 0;
  const gateway = {
    source: "desktop-process",
    pid: 123,
    baseURL: "http://127.0.0.1:40001/v1",
    controlPort: 40002,
  };
  const run = (g: any) =>
    readPhanthyCredits({
      discover: async () => g,
      fetch: async (input, init) => {
        calls++;
        assert.equal(
          String(input),
          "http://127.0.0.1:40002/api/credits-usage",
        );
        assert.equal(init?.method, "GET");
        assert.equal(init?.redirect, "error");
        assert.equal(init?.credentials, "omit");
        assert.equal(init?.headers, undefined);
        assert.equal(init?.body, undefined);
        return new Response(
          JSON.stringify({
            available: true,
            balance: { availablePoints: 6358, reservedPoints: 0 },
          }),
        );
      },
    });
  assert.equal((await run(gateway)).groups[0].credits?.availablePoints, 6358);
  for (const g of [
    { ...gateway, source: "environment" },
    { ...gateway, controlPort: 40001 },
    { ...gateway, pid: 0 },
    { ...gateway, controlPort: 65536 },
    { ...gateway, baseURL: "https://outside.invalid/v1" },
  ])
    await assert.rejects(run(g));
  assert.equal(calls, 1);
});
test("Phanthy unavailable wallet never becomes zero or leaks raw account errors; other quota readers still succeed", async () => {
  const gateway = {
    source: "desktop-process",
    pid: 123,
    baseURL: "http://127.0.0.1:40001/v1",
    controlPort: 40002,
  };
  for (const response of [
    () => new Response("PRIVATE", { status: 500 }),
    () => new Response(JSON.stringify({ available: false, reason: "PRIVATE" })),
    () => new Response("invalid JSON PRIVATE"),
  ]) {
    const service = new QuotaService({
      "codex-client": async () =>
        codexQuota({ rateLimits: { primary: { usedPercent: 1 } } }),
      "phanthy-client": () =>
        readPhanthyCredits({
          discover: async () => gateway,
          fetch: async () => response(),
        }),
    });
    const report = await service.report();
    assert.equal(report.backends[0].status, "available");
    const phanthy = report.backends.find(
      (b) => b.backend === "phanthy-client",
    )!;
    assert.equal(phanthy.status, "unavailable");
    assert.deepEqual(phanthy.groups, []);
    assert.ok(!JSON.stringify(report).includes("PRIVATE"));
  }
});
test("Phanthy direct cloud credits query works without desktop, refreshes once on 401, and maps wallet/plan/usage fields", async () => {
  let tokenPhase = 0;
  let refreshCount = 0;
  const seenUrls: string[] = [];
  const raw = await fetchPhanthyCloudCredits({
    getToken: async (opts) => {
      if (opts?.forceRefresh) {
        refreshCount++;
        tokenPhase = 1;
      }
      return tokenPhase === 0 ? "expired-tok" : "fresh-tok";
    },
    fetchImpl: (async (input: any, init: any) => {
      const url = String(input);
      seenUrls.push(url);
      assert.equal(init?.method, "GET");
      assert.equal(init?.redirect, "error");
      assert.equal(init?.credentials, "omit");
      const auth = init?.headers?.Authorization;
      if (auth === "Bearer expired-tok") {
        return new Response("unauthorized", { status: 401 });
      }
      assert.equal(auth, "Bearer fresh-tok");
      if (url.endsWith("/api/work/rewards?limit=5")) {
        return new Response(
          JSON.stringify({
            wallet: {
              available_by_source: { daily: 421, promo: 9000 },
              reserved_points: 0,
              total_points: 17700,
              balance_points: 9421,
            },
          }),
        );
      }
      if (url.endsWith("/api/oauth/usage")) {
        return new Response(
          JSON.stringify({
            current_plan: {
              window_kind: "monthly",
              used_credits: 3000,
              remaining_credits: 0,
              total_credits: 3000,
              resets_at: "2026-12-16T07:05:36Z",
            },
          }),
        );
      }
      if (url.endsWith("/api/oauth/usage/summary")) {
        return new Response(
          JSON.stringify({
            plan: { name: "体验版", expires_at: "2026-12-16T07:05:36Z" },
            usage_by_day_and_model: [
              { date: "2026-12-14", model: "Phai-A1", cost_points: 120, request_count: 3 },
              { date: "2026-12-14", model: "baidu_search", cost_points: 999, request_count: 9 },
            ],
          }),
        );
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch,
  });
  assert.equal(refreshCount, 1);
  assert.ok(seenUrls.some((u) => u === "https://code.phanthy.com/api/work/rewards?limit=5"));
  const q = phanthyCreditQuota(raw);
  assert.equal(q.groups.length, 1);
  assert.equal(q.groups[0].credits?.availablePoints, 9421);
  assert.equal(q.groups[0].credits?.totalPoints, 17700);
  assert.equal(q.groups[0].credits?.usedPoints, 8279);
  assert.equal(q.groups[0].credits?.planName, "体验版");
  assert.equal(q.groups[0].credits?.planTotalCredits, 3000);
  const direct = await readPhanthyCredits({ cloud: async () => raw });
  assert.equal(direct.groups[0].credits?.availablePoints, 9421);
});
test("credit card labels points explicitly and keeps unknown distinct from measured zero", () => {
  const html = readFileSync(
    new URL("../apps/admin/index.html", import.meta.url),
    "utf8",
  );
  const script = html.match(/<script>([\s\S]*?)<\/script>/)![1];
  const source = (name: string) => {
    const start = script.indexOf(`      function ${name}(`);
    const tail = script.slice(start);
    const end = tail.slice(1).search(/\n      (?:async )?function /);
    return end < 0 ? tail : tail.slice(0, end + 1);
  };
  class Element {
    textContent: any = "";
    className = "";
    children: Element[] = [];
    append(...v: Element[]) {
      this.children.push(...v);
    }
  }
  const context = vm.createContext({
    document: { createElement: () => new Element() },
  });
  for (const name of ["text", "points", "renderCredits"])
    vm.runInContext(source(name), context);
  const content = (e: Element): string =>
    String(e.textContent) + e.children.map(content).join(" ");
  assert.equal(context.points(6358.25), "6,358.25 分");
  assert.equal(context.points(0), "0 分");
  assert.equal(context.points(null), "暂未提供");
  const card = content(
    context.renderCredits({
      availablePoints: 6358,
      balancePoints: 6358,
      reservedPoints: 0,
    }),
  );
  const wb = content(
    context.renderCredits({
      source: "workbuddy",
      availablePoints: 762.18000002,
      totalPoints: 800,
      usedPoints: 37.81999998,
      refreshesAt: "2026-12-31T15:59:59Z",
    }),
  );
  assert.match(wb, /可用积分/);
  assert.match(wb, /762.18 分 \/ 800 分/);
  assert.match(wb, /过期时间：/);
  assert.doesNotMatch(wb, /待结算预留/);
  assert.match(
    content(context.renderCredits({ source: "workbuddy", unlimited: true })),
    /不限额/,
  );
  assert.match(card, /可用积分/);
  assert.match(card, /6,358 分/);
  assert.match(card, /过期时间：无/);
  assert.doesNotMatch(card, /待结算预留/);
  assert.match(
    content(
      context.renderCredits(
        { availablePoints: null, balancePoints: 0, reservedPoints: null },
        true,
      ),
    ),
    /上次可用积分 暂未提供/,
  );
});

test("WorkBuddy uses official account totals without estimating from request spend or package rows", () => {
  const q = workBuddyCreditQuota({
    usageLeft: "762.1800000200001",
    usageTotal: "800",
    usageUsed: "37.81999998",
    refreshAt: 1798732799000,
    checkedAt: "2026-12-02T17:20:05Z",
    cost: 999,
    credit: 999,
    resources: [{ left: 999 }],
    account: { email: "PRIVATE" },
  });
  const c = q.groups[0].credits!;
  assert.equal(c.availablePoints, 762.1800000200001);
  assert.equal(c.totalPoints, 800);
  assert.equal(c.usedPoints, 37.81999998);
  assert.equal(c.refreshesAt, "2026-12-31T15:59:59.000Z");
  assert.equal(c.updatedAt, "2026-12-02T17:20:05.000Z");
  assert.equal(c.reservedPoints, null);
  assert.ok(!JSON.stringify(q).includes("PRIVATE"));
  assert.equal((q.groups[0] as any).cost, undefined);
  assert.equal((q.groups[0] as any).resources, undefined);
  assert.deepEqual(
    workBuddyCreditQuota({ cost: 10, credit: 10, resources: [{ left: 100 }] }),
    { groups: [] },
  );
});
test("WorkBuddy points distinguish zero, unknown, signed balance and official unlimited account", () => {
  assert.equal(
    workBuddyCreditQuota({ usageLeft: 0 }).groups[0].credits?.availablePoints,
    0,
  );
  assert.equal(
    workBuddyCreditQuota({ usageLeft: -0.25 }).groups[0].credits
      ?.availablePoints,
    -0.25,
  );
  assert.equal(
    workBuddyCreditQuota({ usageTotal: 100, usageUsed: 10 }).groups[0].credits
      ?.availablePoints,
    null,
  );
  assert.equal(
    workBuddyCreditQuota({ usageLeft: "unlimited", usageTotal: "unlimited" })
      .groups[0].credits?.unlimited,
    true,
  );
  for (const v of [
    undefined,
    null,
    "",
    NaN,
    Infinity,
    Number.MAX_SAFE_INTEGER + 1,
    "unlimited",
  ])
    assert.deepEqual(workBuddyCreditQuota({ usageLeft: v }), { groups: [] });
  assert.equal(
    workBuddyCreditQuota({ usageLeft: 1, refreshAt: Infinity }).groups[0]
      .credits?.refreshesAt,
    null,
  );
});
test("WorkBuddy quota only reads account credits, always stops its dedicated helper, and shares the minute cache", async () => {
  for (const failure of [false, true]) {
    const calls: string[] = [];
    const reader = () =>
      readWorkBuddyCredits(
        async () =>
          ({
            accountCredits: async () => {
              calls.push("accountCredits");
              if (failure) throw Error("PRIVATE");
              return { usageLeft: 0 };
            },
            stop: async () => {
              calls.push("stop");
            },
          }) as any,
      );
    const service = new QuotaService({ "workbuddy-client": reader });
    const reports = await Promise.all([service.report(), service.report(true)]);
    const value = reports[0].backends.find(
      (b) => b.backend === "workbuddy-client",
    )!;
    assert.equal(value.status, failure ? "unavailable" : "available");
    assert.ok(!JSON.stringify(reports).includes("PRIVATE"));
    await service.report();
    assert.deepEqual(calls, ["accountCredits", "stop"]);
  }
});
test("isolated WorkBuddy account helper uses official read-only aggregation and emits no session or account fields", async () => {
  const source = readFileSync(
    new URL(
      "../packages/backend-adapters/workbuddy-account-helper.cjs",
      import.meta.url,
    ),
    "utf8",
  );
  const calls: string[] = [];
  let storage: any;
  class Storage {
    scheduleCredentialMigration: any;
    migrateLegacySession: any;
    constructor() {
      storage = this;
    }
    async restore() {
      calls.push("restore");
      await this.migrateLegacySession();
      this.scheduleCredentialMigration();
      return {
        auth: { accessToken: "PRIVATE_TOKEN" },
        account: { uid: "PRIVATE_ID" },
      };
    }
  }
  class Auth {
    http = { defaults: { maxRedirects: 10, timeout: 0 } };
    async getAccountUsage(args: any) {
      calls.push("getAccountUsage");
      assert.deepEqual(JSON.parse(JSON.stringify(args)), { locale: "zh-CN" });
      assert.equal(this.http.defaults.maxRedirects, 0);
      assert.equal(this.http.defaults.timeout, 15000);
      return {
        usageLeft: 0,
        usageTotal: 800,
        usageUsed: 800,
        refreshAt: 1798732799000,
        account: "PRIVATE_ACCOUNT",
        resources: ["PRIVATE_PACKAGE"],
      };
    }
  }
  let endpoint = "https://www.workbuddy.cn";
  const fakeRequire: any = (name: string) => {
    if (name === "node:fs")
      return {
        readFileSync: () =>
          JSON.stringify({
            productName: "WorkBuddy",
            genieVersion: "5.8.3",
            endpoint,
            authentication: { id: "workbuddy-desktop" },
          }),
      };
    if (name === "node:path") return { join: (...p: string[]) => p.join("/") };
    if (name === "node:os") return { homedir: () => "/home/user" };
    if (name.endsWith("file-authentication-storage.js")) return { t: Storage };
    if (name.endsWith("tar.js")) return { Et: Auth };
    if (name.endsWith("dev-env-override.js"))
      return { _i: "CodeBuddyExtension" };
    return {};
  };
  const mod = { exports: {} as any };
  const context = vm.createContext({
    require: fakeRequire,
    module: mod,
    process: {
      argv: ["node", "helper", "/official"],
      env: {
        WORKBUDDY_CONFIG_DIR: "/config",
        ACC_PRODUCT_CONFIG_PATH: "/config/product",
      },
    },
  });
  vm.runInContext(source, context);
  const snapshot = await mod.exports.accountUsage();
  assert.deepEqual(calls, ["restore", "getAccountUsage"]);
  assert.equal(snapshot.usageLeft, 0);
  assert.ok(!JSON.stringify(snapshot).includes("PRIVATE"));
  assert.equal(
    storage.filePathService.sharedDataPath,
    "/home/user/Library/Application Support/CodeBuddyExtension/Data/Public",
  );
  endpoint = "https://outside.invalid";
  await assert.rejects(mod.exports.accountUsage());
  assert.deepEqual(calls, ["restore", "getAccountUsage"]);
});
