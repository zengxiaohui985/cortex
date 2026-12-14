import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import {
  CheckinService,
  checkinDay,
  type CheckinContext,
} from "../packages/core/checkin.ts";
import { phanthyCheckin } from "../packages/backend-adapters/phanthy-checkin.ts";
const id = "phanthy-client";
const ctx = { salt: "test", signal: new AbortController().signal };
function fixture(running = false) {
  const calls: string[] = [];
  const io = {
    path: () =>
      process.platform === "win32"
        ? "C:\\Test\\PhanthyWork.exe"
        : "/Applications/PhanthyWork.app",
    async run(
      _: string,
      action: string,
    ): Promise<"desktop_running" | "desktop_started" | "available"> {
      calls.push(action);
      if (running) return "desktop_running";
      return action === "claim" ? "desktop_started" : "available";
    },
  };
  const drivers = {
    [id]: {
      inspect: (c: CheckinContext) => phanthyCheckin("status", c, io),
      claim: (c: CheckinContext) => phanthyCheckin("claim", c, io),
    },
  };
  return {
    io,
    calls,
    drivers,
    setRunning: (value: boolean) => (running = value),
  };
}
for (const running of [false, true]) {
  test(
    "one daily action across refresh, repeated ticks and restart, running=" +
      running,
    async () => {
      const f = fixture(running),
        db = new DatabaseSync(":memory:");
      let now = Date.parse(checkinDay() + "T09:59:00+08:00");
      const create = () => new CheckinService(db, f.drivers, () => now);
      let svc = create();
      try {
        const settings = svc.settings();
        assert.equal(settings.enabled[id], false);
        settings.enabled[id] = true;
        svc.updateSettings(settings);
        await svc.tick();
        assert.deepEqual(f.calls, []);
        await svc.inspect(id);
        assert.deepEqual(f.calls, ["status"]);
        now += 60000;
        await Promise.all([svc.tick(), svc.tick()]);
        const expected = running ? "desktop_running" : "desktop_started";
        const report = await svc.report();
        assert.equal(report.records[0].status, expected);
        assert.equal(report.records[0].earnedPoints, null);
        assert.equal(report.todayPoints.length, 0);
        svc.stop();
        svc = create();
        f.setRunning(false);
        now += 16 * 60000;
        await svc.tick();
        assert.equal((await svc.inspect(id)).status, expected);
        assert.equal((await svc.claim(id)).status, expected);
        assert.equal(
          f.calls.filter((c) => c === "claim").length,
          running ? 0 : 1,
        );
      } finally {
        svc.stop();
        db.close();
      }
    },
  );
}
test("refresh while running does not consume the scheduled action", async () => {
  const f = fixture(true),
    db = new DatabaseSync(":memory:");
  const svc = new CheckinService(db, f.drivers);
  try {
    assert.equal((await svc.inspect(id)).failureCode, "desktop_open");
    f.setRunning(false);
    assert.equal((await svc.claim(id)).status, "desktop_started");
  } finally {
    svc.stop();
    db.close();
  }
});
test("cancelled and stale attempts do not launch", async () => {
  const f = fixture();
  await assert.rejects(
    phanthyCheckin("claim", { ...ctx, signal: AbortSignal.abort() }, f.io),
  );
  await assert.rejects(
    phanthyCheckin("claim", { ...ctx, expectedDay: "2000-01-01" }, f.io),
  );
  assert.deepEqual(f.calls, []);
});
test("missing client is not launched", async () => {
  const f = fixture();
  assert.equal(
    (await phanthyCheckin("claim", ctx, { ...f.io, path: () => null }))
      .failureCode,
    "desktop_missing",
  );
  assert.deepEqual(f.calls, []);
});
