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
  private readonly idleByKey = new Map<string, SessionHandle[]>();
  private activeCount = 0;
  private readonly waiters: Array<{
    resolve: () => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];

  constructor(opts?: { maxActiveHandles?: number; idleTtlMs?: number }) {
    this.maxActiveHandles = opts?.maxActiveHandles ?? 96;
    this.idleTtlMs = opts?.idleTtlMs ?? 15 * 60_000;
  }

  private async waitForSlot(signal?: AbortSignal): Promise<void> {
    if (this.activeCount < this.maxActiveHandles) return;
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
      this.waiters.push({ resolve: wrappedResolve, reject, timer });
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  private notifyWaiter(): void {
    if (this.activeCount >= this.maxActiveHandles) return;
    const next = this.waiters.shift();
    if (next) next.resolve();
  }

  async acquire(
    identity: SessionIdentity,
    factory: (poolKey: string) => Promise<SessionHandle>,
    signal?: AbortSignal,
  ): Promise<SessionLease> {
    const poolKey = buildPoolKey(identity);
    const list = this.idleByKey.get(poolKey);
    const now = Date.now();
    let handle: SessionHandle | undefined;
    let reused = false;

    while (list && list.length > 0) {
      const candidate = list.pop()!;
      if (now - candidate.lastUsedAt <= this.idleTtlMs && !candidate.interrupted) {
        handle = candidate;
        reused = true;
        break;
      }
      await candidate.close().catch(() => {});
    }

    if (!handle) {
      await this.waitForSlot(signal);
      this.activeCount += 1;
      try {
        handle = await factory(poolKey);
      } catch (err) {
        this.activeCount -= 1;
        this.notifyWaiter();
        throw err;
      }
    } else {
      this.activeCount += 1;
    }

    let released = false;
    const acquiredHandle = handle;

    return {
      handle: acquiredHandle,
      reused,
      commit: () => {
        if (released) return;
        released = true;
        this.activeCount = Math.max(0, this.activeCount - 1);
        acquiredHandle.lastUsedAt = Date.now();
        if (!acquiredHandle.interrupted) {
          const arr = this.idleByKey.get(poolKey) ?? [];
          arr.push(acquiredHandle);
          this.idleByKey.set(poolKey, arr);
        } else {
          void acquiredHandle.close().catch(() => {});
        }
        this.notifyWaiter();
      },
      abort: async () => {
        if (released) return;
        released = true;
        acquiredHandle.interrupted = true;
        this.activeCount = Math.max(0, this.activeCount - 1);
        await acquiredHandle.interrupt().catch(() => {});
        await acquiredHandle.close().catch(() => {});
        this.notifyWaiter();
      },
    };
  }

  stats(): { active: number; idle: number; maxActiveHandles: number } {
    let idle = 0;
    for (const arr of this.idleByKey.values()) idle += arr.length;
    return { active: this.activeCount, idle, maxActiveHandles: this.maxActiveHandles };
  }

  async shutdown(): Promise<void> {
    const closing: Promise<void>[] = [];
    for (const arr of this.idleByKey.values()) {
      for (const h of arr) closing.push(h.close().catch(() => {}));
    }
    this.idleByKey.clear();
    for (const w of this.waiters.splice(0)) {
      clearTimeout(w.timer);
      w.reject(new CortexError("cancelled", "网关正在关闭"));
    }
    await Promise.allSettled(closing);
  }
}
