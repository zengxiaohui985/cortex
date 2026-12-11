import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { traeCreditQuota, QuotaService } from "../packages/core/quota.ts";
import {
  queryTraeCredits,
  sanitizeTraeCredits,
  traeCreditEndpoint,
} from "../packages/backend-adapters/trae-credits-helper.mjs";
import { readTraeDesktopCredits } from "../packages/backend-adapters/trae-credits.ts";

const raw = () => ({
  total_balance: 1938.72,
  balance_summary: [{ source: 1, total_balance: 1938.72 }],
  is_credits_billing: true,
  user_id: "PRIVATE_ACCOUNT",
  refreshToken: "PRIVATE_REFRESH",
  user_entitlement_pack_list: [
    {
      display_desc: "新用户福利",
      entitlement_base_info: { quota: { credits_limit: 1500 } },
      expire_time: 1798949006,
    },
    { display_desc: "免费", entitlement_base_info: { end_time: 1798732799 } },
    {
      display_desc: "每月登录赠送",
      entitlement_base_info: { quota: { credits_limit: 500 } },
      usage: { credits_amount: 161.2812 },
      expire_time: 1798732799,
    },
    {
      display_desc: "签到奖励",
      entitlement_base_info: { quota: { credits_limit: 100 } },
      expire_time: 1798949034,
    },
  ],
});

test("Trae uses official rounded account balance, one card, and precise reward balances/expiry", () => {
  const safe = sanitizeTraeCredits(raw());
  const q = traeCreditQuota(safe);
  assert.equal(q.groups.length, 1);
  assert.equal(q.groups[0].name, "账号积分");
  const credits = q.groups[0].credits!;
  assert.equal(credits.source, "trae");
  assert.equal(credits.availablePoints, 1938.72);
  assert.equal(credits.totalPoints, 2100);
  assert.equal(credits.usedPoints, 161.2812);
  assert.equal(credits.breakdown!.length, 3); // free plan is not an extra reward bucket
  assert.equal(credits.breakdown![0].availablePoints, 1500);
  assert.ok(Math.abs(credits.breakdown![1].availablePoints! - 338.7188) < 1e-9);
  assert.equal(credits.breakdown![1].expiresAt, "2026-12-31T15:59:59.000Z");
  assert.equal(Date.parse(credits.breakdown![2].expiresAt!), 1798949034000);
  assert.doesNotMatch(JSON.stringify({ safe, q }), /PRIVATE/);
});

test("Trae preserves zero, unknown and official total even when pack details are absent", () => {
  assert.equal(
    traeCreditQuota({ totalBalance: 0 }).groups[0].credits!.availablePoints,
    0,
  );
  assert.equal(
    traeCreditQuota({ totalBalance: 0 }).groups[0].credits!.totalPoints,
    null,
  );
  for (const totalBalance of [null, undefined, "0", NaN, Infinity])
    assert.deepEqual(traeCreditQuota({ totalBalance }), { groups: [] });
  assert.throws(() => sanitizeTraeCredits({ ...raw(), total_balance: null }));
  assert.throws(() => sanitizeTraeCredits({ ...raw(), code: 401 }));
  const q = traeCreditQuota({
    totalBalance: 8.12,
    packs: [
      { total: -1 },
      { name: "bonus", total: 10, used: 0, expiresAt: Infinity },
    ],
  });
  assert.equal(q.groups[0].credits!.availablePoints, 8.12);
  assert.equal(q.groups[0].credits!.totalPoints, null);
  assert.equal(q.groups[0].credits!.breakdown![0].expiresAt, null);
  assert.throws(() =>
    sanitizeTraeCredits({
      ...raw(),
      user_entitlement_pack_list: [{ usage: { credits_amount: "invalid" } }],
    }),
  );
});

function mockIO() {
  const reads: string[] = [];
  const requests: any[] = [];
  const storage = {
    "iCubeAuthInfo://icube.cloudide": "fake-approved-record",
    other: "PRIVATE_OTHER_RECORD",
  };
  return {
    reads,
    requests,
    io: {
      enabled: true,
      readFile: async (path: string) => {
        reads.push(path);
        if (path.endsWith("/storage.json")) return JSON.stringify(storage);
        if (path.endsWith("/product.json"))
          return JSON.stringify({ packageType: "TRAE_CN" });
        throw new Error("Unexpected read");
      },
      codec: async () => ({
        decode: async (value: string) => {
          assert.equal(value, "fake-approved-record");
          return JSON.stringify({
            token: "SYNTHETIC_TOKEN",
            refreshToken: "UNUSED",
            account: { scope: "marscode" },
          });
        },
      }),
      fetch: async (...args: any[]) => {
        requests.push(args);
        return Response.json(raw());
      },
    },
  };
}

test("Trae credential reader is opt-in and uses only approved record and fixed official quota request", async () => {
  const m = mockIO();
  await assert.rejects(queryTraeCredits({ ...m.io, enabled: false }));
  assert.equal(m.reads.length, 0);
  const q = await queryTraeCredits(m.io);
  assert.equal(q.totalBalance, 1938.72);
  assert.equal(m.reads.length, 2);
  assert.match(
    m.reads[0],
    /Library\/Application Support\/Trae CN\/User\/globalStorage\/storage\.json$/,
  );
  assert.equal(
    m.reads[1],
    "/Applications/Trae CN.app/Contents/Resources/app/product.json",
  );
  assert.equal(m.requests.length, 1);
  const [url, options] = m.requests[0];
  assert.equal(url, traeCreditEndpoint);
  assert.equal(options.redirect, "error");
  assert.equal(options.credentials, "omit");
  assert.equal(options.method, "POST");
  assert.deepEqual(JSON.parse(options.body), {
    require_usage: true,
    req_source: 1,
  });
  assert.deepEqual(options.headers, {
    "Content-Type": "application/json",
    Authorization: "Cloud-IDE-JWT SYNTHETIC_TOKEN",
  });
  assert.doesNotMatch(JSON.stringify(q), /SYNTHETIC_TOKEN|UNUSED|PRIVATE/);
});

