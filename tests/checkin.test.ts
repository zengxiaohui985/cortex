import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createRequire } from "node:module";
import {
  CheckinService,
  checkinDay,
  cleanCheckin,
  type CheckinSnapshot,
} from "../packages/core/checkin.ts";
import { createGateway } from "../apps/gateway/main.ts";
import { once } from "node:events";
const require = createRequire(import.meta.url);
const contract = require("../packages/backend-adapters/checkin-contract.cjs");
const time = Date.parse("2026-12-05T10:00:00+08:00");
const sample = (extra: Partial<CheckinSnapshot> = {}): CheckinSnapshot => ({
  account: "a".repeat(64),
  day: "2026-12-05",
  activity: "daily",
  status: "available",
  expectedPoints: 100,
  ...extra,
});
function fixture() {
  const db = new DatabaseSync(":memory:");
  let claimed = false,
    claims = 0,
    reads = 0,
    now = time;
  const driver = {
    async inspect() {
      reads++;
      return sample({ status: claimed ? "claimed" : "available" });
    },
    async claim() {
      claims++;
      await new Promise((r) => setTimeout(r, 2));
      claimed = true;
      return sample({
        status: "claimed",
        earnedPoints: 100,
        expiresAt: "2027-01-05T00:00:00Z",
      });
    },
  };
  const service = new CheckinService(
    db,
    { "minimax-client": driver },
    () => now,
  );
  return {
    db,
    service,
    driver,
    get claims() {
      return claims;
    },
    get reads() {
      return reads;
    },
    setNow: (n: number) => (now = n),
    markClaimed: () => (claimed = true),
  };
}
test("10:00 Beijing default is opt-in and report does not claim or reveal account identifiers", async () => {
  const f = fixture();
  try {
    const r = await f.service.report();
    assert.equal(r.settings.time, "10:00");
    assert.equal(r.settings.timezone, "Asia/Shanghai");
    assert.deepEqual(Object.values(r.settings.enabled), [
      false,
      false,
      false,
      false,
      false,
      false,
      false,
    ]);
    await f.service.tick();
    assert.equal(f.claims, 0);
    assert.equal(f.reads, 0);
    assert.ok(!JSON.stringify(r).includes("salt"));
    assert.ok(!JSON.stringify(r).includes("a".repeat(64)));
  } finally {
    f.service.stop();
    f.db.close();
  }
});
test("simultaneous clicks share one claim, points remain attributed once, and official prior claims are not counted", async () => {
  const f = fixture();
  try {
    const result = await Promise.all([
      f.service.claim("minimax-client"),
      f.service.claim("minimax-client"),
    ]);
    assert.equal(f.claims, 1);
    assert.ok(result.every((x) => x.status === "claimed"));
    await f.service.claim("minimax-client");
    assert.equal(f.claims, 1);
    const r = await f.service.report(true);
    assert.equal(r.todayPoints[0].points, 100);
    assert.equal(r.records.length, 1);
    assert.equal(
      r.platforms.find((p) => p.backend === "minimax-client")?.earnedPoints,
      100,
    );
  } finally {
    f.service.stop();
    f.db.close();
  }
  const g = fixture();
  try {
    g.markClaimed();
    await g.service.claim("minimax-client");
    assert.equal(g.claims, 0);
    assert.deepEqual((await g.service.report()).todayPoints, []);
  } finally {
    g.service.stop();
    g.db.close();
  }
});
test("automatic execution waits until 10:00, catches up while running, and never reclaims after a restart", async () => {
  const f = fixture();
  try {
    const settings = f.service.settings();
    settings.enabled["minimax-client"] = true;
    f.service.updateSettings(settings);
    f.setNow(time - 60000);
    await f.service.tick();
    assert.equal(f.claims, 0);
    f.setNow(time);
    await f.service.tick();
    assert.equal(f.claims, 1);
    await f.service.tick();
    assert.equal(f.claims, 1);
    f.service.stop();
    const restarted = new CheckinService(
      f.db,
      { "minimax-client": f.driver },
      () => time + 1200000,
    );
    await restarted.tick();
    assert.equal(f.claims, 1);
    restarted.stop();
  } finally {
    f.service.stop();
    f.db.close();
  }
});
test("uncertain claims reconcile by reading official state and never automatically replay a claim", async () => {
  const f = fixture();
  let calls = 0;
  f.driver.claim = async () => {
    calls++;
    throw Error("PRIVATE_ACCESS_TOKEN");
  };
  try {
    const r = await f.service.claim("minimax-client");
    assert.equal(r.status, "pending");
    await f.service.claim("minimax-client");
    assert.equal(calls, 1);
    assert.ok(!JSON.stringify(await f.service.report()).includes("PRIVATE"));
    f.markClaimed();
    await f.service.inspect("minimax-client");
    assert.deepEqual((await f.service.report()).todayPoints, []);
    assert.equal(
      (await f.service.report()).platforms.find(
        (p) => p.backend === "minimax-client",
      )?.status,
      "claimed",
    );
  } finally {
    f.service.stop();
    f.db.close();
  }
});
test("incomplete saved claims become pending and settings validate revision and time", async () => {
  const f = fixture();
  try {
    f.db
      .prepare("INSERT INTO checkin_tasks VALUES(?,?,?,?,?,?,?,?,?)")
      .run(
        "minimax-client",
        "a".repeat(64),
        "2026-12-05",
        "daily",
        "claiming",
        null,
        null,
        "manual",
        "2026-12-05T02:00:00Z",
      );
    f.service.stop();
    const next = new CheckinService(
      f.db,
      { "minimax-client": f.driver },
      () => time,
    );
    await next.claim("minimax-client");
    assert.equal(f.claims, 0);
    assert.equal((await next.report()).records[0].status, "pending");
    const settings = next.settings();
    assert.throws(() => next.updateSettings({ ...settings, time: "25:00" }));
    next.updateSettings(settings);
    assert.throws(() => next.updateSettings(settings), /conflict/);
    next.stop();
  } finally {
    f.service.stop();
    f.db.close();
  }
});
test("account changes and malformed snapshots cannot turn into positive reward records", async () => {
  const f = fixture();
  f.driver.claim = async () =>
    sample({ account: "b".repeat(64), status: "claimed", earnedPoints: 100 });
  try {
    assert.equal((await f.service.claim("minimax-client")).status, "pending");
    assert.deepEqual((await f.service.report()).todayPoints, []);
    assert.throws(() => cleanCheckin(sample({ account: "PRIVATE_ID" })));
    assert.equal(
      cleanCheckin(sample({ expectedPoints: -1 })).expectedPoints,
      null,
    );
    assert.equal(checkinDay(Date.parse("2026-12-04T16:00:00Z")), "2026-12-05");
  } finally {
    f.service.stop();
    f.db.close();
  }
});
test("normalizers preserve unknown amounts, enforce scoped account matching and do not expose raw account data", () => {
  const salt = "c".repeat(64);
  const account = contract.identity(salt, "workbuddy", "PRIVATE_UID");
  assert.equal(account.length, 64);
  assert.ok(!account.includes("PRIVATE"));
  assert.throws(() =>
    contract.expected(account, { expectedAccount: "d".repeat(64) }),
  );
  assert.equal(
    contract.workBuddySnapshot(
      { active: true, today_checked_in: false },
      account,
    ).expectedPoints,
    null,
  );
  assert.equal(
    contract.traeSnapshot(
      { enable: true, checked_in: true, credits: 0 },
      account,
    ).status,
    "claimed",
  );
  assert.throws(() => contract.traeSnapshot({ code: 0 }, account));
});
test("check-in management requires local admin credentials and explicit manual action", async () => {
  const f = fixture();
  const key = "inference-checkin-fixture-key-00000";
  const admin = "admin-checkin-fixture-key-0000000";
  const server = createGateway({ port: 18870, aliases: {} }, key, {
    adapters: {},
    checkins: f.service,
    adminKey: admin,
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = "http://127.0.0.1:" + (server.address() as any).port;
  try {
    assert.equal(
      (
        await fetch(base + "/admin/api/checkins", {
          headers: { authorization: "Bearer " + key },
        })
      ).status,
      401,
    );
    const headers = {
      authorization: "Bearer " + admin,
      "content-type": "application/json",
    };
    assert.equal(
      (
        await fetch(base + "/admin/api/checkins/minimax-client/claim", {
          method: "POST",
          headers,
          body: "{}",
        })
      ).status,
      400,
    );
    assert.equal(f.claims, 0);
    const result = await fetch(
      base + "/admin/api/checkins/minimax-client/claim",
      { method: "POST", headers, body: JSON.stringify({ confirm: true }) },
    );
    assert.equal(result.status, 200);
    assert.equal(f.claims, 1);
    assert.equal(
      (await result.json()).platforms.find(
        (p: any) => p.backend === "minimax-client",
      ).status,
      "claimed",
    );
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    f.service.stop();
    f.db.close();
  }
});

test("two services sharing SQLite cannot reserve the same reward concurrently", async () => {
  const f = fixture();
  const other = new CheckinService(
    f.db,
    { "minimax-client": f.driver },
    () => time,
  );
  try {
    await Promise.all([
      f.service.claim("minimax-client"),
      other.claim("minimax-client"),
    ]);
    assert.equal(f.claims, 1);
  } finally {
    f.service.stop();
    other.stop();
    f.db.close();
  }
});
test("MiniMax official numeric status enums preserve claimed and claimable without inventing rewards", () => {
  const account = "a".repeat(64);
  assert.equal(
    contract.miniMaxSnapshot(
      { days: [{ is_today: true, status: 2, points: 400 }] },
      account,
    ).status,
    "available",
  );
  const claimed = contract.miniMaxSnapshot(
    { days: [{ is_today: true, status: 3, points: 400 }] },
    account,
  );
  assert.equal(claimed.status, "claimed");
  assert.equal(claimed.earnedPoints, null);
  assert.throws(() =>
    contract.miniMaxSnapshot(
      { days: [{ is_today: true, status: 999, points: 400 }] },
      account,
    ),
  );
});
test("TRAE isolated helper only uses authorized check-in endpoints, preserves device identity and guards account changes", async () => {
  const { queryTraeCheckin } =
    await import("../packages/backend-adapters/trae-checkin-helper.mjs");
  const salt = "c".repeat(64);
  const account = contract.identity(salt, "trae", "PRIVATE_USER");
  let checked = false;
  const calls: any[] = [];
  const io = {
    enabled: true,
    readFile: async (path: string) =>
      path.endsWith("product.json")
        ? JSON.stringify({ packageType: "CODE_CN" })
        : JSON.stringify({
            "iCubeAuthInfo://icube.cloudide": "encrypted-fixture",
            device_id: "DEVICE_FIXTURE",
          }),
    codec: async () => ({
      decode: async () =>
        JSON.stringify({
          account: { scope: "marscode" },
          userId: "PRIVATE_USER",
          token: "PRIVATE_TOKEN",
        }),
    }),
    fetch: async (url: string, init: any) => {
      calls.push({ url, init });
      if (url.endsWith("/claim")) {
        checked = true;
        return Response.json({ code: 0, data: { credits: 150 } });
      }
      return Response.json({ enable: true, checked_in: checked, credits: 150 });
    },
  };
  await assert.rejects(
    queryTraeCheckin({ action: "status", salt }, { ...io, enabled: false }),
    /authorization/,
  );
  const status = await queryTraeCheckin({ action: "status", salt }, io);
  assert.equal(status.status, "available");
  assert.equal(calls.length, 1);
  await assert.rejects(
    queryTraeCheckin(
      { action: "claim", salt, expectedAccount: "d".repeat(64) },
      io,
    ),
    /changed/,
  );
  assert.equal(calls.length, 1);
  const result = await queryTraeCheckin(
    { action: "claim", salt, expectedAccount: account },
    io,
  );
  assert.equal(result.status, "claimed");
  assert.equal(result.earnedPoints, 150);
  assert.ok(
    calls.every((c) =>
      /^https:\/\/api\.trae\.cn\/trae\/api\/v2\/ug\/checkin_credits\/(status|claim)$/.test(
        c.url,
      ),
    ),
  );
  assert.ok(
    calls.every(
      (c) =>
        c.init.redirect === "error" &&
        c.init.headers["x-device-id"] === "DEVICE_FIXTURE",
    ),
  );
  assert.ok(!JSON.stringify(result).includes("PRIVATE"));
  assert.ok(!JSON.stringify(result).includes("DEVICE"));
});

test("TRAE reads only the latest official device registration, rejects missing current metadata and outside symlinks", async () => {
  const { readRegisteredTraeDevice } =
    await import("../packages/backend-adapters/trae-checkin-helper.mjs");
  const { mkdtemp, mkdir, writeFile, rm, symlink } =
    await import("node:fs/promises");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const dir = await mkdtemp(join(tmpdir(), "cortex-trae-device-test-"));
  try {
    const logs = join(dir, "logs"),
      old = join(logs, "20261204T100000"),
      current = join(logs, "20261205T100000");
    await mkdir(old, { recursive: true });
    await mkdir(current);
    const line = (id: string) =>
      `[ICDRS] (init) initialization done, did: ${id}, ldid: LOCAL_FIXTURE, rdid: ${id}\n`;
    await writeFile(join(old, "main.log"), line("OLD_FIXTURE"));
    await writeFile(join(current, "main.log"), "unrelated log line\n");
    await assert.rejects(readRegisteredTraeDevice(logs), /device_unavailable/);
    await writeFile(join(current, "main.log"), line("CURRENT_FIXTURE"));
    assert.equal(await readRegisteredTraeDevice(logs), "CURRENT_FIXTURE");
    await rm(join(current, "main.log"));
    await writeFile(join(dir, "outside.log"), line("OUTSIDE_FIXTURE"));
    await symlink(join(dir, "outside.log"), join(current, "main.log"));
    await assert.rejects(readRegisteredTraeDevice(logs), /device_unavailable/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test("TRAE migrated device metadata uses the official fallback without persisting or returning the identifier", async () => {
  const { queryTraeCheckin } =
    await import("../packages/backend-adapters/trae-checkin-helper.mjs");
  let reads = 0,
    calls = 0;
  const result = await queryTraeCheckin(
    { action: "status", salt: "c".repeat(64) },
    {
      enabled: true,
      readFile: async (path: string) =>
        path.endsWith("product.json")
          ? "{}"
          : JSON.stringify({ "iCubeAuthInfo://icube.cloudide": "fixture" }),
      codec: async () => ({
        decode: async () =>
          JSON.stringify({
            account: { scope: "marscode" },
            userId: "PRIVATE_USER",
            token: "PRIVATE_TOKEN",
          }),
      }),
      deviceId: async () => {
        reads++;
        return "MIGRATED_OFFICIAL_DEVICE";
      },
      fetch: async (url: string, init: any) => {
        calls++;
        assert.equal(init.headers["x-device-id"], "MIGRATED_OFFICIAL_DEVICE");
        return Response.json({ enable: true, checked_in: true, credits: 100 });
      },
    },
  );
  assert.equal(result.status, "claimed");
  assert.equal(reads, 1);
  assert.equal(calls, 1);
  assert.ok(!JSON.stringify(result).includes("MIGRATED_OFFICIAL_DEVICE"));
});

test("official errors remain useful without exposing raw errors or credentials", async () => {
  assert.equal(
    contract.failureCode(Error("Daily check-in request failed with HTTP 500.")),
    "official_server_error",
  );
  assert.equal(
    contract.failureCode(Error("PRIVATE_TOKEN")),
    "checkin_backend_unavailable",
  );
  const f = fixture();
  try {
    f.driver.inspect = async () => {
      throw Error("official_server_error");
    };
    const r = await f.service.inspect("minimax-client");
    assert.equal(r.status, "failed");
    assert.equal(r.failureCode, "official_server_error");
    assert.match(r.message!, /官方签到服务异常/);
    assert.equal(
      (await f.service.claim("minimax-client")).failureCode,
      "official_server_error",
    );
    assert.equal(f.claims, 0);
    assert.equal(
      cleanCheckin(sample({ status: "failed", failureCode: "PRIVATE_TOKEN" }))
        .failureCode,
      undefined,
    );
  } finally {
    f.service.stop();
    f.db.close();
  }
});

test("successful claim without an amount remains claimed and later checks preserve the receipt", async () => {
  const f = fixture();
  try {
    f.driver.claim = async () => {
      f.markClaimed();
      return sample({ status: "claimed", earnedPoints: null });
    };
    await f.service.claim("minimax-client");
    const first = await f.service.report();
    assert.equal(first.records[0].status, "claimed");
    assert.equal(first.records[0].earnedPoints, null);
    f.setNow(time + 60000);
    await f.service.claim("minimax-client");
    const next = await f.service.report();
    assert.equal(next.records[0].status, "claimed");
    assert.equal(next.records[0].updatedAt, first.records[0].updatedAt);
  } finally {
    f.service.stop();
    f.db.close();
  }
});
test("checking a previously claimed day does not repeatedly replace the first observed time", async () => {
  const f = fixture();
  try {
    f.markClaimed();
    await f.service.claim("minimax-client");
    const before = (await f.service.report()).records[0];
    f.setNow(time + 60000);
    await f.service.claim("minimax-client");
    assert.equal(
      (await f.service.report()).records[0].updatedAt,
      before.updatedAt,
    );
  } finally {
    f.service.stop();
    f.db.close();
  }
});
test("record pagination covers all history beyond 100, clamps pages, and never calls a platform", async () => {
  const f = fixture();
  try {
    const insert = f.db.prepare(
      "INSERT INTO checkin_tasks VALUES(?,?,?,?,?,?,?,?,?)",
    );
    for (let i = 0; i < 125; i++)
      insert.run(
        "trae-client",
        "b".repeat(64),
        "2026-12-05",
        "fixture-" + i,
        "claimed",
        null,
        null,
        "automatic",
        new Date(time + i).toISOString(),
      );
    const first = await f.service.report(false, { page: 1, pageSize: 10 });
    const second = await f.service.report(false, { page: 2, pageSize: 10 });
    assert.deepEqual(first.pagination, {
      page: 1,
      pageSize: 10,
      total: 125,
      totalPages: 13,
    });
    assert.equal(first.records.length, 10);
    assert.notDeepEqual(first.records, second.records);
    const last = await f.service.report(false, { page: 99, pageSize: 10 });
    assert.equal(last.pagination.page, 13);
    assert.equal(last.records.length, 5);
    assert.equal(f.reads, 0);
    assert.equal(f.claims, 0);
    assert.equal(
      (await f.service.report(false, { page: 3, pageSize: 50 })).records.length,
      25,
    );
    await assert.rejects(f.service.report(false, { page: 0 }));
    await assert.rejects(f.service.report(false, { pageSize: 11 }));
    assert.doesNotMatch(JSON.stringify(first), new RegExp("b".repeat(64)));
  } finally {
    f.service.stop();
    f.db.close();
  }
});

test("admin record pagination validates input and never refreshes platform status", async () => {
  const f = fixture(),
    admin = "owned-pagination-admin-key-00000";
  const server = createGateway(
    { port: 18870, aliases: {} },
    "owned-pagination-inference-key-00000",
    { adapters: {}, checkins: f.service, adminKey: admin },
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = "http://127.0.0.1:" + (server.address() as any).port,
    headers = { authorization: "Bearer " + admin };
  try {
    for (let i = 0; i < 12; i++)
      f.db
        .prepare("INSERT INTO checkin_tasks VALUES(?,?,?,?,?,?,?,?,?)")
        .run(
          "trae-client",
          "c".repeat(64),
          "2026-12-05",
          "fixture-" + i,
          "claimed",
          null,
          null,
          "automatic",
          new Date(time + i).toISOString(),
        );
    const response = await fetch(
      base + "/admin/api/checkins?page=2&pageSize=10",
      { headers },
    );
    assert.equal(response.status, 200);
    const report = await response.json();
    assert.equal(report.pagination.page, 2);
    assert.equal(report.pagination.total, 12);
    assert.equal(report.records.length, 2);
    assert.equal(f.reads, 0);
    assert.equal(
      (await fetch(base + "/admin/api/checkins?page=0", { headers })).status,
      400,
    );
    assert.equal(
      (await fetch(base + "/admin/api/checkins?pageSize=999", { headers }))
        .status,
      400,
    );
    assert.equal(f.claims, 0);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    f.service.stop();
    f.db.close();
  }
});

test("randomWindowMinutes produces stable per-day randomized schedules and delays tick until target time", async () => {
  const f = fixture();
  try {
    const s = f.service.settings();
    assert.equal(s.randomWindowMinutes, 0);
    // Invalid random window rejected
    assert.throws(() =>
      f.service.updateSettings({ ...s, randomWindowMinutes: -1 }),
    );
    assert.throws(() =>
      f.service.updateSettings({ ...s, randomWindowMinutes: 999 }),
    );

    const updated = f.service.updateSettings({
      ...s,
      time: "09:00",
      randomWindowMinutes: 120,
      enabled: { ...s.enabled, "minimax-client": true },
    });
    assert.equal(updated.randomWindowMinutes, 120);

    const tDay1 = f.service.scheduledTimeForDay(
      "2026-12-05",
      "09:00",
      120,
      "minimax-client",
    );
    const tDay1Again = f.service.scheduledTimeForDay(
      "2026-12-05",
      "09:00",
      120,
      "minimax-client",
    );
    assert.equal(tDay1, tDay1Again);
    assert.ok(tDay1 >= "09:00" && tDay1 <= "11:00", `unexpected ${tDay1}`);

    // Across 14 consecutive days, randomized times should not all be identical
    const distinct = new Set(
      Array.from({ length: 14 }, (_, i) =>
        f.service.scheduledTimeForDay(
          `2026-12-${String(i + 1).padStart(2, "0")}`,
          "09:00",
          120,
          "minimax-client",
        ),
      ),
    );
    assert.ok(distinct.size > 1);

    // Tick 1 minute before randomized target does not claim; tick at target claims
    const targetMs = Date.parse(`2026-12-05T${tDay1}:00+08:00`);
    f.setNow(targetMs - 60000);
    await f.service.tick();
    assert.equal(f.claims, 0);

    const rBefore = await f.service.report();
    assert.equal(rBefore.todayScheduledTime, tDay1);

    f.setNow(targetMs);
    await f.service.tick();
    assert.equal(f.claims, 1);
  } finally {
    f.service.stop();
    f.db.close();
  }
});
