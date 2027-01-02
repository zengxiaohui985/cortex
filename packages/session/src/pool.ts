import { CortexError, type SessionHandle, type SessionIdentity, type SessionLease } from "@cortex/contracts";

export function buildPoolKey(identity: SessionIdentity): string {
  // Phase 3 keeps effortWord in poolKey until Codex turn/start override is verified live
  return [
    identity.backendId,
    identity.model,
    identity.workspaceKey,
    identity.effortWord,
    identity.clientKeyId,
  ].join("|");
}

export class SessionPool {
  private readonly maxActiveHandles: number;
  private readonly idleTtlMs: number;
  private readonly maxIdleHandles: number;
  private readonly idleByKey = new Map<string, SessionHandle[]>();
  private readonly activeHandles = new Set<SessionHandle>();
  private readonly sweepTimer: ReturnType<typeof setInterval> | null;
  private activeCount = 0;
  private closed = false;
  private readonly waiters: Array<{
    resolve: () => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];

  constructor(opts?: { maxActiveHandles?: number; idleTtlMs?: number; sweepIntervalMs?: number }) {
    this.maxActiveHandles = Math.max(1, opts?.maxActiveHandles ?? 96);
    this.maxIdleHandles = this.maxActiveHandles;
    this.idleTtlMs = opts?.idleTtlMs ?? 15 * 60_000;
    const sweepMs = opts?.sweepIntervalMs ?? Math.min(60_000, Math.max(1_000, Math.floor(this.idleTtlMs / 2)));
    this.sweepTimer = setInterval(() => {
      this.sweepIdle();
    }, sweepMs);
    this.sweepTimer.unref?.();
  }

  private totalIdleCount(): number {
    let n = 0;
    for (const arr of this.idleByKey.values()) n += arr.length;
    return n;
  }

  private evictOldestIdleIfFull(): void {
    while (this.totalIdleCount() >= this.maxIdleHandles) {
      let oldestKey: string | null = null;
      let oldestIdx = -1;
      let oldestTs = Infinity;
      for (const [k, arr] of this.idleByKey) {
        for (let i = 0; i < arr.length; i += 1) {
          if (arr[i].lastUsedAt < oldestTs) {
            oldestTs = arr[i].lastUsedAt;
            oldestKey = k;
            oldestIdx = i;
          }
        }
      }
      if (oldestKey === null || oldestIdx < 0) break;
      const arr = this.idleByKey.get(oldestKey)!;
      const [evicted] = arr.splice(oldestIdx, 1);
      if (arr.length === 0) this.idleByKey.delete(oldestKey);
      if (evicted) void evicted.close().catch(() => {});
    }
  }

  private sweepIdle(now: number = Date.now()): void {
    for (const [key, arr] of this.idleByKey) {
      const keep: SessionHandle[] = [];
      for (const h of arr) {
        if (now - h.lastUsedAt > this.idleTtlMs || h.interrupted) {
          void h.close().catch(() => {});
        } else {
          keep.push(h);
        }
      }
      if (keep.length > 0) {
        this.idleByKey.set(key, keep);
      } else {
        this.idleByKey.delete(key);
      }
    }
  }

  private async reserveSlot(signal?: AbortSignal): Promise<void> {
    if (this.closed) {
      throw new CortexError("cancelled", "会话池已关闭");
    }
    if (signal?.aborted) {
      throw new CortexError("cancelled", "请求已取消");
    }
    if (this.activeCount < this.maxActiveHandles) {
      this.activeCount += 1;
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        if (signal) signal.removeEventListener("abort", onAbort);
      };
      const onAbort = () => {
        const idx = this.waiters.findIndex((w) => w.resolve === wrappedResolve);
        if (idx >= 0) this.waiters.splice(idx, 1);
        cleanup();
        reject(new CortexError("cancelled", "请求已取消"));
      };
      const wrappedResolve = () => {
        cleanup();
        resolve();
      };
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((w) => w.resolve === wrappedResolve);
        if (idx >= 0) this.waiters.splice(idx, 1);
        cleanup();
        reject(new CortexError("session_pool_saturated", "活跃会话数已达上限，请稍后重试"));
      }, 10_000);
      timer.unref?.();
      this.waiters.push({ resolve: wrappedResolve, reject, timer });
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  private releaseSlot(): void {
    if (!this.closed && this.waiters.length > 0 && this.activeCount - 1 < this.maxActiveHandles) {
      // Transfer slot synchronously so concurrent callers cannot race past maxActiveHandles
      const next = this.waiters.shift()!;
      next.resolve();
      return;
    }
    this.activeCount = Math.max(0, this.activeCount - 1);
  }

  async acquire(
    identity: SessionIdentity,
    factory: (poolKey: string) => Promise<SessionHandle>,
    signal?: AbortSignal,
  ): Promise<SessionLease> {
    await this.reserveSlot(signal);

    const poolKey = buildPoolKey(identity);
    let handle: SessionHandle | undefined;
    let reused = false;

    try {
      if (this.closed) {
        throw new CortexError("cancelled", "会话池已关闭");
      }
      const list = this.idleByKey.get(poolKey);
      const now = Date.now();
      while (list && list.length > 0) {
        const candidate = list.pop()!;
        if (list.length === 0) this.idleByKey.delete(poolKey);
        if (now - candidate.lastUsedAt <= this.idleTtlMs && !candidate.interrupted) {
          handle = candidate;
          reused = true;
          break;
        }
        await candidate.close().catch(() => {});
      }

      if (!handle) {
        handle = await factory(poolKey);
      }
      if (this.closed) {
        await handle.close().catch(() => {});
        throw new CortexError("cancelled", "会话池已关闭");
      }
    } catch (err) {
      this.releaseSlot();
      throw err;
    }

    let released = false;
    const acquiredHandle = handle;
    this.activeHandles.add(acquiredHandle);

    return {
      handle: acquiredHandle,
      reused,
      commit: () => {
        if (released) return;
        released = true;
        this.activeHandles.delete(acquiredHandle);
        acquiredHandle.lastUsedAt = Date.now();
        if (!this.closed && !acquiredHandle.interrupted) {
          this.evictOldestIdleIfFull();
          const arr = this.idleByKey.get(poolKey) ?? [];
          arr.push(acquiredHandle);
          this.idleByKey.set(poolKey, arr);
        } else {
          void acquiredHandle.close().catch(() => {});
        }
        this.releaseSlot();
      },
      abort: async () => {
        if (released) return;
        released = true;
        acquiredHandle.interrupted = true;
        try {
          await acquiredHandle.interrupt().catch(() => {});
          await acquiredHandle.close().catch(() => {});
        } finally {
          this.activeHandles.delete(acquiredHandle);
          this.releaseSlot();
        }
      },
    };
  }

  stats(): { active: number; idle: number; maxActiveHandles: number } {
    return { active: this.activeCount, idle: this.totalIdleCount(), maxActiveHandles: this.maxActiveHandles };
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
    }
    const closing: Promise<void>[] = [];
    for (const h of this.activeHandles) {
      h.interrupted = true;
      closing.push(
        h
          .interrupt()
          .catch(() => {})
          .then(() => h.close().catch(() => {})),
      );
    }
    this.activeHandles.clear();
    for (const arr of this.idleByKey.values()) {
      for (const h of arr) closing.push(h.close().catch(() => {}));
    }
    this.idleByKey.clear();
    this.activeCount = 0;
    for (const w of this.waiters.splice(0)) {
      clearTimeout(w.timer);
      w.reject(new CortexError("cancelled", "网关正在关闭"));
    }
    await Promise.allSettled(closing);
  }
}
