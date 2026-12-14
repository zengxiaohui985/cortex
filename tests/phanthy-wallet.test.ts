import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { once } from "node:events";
import { PhanthyWallet } from "../packages/core/phanthy-wallet.ts";
import { phanthyCreditQuota } from "../packages/core/quota.ts";
import { createGateway } from "../apps/gateway/main.ts";
const data = (points: number) =>
  phanthyCreditQuota({
    available: true,
    balance: { availablePoints: points },
    balanceFetchedAt: "2026-12-14T10:00:00Z",
    plan: { name: "not persisted" },
  });
test("offline fallback survives service recreation and preserves zero, time and whitelist", async () => {
  const db = new DatabaseSync(":memory:");
  const launch = async () => {
    throw Error("unexpected launch");
  };
  const offline = async () => {
    throw Error("closed");
  };
  const first = new PhanthyWallet(db, offline, launch);
  assert.equal((await first.read()).groups.length, 0);
  first.stop();
  const w = new PhanthyWallet(db, async () => data(0), launch);
  assert.equal((await w.read()).status, "available");
  w.stop();
  const next = new PhanthyWallet(db, offline, launch);
  const old = await next.read();
  assert.ok(old.cached);
  assert.equal(old.groups[0].credits?.availablePoints, 0);
  assert.equal(old.groups[0].credits?.updatedAt, "2026-12-14T10:00:00.000Z");
  assert.ok(!JSON.stringify(old).includes("not persisted"));
  next.stop();
  db.close();
});
test("manual refresh handles cold startup, shares one launch, check-in and passive reads never launch", async () => {
  const db = new DatabaseSync(":memory:");
  let launches = 0,
    reads = 0;
  const w = new PhanthyWallet(
    db,
    async () => (++reads < 3 ? { groups: [] } : data(9421)),
    async () => {
      launches++;
      return "desktop_started";
    },
    Date.now,
    async () => {},
  );
  const [a, b] = await Promise.all([w.refresh(true), w.refresh(true)]);
  assert.equal(a, b);
  assert.equal(launches, 1);
  assert.equal(reads, 3);
  assert.equal(a.groups[0].credits?.availablePoints, 9421);
  await w.refresh(false);
  await w.read();
  assert.equal(launches, 1);
  assert.equal(reads, 4);
  w.stop();
  db.close();
});
test("only an explicit local admin POST can launch the desktop when direct read fails, and skips launch when already available", async () => {
  const db = new DatabaseSync(":memory:");
  let launches = 0;
  let directReady = false;
  const w = new PhanthyWallet(
    db,
    async () => (directReady || launches > 0 ? data(35) : { groups: [] }),
    async () => {
      launches++;
      return "desktop_running";
    },
    Date.now,
    async () => {},
  );
  const key = "test-admin-key-".repeat(3);
  const server = createGateway(
    { port: 18870, aliases: {} },
    "example-inference-".repeat(3),
    { adapters: {}, adminKey: key, phanthyWallet: w },
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base =
    "http://127.0.0.1:" + (server.address() as any).port + "/admin/api/quotas";
  const headers = {
    authorization: "Bearer " + key,
    "content-type": "application/json",
  };
  const url = base + "/phanthy/refresh";
  try {
    assert.equal((await fetch(url, { method: "POST" })).status, 401);
    assert.equal(
      (await fetch(url, { headers, method: "POST", body: "{}" })).status,
      400,
    );
    assert.equal((await fetch(base + "?refresh=1", { headers })).status, 200);
    assert.equal(launches, 0);
    // When direct cloud read succeeds, manual refresh does not launch desktop.
    directReady = true;
    const directRes = await fetch(url, {
      headers,
      method: "POST",
      body: '{"confirm":true}',
    });
    assert.equal((await directRes.json()).groups[0].credits.availablePoints, 35);
    assert.equal(launches, 0);
    // When direct read fails, explicit manual POST falls back to launching desktop.
    directReady = false;
    const r = await fetch(url, {
      headers,
      method: "POST",
      body: '{"confirm":true}',
    });
    assert.equal((await r.json()).groups[0].credits.availablePoints, 35);
    assert.equal(launches, 1);
  } finally {
    server.close();
    await once(server, "close");
    db.close();
  }
});
