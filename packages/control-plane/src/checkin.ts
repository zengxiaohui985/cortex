import {
  CortexError,
  type ChannelRegistryReader,
  type CheckinOutcome,
} from "@cortex/contracts";
import {
  formatDayInTz,
  type CheckinChannelPlan,
  type CheckinStore,
  type ConfigStore,
} from "@cortex/storage";

const MAX_TIMEOUT_MS = 2_147_483_000;

function isSchedulableCheckinMode(mode: string): boolean {
  return mode === "auto" || mode === "desktop_launch_only";
}

export function addDaysInTz(day: string, deltaDays: number): string {
  const base = new Date(`${day}T12:00:00Z`).getTime();
  const next = new Date(base + deltaDays * 86_400_000);
  const y = next.getUTCFullYear();
  const m = String(next.getUTCMonth() + 1).padStart(2, "0");
  const d = String(next.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function computeTzOffsetMs(utcMs: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(utcMs));
  const num = (t: Intl.DateTimeFormatPartTypes) => Number(parts.find((p) => p.type === t)?.value ?? "0");
  const tzAsUtc = Date.UTC(
    num("year"),
    num("month") - 1,
    num("day"),
    num("hour") % 24,
    num("minute"),
    num("second"),
  );
  return tzAsUtc - utcMs;
}

export function computeTodayScheduledAtMs(
  day: string,
  timeStr: string,
  randomWindowMinutes: number,
  randomValue: number = Math.random(),
  timeZone: string = "Asia/Shanghai",
): number {
  const dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  const year = dm ? Number(dm[1]) : 1970;
  const month = dm ? Number(dm[2]) : 1;
  const dom = dm ? Number(dm[3]) : 1;
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(timeStr);
  const hh = m ? Number(m[1]) : 10;
  const mm = m ? Number(m[2]) : 0;

  const guessMs = Date.UTC(year, month - 1, dom, hh, mm, 0);
  const off1 = computeTzOffsetMs(guessMs, timeZone);
  const est1 = guessMs - off1;
  const off2 = computeTzOffsetMs(est1, timeZone);
  const baseMs = guessMs - off2;

  const win = Math.max(0, Math.min(720, Math.round(randomWindowMinutes)));
  const offsetMs = Math.round(randomValue * win * 60_000);
  return baseMs + offsetMs;
}

export interface CheckinServiceOptions {
  now?: () => number;
  random?: () => number;
}

export class CheckinService {
  private readonly registry: ChannelRegistryReader;
  private readonly config: ConfigStore;
  private readonly store: CheckinStore;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly inFlight = new Set<string>();
  private schedulerActive = false;
  private schedulerGeneration = 0;

  constructor(
    registry: ChannelRegistryReader,
    config: ConfigStore,
    store: CheckinStore,
    opts?: CheckinServiceOptions,
  ) {
    this.registry = registry;
    this.config = config;
    this.store = store;
    this.now = opts?.now ?? (() => Date.now());
    this.random = opts?.random ?? (() => Math.random());
  }

  getTodayDay(): string {
    const sched = this.config.getCheckinSchedule();
    return formatDayInTz(this.now(), sched.timezone || "Asia/Shanghai");
  }

  ensureChannelPlan(
    channelId: string,
    opts?: { forceReroll?: boolean; targetDay?: string },
  ): CheckinChannelPlan {
    const sched = this.config.getCheckinSchedule();
    const nowMs = this.now();
    const today = formatDayInTz(nowMs, sched.timezone || "Asia/Shanghai");
    const tomorrow = addDaysInTz(today, 1);
    const rec = this.store.get(today, channelId);
    const doneToday = Boolean(
      (rec?.status === "claimed" && rec.final) ||
        rec?.status === "desktop_started" ||
        rec?.status === "already_running_desktop",
    );
    const existing = this.config.getCheckinChannelPlan(channelId);

    let day: string;
    if (opts?.targetDay) {
      day = opts.targetDay;
    } else if (doneToday) {
      if (!opts?.forceReroll && existing && existing.day >= tomorrow && !existing.fired) {
        return existing;
      }
      day = tomorrow;
    } else if (!opts?.forceReroll && existing) {
      if (existing.day === today && !existing.fired) {
        if (existing.scheduledAtMs > nowMs || sched.autoOnStartup) {
          return existing;
        }
        day = tomorrow;
      } else if (existing.day > today && !existing.fired) {
        return existing;
      } else if (existing.day === today && existing.fired) {
        day = tomorrow;
      } else {
        day = today;
      }
    } else {
      day = today;
    }

    const tz = sched.timezone || "Asia/Shanghai";
    let scheduledAtMs = computeTodayScheduledAtMs(
      day,
      sched.time,
      sched.randomWindowMinutes,
      this.random(),
      tz,
    );
    if (!opts?.targetDay && day === today && scheduledAtMs <= nowMs && !sched.autoOnStartup) {
      day = tomorrow;
      scheduledAtMs = computeTodayScheduledAtMs(
        day,
        sched.time,
        sched.randomWindowMinutes,
        this.random(),
        tz,
      );
    }

    const plan: CheckinChannelPlan = { day, scheduledAtMs, fired: false };
    this.config.setCheckinChannelPlan(channelId, plan);
    return plan;
  }

  getStatusForChannel(channelId: string): {
    checkinStatus: "none" | "pending" | "done" | "not_launched" | "launched" | "failed";
    checkinReward: string;
    autoCheckin: boolean;
    nextCheckinAt: number | null;
  } {
    const ch = this.registry.get(channelId);
    const setting = this.config.getChannelSetting(channelId);
    if (!ch || ch.descriptor.checkinMode === "none") {
      return { checkinStatus: "none", checkinReward: "", autoCheckin: false, nextCheckinAt: null };
    }
    const day = this.getTodayDay();
    const rec = this.store.get(day, channelId);
    if (ch.descriptor.checkinMode === "desktop_launch_only") {
      const autoOn = Boolean(setting?.enabled && setting?.autoCheckin);
      const nextCheckinAt = autoOn ? this.ensureChannelPlan(channelId).scheduledAtMs : null;
      const alreadyRunning = rec?.status === "already_running_desktop";
      const launched = rec?.status === "desktop_started" || alreadyRunning;
      return {
        checkinStatus: launched ? "launched" : rec?.status === "failed" ? "failed" : "not_launched",
        checkinReward: alreadyRunning
          ? "桌面端运行中（已跳过）"
          : rec?.status === "desktop_started"
            ? "已唤起桌面端"
            : rec?.status === "failed"
              ? "唤起失败"
              : "未唤起",
        autoCheckin: setting?.autoCheckin ?? false,
        nextCheckinAt,
      };
    }
    const autoOn = Boolean(setting?.enabled && setting?.autoCheckin);
    const nextCheckinAt = autoOn ? this.ensureChannelPlan(channelId).scheduledAtMs : null;

    if (rec?.status === "claimed") {
      return {
        checkinStatus: "done",
        checkinReward: rec.earnedPoints ? `+${rec.earnedPoints} 积分` : "已签到",
        autoCheckin: setting?.autoCheckin ?? false,
        nextCheckinAt,
      };
    }
    if (rec?.status === "failed") {
      return {
        checkinStatus: "failed",
        checkinReward: "需处理",
        autoCheckin: setting?.autoCheckin ?? false,
        nextCheckinAt,
      };
    }
    return {
      checkinStatus: "pending",
      checkinReward: "待签到",
      autoCheckin: setting?.autoCheckin ?? false,
      nextCheckinAt,
    };
  }

  async runForChannel(
    channelId: string,
    opts?: { action?: "status" | "claim"; confirmDesktopLaunch?: boolean; silentAutoClose?: boolean },
  ): Promise<CheckinOutcome> {
    const ch = this.registry.get(channelId);
    const admin = this.registry.getAdmin(channelId);
    if (!ch || !admin || !admin.runCheckin || ch.descriptor.checkinMode === "none") {
      throw new CortexError("not_found", `渠道不支持签到: ${channelId}`);
    }
    const action = opts?.action ?? "claim";
    if (
      ch.descriptor.checkinMode === "desktop_launch_only" &&
      action === "claim" &&
      !opts?.confirmDesktopLaunch &&
      !opts?.silentAutoClose
    ) {
      throw new CortexError(
        "desktop_launch_unconfirmed",
        "PhanthyWork 仅协助唤起桌面端，需要 confirmDesktopLaunch: true 确认",
      );
    }

    const day = this.getTodayDay();
    const existing = this.store.get(day, channelId, "default");
    const outcome = await admin.runCheckin({
      day,
      action,
      confirmDesktopLaunch: opts?.confirmDesktopLaunch,
      silentAutoClose: opts?.silentAutoClose,
    });
    const preserveClaimed =
      existing &&
      existing.status === "claimed" &&
      existing.final &&
      outcome.status !== "claimed";
    const preserveDesktop =
      existing &&
      (existing.status === "desktop_started" || existing.status === "already_running_desktop") &&
      action === "status";
    if (!preserveClaimed && !preserveDesktop) {
      const mergedOutcome: CheckinOutcome =
        existing && existing.status === "claimed" && outcome.status === "claimed"
          ? {
              ...outcome,
              earnedPoints: outcome.earnedPoints ?? existing.earnedPoints ?? undefined,
              pointsBalance: outcome.pointsBalance ?? existing.pointsBalance ?? undefined,
            }
          : outcome;
      this.store.record(day, channelId, "default", mergedOutcome);
    }

    const shouldRoll =
      (outcome.status === "claimed" && outcome.final && ch.descriptor.checkinMode === "auto") ||
      ((outcome.status === "desktop_started" || outcome.status === "already_running_desktop") &&
        ch.descriptor.checkinMode === "desktop_launch_only");
    if (shouldRoll) {
      const setting = this.config.getChannelSetting(channelId);
      if (setting?.enabled && setting?.autoCheckin) {
        const tomorrow = addDaysInTz(day, 1);
        const plan = this.ensureChannelPlan(channelId, { targetDay: tomorrow, forceReroll: true });
        if (this.schedulerActive) {
          this.armTimerForChannel(channelId, plan);
        }
      }
    }
    return outcome;
  }

  /** Starts pure one-shot per-channel timers (zero polling). */
  startScheduler(): void {
    this.schedulerGeneration += 1;
    this.schedulerActive = true;
    this.rescheduleAll();
  }

  stopScheduler(): void {
    this.schedulerGeneration += 1;
    this.schedulerActive = false;
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();
  }

  rescheduleAll(opts?: { rerollUnfired?: boolean }): void {
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();

    for (const row of this.config.listAddedChannels()) {
      if (!row.enabled || !row.autoCheckin) continue;
      const ch = this.registry.get(row.channelId);
      if (!ch || !isSchedulableCheckinMode(ch.descriptor.checkinMode)) continue;
      const plan = this.ensureChannelPlan(row.channelId, { forceReroll: opts?.rerollUnfired });
      if (this.schedulerActive) {
        this.armTimerForChannel(row.channelId, plan);
      }
    }
  }

  rescheduleChannel(channelId: string, opts?: { rerollUnfired?: boolean }): void {
    const existingTimer = this.timers.get(channelId);
    if (existingTimer) {
      clearTimeout(existingTimer);
      this.timers.delete(channelId);
    }
    const setting = this.config.getChannelSetting(channelId);
    const ch = this.registry.get(channelId);
    if (!setting || !setting.enabled || !setting.autoCheckin || !ch || !isSchedulableCheckinMode(ch.descriptor.checkinMode)) {
      return;
    }
    const plan = this.ensureChannelPlan(channelId, { forceReroll: opts?.rerollUnfired });
    if (this.schedulerActive) {
      this.armTimerForChannel(channelId, plan);
    }
  }

  private armTimerForChannel(channelId: string, plan: CheckinChannelPlan): void {
    const prev = this.timers.get(channelId);
    if (prev) {
      clearTimeout(prev);
      this.timers.delete(channelId);
    }
    const rawDelay = plan.scheduledAtMs - this.now();
    const delayMs = rawDelay <= 0 ? 1_500 : Math.min(rawDelay, MAX_TIMEOUT_MS);
    const timer = setTimeout(() => {
      this.timers.delete(channelId);
      void this.onChannelTimerFired(channelId, plan);
    }, delayMs);
    timer.unref?.();
    this.timers.set(channelId, timer);
  }

  private async onChannelTimerFired(channelId: string, plan: CheckinChannelPlan): Promise<void> {
    const gen = this.schedulerGeneration;
    if (!this.schedulerActive || this.inFlight.has(channelId)) return;
    this.inFlight.add(channelId);
    try {
      const setting = this.config.getChannelSetting(channelId);
      const ch = this.registry.get(channelId);
      const admin = this.registry.getAdmin(channelId);
      if (!setting || !setting.enabled || !setting.autoCheckin || !ch || !admin || !isSchedulableCheckinMode(ch.descriptor.checkinMode)) {
        return;
      }
      if (this.now() < plan.scheduledAtMs - 1_000) {
        this.armTimerForChannel(channelId, plan);
        return;
      }

      const today = this.getTodayDay();
      const tomorrow = addDaysInTz(today, 1);
      const rec = this.store.get(today, channelId);
      if (ch.descriptor.checkinMode === "desktop_launch_only") {
        if (rec?.status === "desktop_started" || rec?.status === "already_running_desktop") {
          const nextPlan = this.ensureChannelPlan(channelId, { targetDay: tomorrow, forceReroll: true });
          if (this.schedulerActive && gen === this.schedulerGeneration) {
            this.armTimerForChannel(channelId, nextPlan);
          }
          return;
        }
        try {
          await this.runForChannel(channelId, {
            action: "claim",
            confirmDesktopLaunch: true,
            silentAutoClose: true,
          });
        } catch {
          // Handled below by advancing plan if runForChannel didn't roll past plan.day
        }
      } else {
        if (rec?.status === "claimed" && rec.final) {
          const nextPlan = this.ensureChannelPlan(channelId, { targetDay: tomorrow, forceReroll: true });
          if (this.schedulerActive && gen === this.schedulerGeneration) {
            this.armTimerForChannel(channelId, nextPlan);
          }
          return;
        }

        const auth = await admin
          .getAuthStatus()
          .catch(() => ({ authenticated: false, accountLabel: "" }));
        if (!this.schedulerActive || gen !== this.schedulerGeneration) return;
        const freshAfterAuth = this.config.getChannelSetting(channelId);
        if (!freshAfterAuth?.enabled || !freshAfterAuth.autoCheckin) return;
        if (!auth.authenticated) {
          // Unadapted or logged-out channel: advance silently to tomorrow without recording bogus failure
          const nextPlan = this.ensureChannelPlan(channelId, { targetDay: tomorrow, forceReroll: true });
          this.armTimerForChannel(channelId, nextPlan);
          return;
        }

        try {
          await this.runForChannel(channelId, { action: "claim" });
        } catch {
          // Handled below by advancing plan if runForChannel didn't roll past plan.day
        }
      }
      if (!this.schedulerActive || gen !== this.schedulerGeneration) return;
      const freshAfterRun = this.config.getChannelSetting(channelId);
      if (!freshAfterRun?.enabled || !freshAfterRun.autoCheckin) return;
      const afterPlan = this.config.getCheckinChannelPlan(channelId);
      if (!afterPlan || (afterPlan.day <= plan.day && !afterPlan.fired)) {
        this.config.setCheckinChannelPlan(channelId, {
          day: plan.day,
          scheduledAtMs: plan.scheduledAtMs,
          fired: true,
        });
        const nextPlan = this.ensureChannelPlan(channelId, { targetDay: tomorrow, forceReroll: true });
        this.armTimerForChannel(channelId, nextPlan);
      }
    } finally {
      this.inFlight.delete(channelId);
    }
  }

  /** Persists legacy global daily slot (kept for compatibility). */
  ensureDailyPlan(): { day: string; scheduledAtMs: number; fired: boolean } {
    const sched = this.config.getCheckinSchedule();
    const tz = sched.timezone || "Asia/Shanghai";
    const day = formatDayInTz(this.now(), tz);
    const existing = this.config.getCheckinDailyPlan();
    if (existing && existing.day === day) return existing;
    const plan = {
      day,
      scheduledAtMs: computeTodayScheduledAtMs(day, sched.time, sched.randomWindowMinutes, this.random(), tz),
      fired: false,
    };
    this.config.setCheckinDailyPlan(plan);
    return plan;
  }
}