test("Trae rejects invalid/enterprise login and never refreshes, redirects or retries to other APIs", async () => {
  for (const login of [
    { token: "x\r\ny", account: { scope: "marscode" } },
    { token: "x", account: { scope: "enterprise" } },
  ]) {
    const m = mockIO();
    await assert.rejects(
      queryTraeCredits({
        ...m.io,
        codec: async () => ({ decode: async () => JSON.stringify(login) }),
      }),
    );
    assert.equal(m.requests.length, 0);
  }
  const m = mockIO();
  let calls = 0;
  await assert.rejects(
    queryTraeCredits({
      ...m.io,
      fetch: async () => {
        calls++;
        return new Response(null, { status: 401 });
      },
    }),
  );
  assert.equal(calls, 1);
});

test("Trae isolated reader returns sanitized quota with minimal environment and masks child errors", async () => {
  const previous = process.env.CORTEX_TRAE_CREDITS;
  try {
    process.env.CORTEX_TRAE_CREDITS = "1";
    const value = await readTraeDesktopCredits((async (
      command: string,
      args: string[],
      options: any,
    ) => {
      assert.equal(command, process.execPath);
      assert.match(args[0], /trae-credits-helper\.mjs$/);
      // Only the fixed OS allowlist plus the two helper flags are inherited;
      // gateway/provider secrets never reach the child process.
      const allowed = new Set([
        "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "SystemRoot",
        "SYSTEMROOT", "WINDIR", "PATH", "Path", "TEMP", "TMP", "TMPDIR",
        "LANG", "LC_ALL", "CORTEX_TRAE_APP",
        "CORTEX_TRAE_CREDITS", "GATEWAY_UPSTREAM_LIMIT_MIB",
      ]);
      for (const key of Object.keys(options.env))
        assert.ok(allowed.has(key), `unexpected env ${key}`);
      assert.equal(options.env.CORTEX_TRAE_CREDITS, "1");
      assert.ok(options.env.GATEWAY_UPSTREAM_LIMIT_MIB);
      assert.equal(options.timeout, 20000);
      return {
        stdout: JSON.stringify({ ok: true, quota: sanitizeTraeCredits(raw()) }),
      };
    }) as any);
    assert.equal(value.totalBalance, 1938.72);
    await assert.rejects(
      readTraeDesktopCredits((async () => {
        throw new Error("PRIVATE_TOKEN");
      }) as any),
      (error) => {
        assert.doesNotMatch(String(error), /PRIVATE_TOKEN/);
        return true;
      },
    );
  } finally {
    if (previous === undefined) delete process.env.CORTEX_TRAE_CREDITS;
    else process.env.CORTEX_TRAE_CREDITS = previous;
  }
});

test("Trae credits share quota refresh cache and failures are unavailable rather than zero", async () => {
  let calls = 0,
    fail = false,
    now = 1000;
  const svc = new QuotaService(
    {
      "trae-client": async () => {
        calls++;
        if (fail) throw Error("PRIVATE_TOKEN");
        return traeCreditQuota(sanitizeTraeCredits(raw()));
      },
    },
    () => now,
  );
  const reports = await Promise.all([svc.report(), svc.report()]);
  assert.equal(calls, 1);
  assert.equal(
    reports[0].backends.find((q) => q.backend === "trae-client")!.status,
    "available",
  );
  fail = true;
  now += 61000;
  const item = (await svc.report()).backends.find(
    (q) => q.backend === "trae-client",
  )!;
  assert.equal(item.status, "unavailable");
  assert.deepEqual(item.groups, []);
  assert.doesNotMatch(JSON.stringify(item), /PRIVATE_TOKEN/);
});

test("Trae management card renders account and reward expiry without reservation/unknown plan rows", () => {
  const html = readFileSync(
    new URL("../apps/admin/index.html", import.meta.url),
    "utf8",
  );
  const script = html.match(/<script>([\s\S]*?)<\/script>/)![1];
  class Element {
    textContent = "";
    children: Element[] = [];
    append(...children: Element[]) {
      this.children.push(...children);
    }
  }
  const context = vm.createContext({
    document: { createElement: () => new Element() },
  });
  for (const name of ["text", "points", "renderCredits"]) {
    const tail = script.slice(script.indexOf(`      function ${name}(`));
    const end = tail.slice(1).search(/\n      (?:async )?function /);
    vm.runInContext(end < 0 ? tail : tail.slice(0, end + 1), context);
  }
  const content = (e: Element): string =>
    e.textContent + e.children.map(content).join(" ");
  const card = content(
    context.renderCredits(
      traeCreditQuota(sanitizeTraeCredits(raw())).groups[0].credits,
    ),
  );
  assert.match(card, /可用积分/);
  assert.match(card, /1,938\.72 分/);
  assert.match(card, /过期时间：/);
  assert.match(card, /2026/);
  assert.doesNotMatch(card, /待结算预留|免费剩余|暂未提供/);
});
