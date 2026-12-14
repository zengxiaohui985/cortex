import type { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import type { BackendQuota, QuotaData } from "./quota.ts";

const identity = { backend: "phanthy-client", name: "PhanthyWork" };
type Snapshot = BackendQuota & { cached?: boolean };

// Keep the last known balance separate from live, routable quotas.
export class PhanthyWallet {
  private db: DatabaseSync;
  private reader: () => Promise<QuotaData>;
  private launch: () => Promise<string>;
  private controller = new AbortController();
  private timer?: ReturnType<typeof setInterval>;
  private pending?: Promise<Snapshot>;
  private sync?: Promise<Snapshot>;
  private latest?: Snapshot;
  private now: () => number;
  private wait: (ms: number, signal: AbortSignal) => Promise<void>;
  constructor(
    db: DatabaseSync,
    reader: () => Promise<QuotaData>,
    launch: () => Promise<string>,
    now = Date.now,
    wait = (ms: number, signal: AbortSignal): Promise<void> =>
      sleep(ms, undefined, { signal }),
  ) {
    this.db = db;
    this.reader = reader;
    this.launch = launch;
    this.now = now;
    this.wait = wait;
    db.exec(
      "CREATE TABLE IF NOT EXISTS phanthy_wallet (id INTEGER PRIMARY KEY CHECK(id=1), points REAL NOT NULL, updated_at TEXT NOT NULL)",
    );
  }
  private fallback(): Snapshot {
    const row = this.db
      .prepare("SELECT points,updated_at FROM phanthy_wallet WHERE id=1")
      .get();
    const base = {
      ...identity,
      status: "unavailable" as const,
      checkedAt: new Date(this.now()).toISOString(),
    };
    if (
      !row ||
      typeof row.points !== "number" ||
      typeof row.updated_at !== "string"
    )
      return { ...base, groups: [] };
    return {
      ...base,
      cached: true,
      groups: [
        {
          id: "account-credits",
          name: "账号积分",
          plan: null,
          windows: [],
          credits: {
            availablePoints: row.points,
            updatedAt: row.updated_at,
            balancePoints: null,
            reservedPoints: null,
          },
        },
      ],
    };
  }
  private async sample(): Promise<Snapshot> {
    const { signal } = this.controller;
    signal.throwIfAborted();
    const value = await this.reader().catch(() => null);
    signal.throwIfAborted();
    const credits = value?.groups[0]?.credits;
    if (!value || !credits || !Number.isFinite(credits.availablePoints))
      return this.fallback();
    const checkedAt = new Date(this.now()).toISOString();
    const updatedAt = credits.updatedAt ?? checkedAt;
    this.db
      .prepare(
        "INSERT OR REPLACE INTO phanthy_wallet(id,points,updated_at) VALUES (1,?,?)",
      )
      .run(credits.availablePoints, updatedAt);
    return {
      ...identity,
      status: "available",
      checkedAt,
      groups: value.groups,
    };
  }
  read(force = false): Promise<Snapshot> {
    if (this.pending) return this.pending;
    if (
      !force &&
      this.latest &&
      this.now() - Date.parse(this.latest.checkedAt) < 55000
    )
      return Promise.resolve(this.latest);
    this.pending = this.sample()
      .then((data) => (this.latest = data))
      .finally(() => {
        this.pending = undefined;
      });
    return this.pending;
  }
  // A check-in already handled the desktop. Only the explicit refresh button may launch it here.
  refresh(manual: boolean) {
    if (this.sync) return this.sync;
    this.sync = this.collect(manual).finally(() => {
      this.sync = undefined;
    });
    return this.sync;
  }
  private async collect(manual: boolean) {
    const signal = this.controller.signal;
    signal.throwIfAborted();
    // Try direct read (cloud API or already-running desktop) before launching desktop.
    const initial = await this.read(true);
    if (initial.status === "available") return initial;
    if (manual) {
      const status = await this.launch();
      if (status !== "desktop_running" && status !== "desktop_started")
        throw Error("desktop_launch_failed");
    }
    const start = this.now();
    let result: Snapshot = initial;
    for (const ms of [0, 2000, 3000, 5000, 8000, 10000]) {
      if (ms) await this.wait(ms, signal);
      result = await this.read(true);
      if (result.status === "available" || this.now() - start >= 35000) break;
    }
    return result;
  }
  start() {
    if (this.timer) return;
    const poll = () => void this.read().catch(() => {});
    this.timer = setInterval(poll, 60000);
    this.timer.unref();
    poll();
  }
  stop() {
    clearInterval(this.timer);
    this.controller.abort();
  }
}
