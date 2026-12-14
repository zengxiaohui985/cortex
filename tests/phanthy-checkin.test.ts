import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { CheckinService, checkinDay } from "../packages/core/checkin.ts";
import { phanthyCheckin } from "../packages/backend-adapters/phanthy-checkin.ts";
const ctx = { salt: "test", signal: new AbortController().signal };
function fixture(...states: string[]) {
  let started = 0;
  const io = {
    path: () =>
      process.platform === "win32"
        ? "C:\\Test\\PhanthyWork.exe"
        : "/Applications/PhanthyWork.app",
    observe: async () => (states.length > 1 ? states.shift()! : states[0]),
    start: async () => {
      started++;
    },
    wait: async () => undefined,
  };
  return { io, starts: () => started };
}
test("read-only refresh does not start desktop", async () => {
  const f = fixture("closed");
  assert.equal((await phanthyCheckin("status", ctx, f.io)).status, "available");
  assert.equal(f.starts(), 0);
});
test("start once, wait for daily card, use reported amount", async () => {
  const f = fixture("closed", "closed", "waiting", "213");
  const result = await phanthyCheckin("claim", ctx, f.io);
  assert.equal(result.status, "claimed");
  assert.equal(result.earnedPoints, 213);
  assert.equal(f.starts(), 1);
});
for (const state of ["unreadable", "unknown", "waiting", "0", "300 credits"]) {
  test("no unverified credit or relaunch for " + state, async () => {
    const f = fixture(state);
    const result = await phanthyCheckin("claim", ctx, f.io);
    assert.notEqual(result.status, "claimed");
    assert.equal(result.earnedPoints, undefined);
    assert.equal(f.starts(), 0);
  });
}
test("cancelled and stale attempts do not launch", async () => {
  const f = fixture("closed");
  await assert.rejects(
    phanthyCheckin("claim", { ...ctx, signal: AbortSignal.abort() }, f.io),
  );
  await assert.rejects(
    phanthyCheckin("claim", { ...ctx, expectedDay: "2000-01-01" }, f.io),
  );
  assert.equal(f.starts(), 0);
});
test("automatic attempts coalesce and retry observation without duplicate launch or credit", async () => {
  const db = new DatabaseSync(":memory:");
  let now = Date.parse(checkinDay() + "T10:01:00+08:00");
  const f = fixture("closed");
  const id = "phanthy-client";
  const svc = new CheckinService(
    db,
    {
      [id]: {
        inspect: (c) => phanthyCheckin("status", c, f.io),
        claim: (c) => phanthyCheckin("claim", c, f.io),
      },
    },
    () => now,
  );
  try {
    const settings = svc.settings();
    assert.equal(settings.enabled[id], false);
    settings.enabled[id] = true;
    svc.updateSettings(settings);
    await Promise.all([svc.tick(), svc.tick()]);
    assert.equal(f.starts(), 1);
    now += 16 * 60000;
    await svc.tick();
    assert.equal(f.starts(), 1);
    assert.equal((await svc.report()).todayPoints.length, 0);
    f.io.observe = async () => "300";
    now += 16 * 60000;
    await svc.tick();
    assert.equal((await svc.report()).todayPoints[0].points, 300);
    f.io.observe = async () => "closed";
    await svc.inspect(id);
    await svc.claim(id);
    assert.equal(f.starts(), 1);
    assert.equal((await svc.report()).records.length, 1);
  } finally {
    svc.stop();
    db.close();
  }
});
test("stale rewards from a previous day are not counted", async () => {
  const f = fixture("stale");
  const result = await phanthyCheckin("claim", ctx, f.io);
  assert.equal(result.failureCode, "desktop_stale");
  assert.equal(f.starts(), 0);
});
