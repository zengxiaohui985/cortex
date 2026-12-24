import { createHash, randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
export const checkinPlatforms = {
  "workbuddy-client": "WorkBuddy",
  "codebuddy-intl-client": "WorkBuddy 国际版",
  "trae-client": "TRAE",
  "minimax-client": "MiniMax Code",
  "qoder-client": "Qoder",
  "lobsterai-client": "LobsterAI",
  "phanthy-client": "PhanthyWork",
} as const;
export type CheckinStatus =
  | "desktop_started"
  | "desktop_running"
  | "unknown"
  | "available"
  | "claimed"
  | "unavailable"
  | "login_required"
  | "authorization_required"
  | "failed"
  | "pending"
  | "claiming";
export type CheckinSnapshot = {
  account: string;
  day: string;
  activity: string;
  status: CheckinStatus;
  expectedPoints: number | null;
  earnedPoints?: number | null;
  expiresAt?: string | null;
  message?: string;
  failureCode?: string;
};
export type CheckinContext = {
  salt: string;
  signal: AbortSignal;
  expectedAccount?: string;
  expectedDay?: string;
};
export type CheckinDriver = {
  inspect(context: CheckinContext): Promise<CheckinSnapshot>;
  claim(context: CheckinContext): Promise<CheckinSnapshot>;
};
export const checkinDay = (time = Date.now()) =>
  new Date(time + 8 * 3600000).toISOString().slice(0, 10);
const messages: Record<string, string> = {
  desktop_started: "今日已启动，未核验积分",
  desktop_running: "客户端已打开，今日已跳过",
  available: "今日尚未签到",
  claimed: "今日已签到",
  unavailable: "今日暂不可领取",
  login_required: "请先在官方客户端或 CLI 登录",
  authorization_required: "尚未授权此平台的签到访问",
  failed: "暂时无法查询，请稍后刷新",
  pending: "前次领取结果待确认，不会重复提交",
  claiming: "正在领取，请稍候",
  unknown: "尚未查询今日签到状态",
};
const failureMessages: Record<string, string> = {
  desktop_open: "客户端正在运行，已保持原样",
  desktop_launch_failed: "未能启动桌面端，请检查安装路径和桌面会话",
  desktop_missing: "未找到 PhanthyWork 桌面端",
  daily_not_offered: "官方尚未向当前账号提供每日签到活动，稍后自动检查",
  official_server_error: "官方签到服务异常（HTTP 5xx），稍后自动重试查询",
  rate_limited: "官方签到接口限流，请稍后重试",
  login_required: "登录已失效，请在官方客户端或 CLI 重新登录",
  client_incompatible: "客户端更新后接口已变化，需要更新签到适配",
  network_error: "无法连接官方签到服务，请检查网络后重试",
};
const validPoints = (n: unknown): n is number =>
  typeof n === "number" && Number.isFinite(n) && n >= 0;
export function cleanCheckin(value: CheckinSnapshot): CheckinSnapshot {
  if (
    !value ||
    !Object.hasOwn(messages, value.status) ||
    !/^[a-f0-9]{64}$/.test(value.account) ||
    !/^\d{4}-\d{2}-\d{2}$/.test(value.day) ||
    typeof value.activity !== "string" ||
    value.activity.length > 150
  )
    throw Error("invalid_checkin_snapshot");
  return {
    account: value.account,
    day: value.day,
    activity: value.activity,
    status: value.status,
    expectedPoints: validPoints(value.expectedPoints)
      ? value.expectedPoints
      : null,
    earnedPoints: validPoints(value.earnedPoints) ? value.earnedPoints : null,
    expiresAt:
      typeof value.expiresAt === "string" &&
      Number.isFinite(Date.parse(value.expiresAt))
        ? value.expiresAt
        : null,
    ...(["failed", "unavailable"].includes(value.status) &&
    Object.hasOwn(failureMessages, value.failureCode ?? "")
      ? {
          failureCode: value.failureCode,
          message: failureMessages[value.failureCode!],
        }
      : { message: messages[value.status] }),
  };
}
export class CheckinService {
  private pending = new Map<string, Promise<CheckinSnapshot>>();
  private readings = new Map<string, Promise<CheckinSnapshot>>();
  private controller = new AbortController();
  private timer?: ReturnType<typeof setInterval>;
  private stopped = false;
  private lastAuto = new Map<string, number>();
  readonly salt: string;
  private db: DatabaseSync;
  private drivers: Record<string, CheckinDriver>;
  private now: () => number;
  private onClaimed: (backend: string) => void;
  constructor(
    db: DatabaseSync,
    drivers: Record<string, CheckinDriver>,
    now = Date.now,
    onClaimed: (backend: string) => void = () => {},
  ) {
    this.db = db;
    this.drivers = drivers;
    this.now = now;
    this.onClaimed = onClaimed;
    db.exec(`CREATE TABLE IF NOT EXISTS checkin_settings (id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS checkin_snapshots (backend TEXT PRIMARY KEY, value TEXT NOT NULL, checked_at TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS checkin_tasks (backend TEXT NOT NULL, account TEXT NOT NULL, day TEXT NOT NULL, activity TEXT NOT NULL, status TEXT NOT NULL, earned_points REAL, expires_at TEXT, source TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(backend,account,day,activity));`);
    db.prepare(
      "INSERT OR IGNORE INTO checkin_settings(id,value) VALUES(1,?)",
    ).run(
      JSON.stringify({
        time: "10:00",
        randomWindowMinutes: 0,
        timezone: "Asia/Shanghai",
        enabled: Object.fromEntries(
          Object.keys(checkinPlatforms).map((id) => [id, false]),
        ),
        salt: randomBytes(32).toString("hex"),
        revision: 1,
      }),
    );
    this.salt = this.rawSettings().salt;
    // A process may have exited after dispatch. Reconcile with the official status, never replay blindly.
    db.prepare(
      "UPDATE checkin_tasks SET status='pending' WHERE status='claiming'",
    ).run();
  }
  private rawSettings(): any {
    return JSON.parse(
      (
        this.db
          .prepare("SELECT value FROM checkin_settings WHERE id=1")
          .get() as any
      ).value,
    );
  }
  settings() {
    const stored = this.rawSettings();
    // Migrate new platforms while preserving the user's schedule, consent salt and switches.
    let migrated = false;
    if (
      Object.keys(checkinPlatforms).some(
        (id) => typeof stored.enabled[id] !== "boolean",
      )
    ) {
      stored.enabled = Object.fromEntries(
        Object.keys(checkinPlatforms).map((id) => [
          id,
          stored.enabled[id] === true,
        ]),
      );
      migrated = true;
    }
    if (typeof stored.randomWindowMinutes !== "number") {
      stored.randomWindowMinutes = 0;
      migrated = true;
    }
    if (migrated) {
      stored.revision += 1;
      this.db
        .prepare("UPDATE checkin_settings SET value=? WHERE id=1")
        .run(JSON.stringify(stored));
    }
    const { salt: _salt, ...publicSettings } = stored;
    return publicSettings;
  }
  updateSettings(value: any) {
    const old = this.rawSettings();
    if (value?.revision !== old.revision)
      throw Error("checkin_settings_conflict");
    const nextRandomWindow =
      value.randomWindowMinutes === undefined
        ? (typeof old.randomWindowMinutes === "number" ? old.randomWindowMinutes : 0)
        : value.randomWindowMinutes;
    if (
      typeof value.time !== "string" ||
      !/^([01]\d|2[0-3]):[0-5]\d$/.test(value.time) ||
      typeof nextRandomWindow !== "number" ||
      !Number.isInteger(nextRandomWindow) ||
      nextRandomWindow < 0 ||
      nextRandomWindow > 720 ||
      !value.enabled ||
      typeof value.enabled !== "object" ||
      Object.keys(value.enabled).some(
        (k) => !Object.hasOwn(checkinPlatforms, k),
      ) ||
      Object.keys(checkinPlatforms).some(
        (k) => typeof value.enabled[k] !== "boolean",
      )
    )
      throw Error("invalid_checkin_settings");
    const next = {
      ...old,
      time: value.time,
      randomWindowMinutes: nextRandomWindow,
      enabled: value.enabled,
      revision: old.revision + 1,
    };
    this.db
      .prepare("UPDATE checkin_settings SET value=? WHERE id=1")
      .run(JSON.stringify(next));
    this.lastAuto.clear();
    return this.settings();
  }
  private cached(backend: string): CheckinSnapshot | null {
    const row = this.db
      .prepare("SELECT value FROM checkin_snapshots WHERE backend=?")
      .get(backend) as any;
    if (!row) return null;
    const value = JSON.parse(row.value);
    return value.day === checkinDay(this.now()) ? value : null;
  }
  private save(backend: string, value: CheckinSnapshot) {
    const clean = cleanCheckin(value);
    if (this.stopped) return clean;
    this.db
      .prepare(
        "INSERT INTO checkin_snapshots(backend,value,checked_at) VALUES(?,?,?) ON CONFLICT(backend) DO UPDATE SET value=excluded.value,checked_at=excluded.checked_at",
      )
      .run(backend, JSON.stringify(clean), new Date(this.now()).toISOString());
    return clean;
  }
  private unavailable(
    backend: string,
    status: CheckinStatus = "failed",
  ): CheckinSnapshot {
    return {
      account: "0".repeat(64),
      day: checkinDay(this.now()),
      activity: "daily",
      status,
      expectedPoints: null,
      message: messages[status],
    };
  }
  inspect(backend: string): Promise<CheckinSnapshot> {
    if (!Object.hasOwn(checkinPlatforms, backend))
      return Promise.reject(Error("unknown_checkin_platform"));
    if (this.pending.has(backend)) return this.pending.get(backend)!;
    if (this.readings.has(backend)) return this.readings.get(backend)!;
    if (backend === "phanthy-client") {
      const cached = this.cached(backend);
      if (
        cached &&
        ["desktop_started", "desktop_running", "claimed"].includes(
          cached.status,
        )
      )
        return Promise.resolve(cached);
    }
    const work = (async () => {
      try {
        if (this.stopped) throw Error();
        const driver = this.drivers[backend];
        if (!driver) return this.unavailable(backend, "unavailable");
        const value = cleanCheckin(
          await driver.inspect({
            salt: this.salt,
            signal: this.controller.signal,
          }),
        );
        if (backend === "phanthy-client") {
          // A refresh must not consume today's scheduled run.
          return this.save(
            backend,
            value.status === "desktop_running"
              ? { ...value, status: "unavailable", failureCode: "desktop_open" }
              : value,
          );
        }
        const record = this.task(backend, value);
        if (record?.status === "claimed" && value.status === "claimed") {
          value.earnedPoints = record.earned_points;
          value.expiresAt = record.expires_at;
        } else if (
          record?.status === "pending" ||
          record?.status === "claiming"
        ) {
          if (value.status === "claimed")
            this.record(backend, value, "already_claimed", null, record.source);
          else if (value.status === "available") value.status = "pending";
        }
        return this.save(backend, value);
      } catch (error) {
        return this.save(backend, this.failure(backend, error));
      }
    })();
    this.readings.set(backend, work);
    void work.then(
      () => this.readings.delete(backend),
      () => this.readings.delete(backend),
    );
    return work;
  }
  private failure(backend: string, error: unknown): CheckinSnapshot {
    const code = error instanceof Error ? error.message : "";
    return {
      ...this.unavailable(backend),
      ...(Object.hasOwn(failureMessages, code) ? { failureCode: code } : {}),
    };
  }
  private task(backend: string, v: CheckinSnapshot): any {
    return this.db
      .prepare(
        "SELECT * FROM checkin_tasks WHERE backend=? AND account=? AND day=? AND activity=?",
      )
      .get(backend, v.account, v.day, v.activity);
  }
  private record(
    backend: string,
    v: CheckinSnapshot,
    status: string,
    points: number | null,
    source: string,
  ) {
    if (this.stopped) return;
    this.db
      .prepare(
        "INSERT INTO checkin_tasks(backend,account,day,activity,status,earned_points,expires_at,source,updated_at) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(backend,account,day,activity) DO UPDATE SET status=excluded.status,earned_points=excluded.earned_points,expires_at=excluded.expires_at,source=excluded.source,updated_at=excluded.updated_at",
      )
      .run(
        backend,
        v.account,
        v.day,
        v.activity,
        status,
        points,
        v.expiresAt ?? null,
        source,
        new Date(this.now()).toISOString(),
      );
  }
  claim(backend: string, source = "manual"): Promise<CheckinSnapshot> {
    if (!Object.hasOwn(checkinPlatforms, backend))
      return Promise.reject(Error("unknown_checkin_platform"));
    if (this.pending.has(backend)) return this.pending.get(backend)!;
    const work = (async () => {
      // Yield so the pending lock is installed before any asynchronous adapter work.
      await Promise.resolve();
      const previousRead = this.readings.get(backend);
      if (previousRead) await previousRead;
      const driver = this.drivers[backend];
      if (!driver)
        return this.save(backend, this.unavailable(backend, "unavailable"));
      if (backend === "phanthy-client") {
        const cached = this.cached(backend);
        if (
          cached &&
          ["desktop_started", "desktop_running", "claimed"].includes(
            cached.status,
          )
        )
          return cached;
        try {
          const ctx = { salt: this.salt, signal: this.controller.signal };
          const state = cleanCheckin(await driver.inspect(ctx));
          if (this.stopped || state.day !== checkinDay(this.now()))
            return state;
          const old = this.task(backend, state);
          if (
            old?.status === "desktop_started" ||
            old?.status === "desktop_running"
          )
            return this.save(backend, { ...state, status: old.status });
          const result =
            state.status === "available"
              ? cleanCheckin(
                  await driver.claim({
                    ...ctx,
                    expectedDay: state.day,
                    expectedAccount: state.account,
                  }),
                )
              : state;
          if (
            result.day !== state.day ||
            result.account !== state.account ||
            result.activity !== state.activity
          )
            throw Error("checkin_identity_changed");
          if (
            result.status === "desktop_started" ||
            result.status === "desktop_running"
          ) {
            this.record(backend, result, result.status, null, source);
            if (!this.stopped) this.onClaimed(backend);
          }
          return this.save(backend, result);
        } catch (error) {
          return this.save(backend, this.failure(backend, error));
        }
      }
      let current: CheckinSnapshot;
      try {
        this.controller.signal.throwIfAborted();
        current = cleanCheckin(
          await driver.inspect({
            salt: this.salt,
            signal: this.controller.signal,
          }),
        );
      } catch (error) {
        return this.save(backend, this.failure(backend, error));
      }
      if (this.stopped) return current;
      const old = this.task(backend, current);
      if (current.status === "claimed") {
        if (old?.status === "claimed") {
          current.earnedPoints = old.earned_points;
          current.expiresAt = old.expires_at;
        } else if (!old || old.status !== "already_claimed") {
          this.record(backend, current, "already_claimed", null, source);
        }
        return this.save(backend, current);
      }
      if (current.status !== "available") return this.save(backend, current);
      if (
        old &&
        ["claimed", "claiming", "pending", "already_claimed"].includes(
          old.status,
        )
      )
        return this.save(backend, {
          ...current,
          status: "pending",
          earnedPoints: null,
        });
      const reserved = this.db
        .prepare(
          "INSERT OR IGNORE INTO checkin_tasks(backend,account,day,activity,status,earned_points,expires_at,source,updated_at) VALUES(?,?,?,?,'claiming',NULL,NULL,?,?)",
        )
        .run(
          backend,
          current.account,
          current.day,
          current.activity,
          source,
          new Date(this.now()).toISOString(),
        );
      if (!reserved.changes)
        return this.save(backend, {
          ...current,
          status: "pending",
          earnedPoints: null,
        });
      this.save(backend, { ...current, status: "claiming" });
      try {
        this.controller.signal.throwIfAborted();
        const result = cleanCheckin(
          await driver.claim({
            salt: this.salt,
            signal: this.controller.signal,
            expectedAccount: current.account,
            expectedDay: current.day,
          }),
        );
        if (
          result.account !== current.account ||
          result.day !== current.day ||
          result.activity !== current.activity
        )
          throw Error("checkin_identity_changed");
        if (result.status !== "claimed")
          throw Error("checkin_claim_unconfirmed");
        this.record(
          backend,
          result,
          "claimed",
          result.earnedPoints ?? null,
          source,
        );
        if (!this.stopped) this.onClaimed(backend);
        return this.save(backend, result);
      } catch {
        const waiting = {
          ...current,
          status: "pending" as const,
          earnedPoints: null,
        };
        this.record(backend, waiting, "pending", null, source);
        if (this.stopped) return waiting;
        // A status read is safe after a possibly committed claim; a second claim is not.
        try {
          const refreshed = cleanCheckin(
            await driver.inspect({
              salt: this.salt,
              signal: this.controller.signal,
            }),
          );
          if (
            refreshed.account === current.account &&
            refreshed.status === "claimed"
          ) {
            this.record(backend, refreshed, "already_claimed", null, source);
            this.onClaimed(backend);
            return this.save(backend, refreshed);
          }
        } catch {}
        return this.save(backend, waiting);
      }
    })();
    this.pending.set(backend, work);
    void work.then(
      () => this.pending.delete(backend),
      () => this.pending.delete(backend),
    );
    return work;
  }
  async report(
    refresh = false,
    paging: { page?: number; pageSize?: number } = {},
  ) {
    const requestedPage = paging.page ?? 1,
      pageSize = paging.pageSize ?? 10;
    if (
      !Number.isSafeInteger(requestedPage) ||
      requestedPage < 1 ||
      ![10, 20, 50].includes(pageSize)
    )
      throw Error("invalid_checkin_pagination");
    const entries = await Promise.all(
      Object.entries(checkinPlatforms).map(async ([backend, name]) => {
        const value = refresh
          ? await this.inspect(backend)
          : (this.cached(backend) ?? this.unavailable(backend, "unknown"));
        const { account: _account, ...publicValue } = value;
        return { backend, name, ...publicValue };
      }),
    );
    const settings = this.settings();
    const day = checkinDay(this.now());
    const total = (
      this.db
        .prepare("SELECT COUNT(*) AS total FROM checkin_tasks")
        .get() as any
    ).total as number;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const page = Math.min(requestedPage, totalPages);
    const records = this.db
      .prepare(
        "SELECT backend,day,status,earned_points AS earnedPoints,expires_at AS expiresAt,source,updated_at AS updatedAt FROM checkin_tasks ORDER BY updated_at DESC,backend,day DESC,activity,account LIMIT ? OFFSET ?",
      )
      .all(pageSize, (page - 1) * pageSize);
    const todayRecords = this.db
      .prepare(
        "SELECT backend,SUM(earned_points) AS points FROM checkin_tasks WHERE day=? AND status='claimed' GROUP BY backend",
      )
      .all(day);
    const enabledIds = Object.keys(checkinPlatforms).filter(
      (id) => settings.enabled[id],
    );
    const todayScheduledTime = this.earliestScheduledTime(
      day,
      settings.time,
      settings.randomWindowMinutes ?? 0,
      enabledIds,
    );
    return {
      settings,
      platforms: entries,
      records,
      pagination: { page, pageSize, total, totalPages },
      todayPoints: todayRecords,
      todayScheduledTime,
      nextRunAt: this.nextRun(
        settings.time,
        settings.randomWindowMinutes ?? 0,
        enabledIds,
      ),
      timezone: "Asia/Shanghai",
    };
  }
  scheduledTimeForDay(
    day: string,
    baseTime: string,
    randomWindowMinutes = 0,
    backend?: string,
  ): string {
    if (!randomWindowMinutes || randomWindowMinutes <= 0) return baseTime;
    const [hh, mm] = baseTime.split(":").map(Number);
    const baseMinutes = hh * 60 + mm;
    const digest = createHash("sha256")
      .update(
        `${this.salt}:${day}:${baseTime}:${randomWindowMinutes}:${backend ?? ""}`,
      )
      .digest();
    const offset = digest.readUInt32BE(0) % (randomWindowMinutes + 1);
    const total = Math.min(23 * 60 + 59, baseMinutes + offset);
    const outH = String(Math.floor(total / 60)).padStart(2, "0");
    const outM = String(total % 60).padStart(2, "0");
    return `${outH}:${outM}`;
  }
  private earliestScheduledTime(
    day: string,
    baseTime: string,
    randomWindowMinutes: number,
    enabledIds: string[],
  ): string {
    if (!randomWindowMinutes || randomWindowMinutes <= 0) return baseTime;
    const targets = enabledIds.length
      ? enabledIds.map((id) =>
          this.scheduledTimeForDay(day, baseTime, randomWindowMinutes, id),
        )
      : [this.scheduledTimeForDay(day, baseTime, randomWindowMinutes)];
    return targets.sort()[0];
  }
  private nextRun(
    time: string,
    randomWindowMinutes = 0,
    enabledIds: string[] = [],
  ) {
    const day = checkinDay(this.now());
    const todayTime = this.earliestScheduledTime(
      day,
      time,
      randomWindowMinutes,
      enabledIds,
    );
    const todayAt = Date.parse(day + "T" + todayTime + ":00+08:00");
    if (todayAt > this.now()) return new Date(todayAt).toISOString();
    const tomorrowDay = checkinDay(this.now() + 86400000);
    const tomorrowTime = this.earliestScheduledTime(
      tomorrowDay,
      time,
      randomWindowMinutes,
      enabledIds,
    );
    return new Date(
      Date.parse(tomorrowDay + "T" + tomorrowTime + ":00+08:00"),
    ).toISOString();
  }
  async tick() {
    if (this.stopped) return;
    const settings = this.settings();
    const day = checkinDay(this.now());
    const local = new Date(this.now() + 8 * 3600000)
      .toISOString()
      .slice(11, 16);
    const randomWindow = settings.randomWindowMinutes ?? 0;
    await Promise.all(
      Object.keys(checkinPlatforms)
        .filter((id) => settings.enabled[id])
        .map(async (id) => {
          const targetTime = this.scheduledTimeForDay(
            day,
            settings.time,
            randomWindow,
            id,
          );
          if (local < targetTime) return;
          if (
            this.pending.has(id) ||
            (this.lastAuto.has(id) &&
              this.lastAuto.get(id)! > this.now() - 15 * 60000)
          )
            return;
          this.lastAuto.set(id, this.now());
          await this.claim(id, "automatic");
        }),
    );
  }
  invalidate(backend?: string) {
    if (backend) {
      this.db
        .prepare("DELETE FROM checkin_snapshots WHERE backend=?")
        .run(backend);
      this.readings.delete(backend);
      this.lastAuto.delete(backend);
    } else {
      this.db.prepare("DELETE FROM checkin_snapshots").run();
      this.readings.clear();
      this.lastAuto.clear();
    }
  }
  start() {
    if (this.timer || this.stopped) return;
    this.timer = setInterval(() => void this.tick().catch(() => {}), 60000);
    this.timer.unref();
    void this.tick().catch(() => {});
  }
  stop() {
    this.stopped = true;
    clearInterval(this.timer);
    this.controller.abort();
  }
}
