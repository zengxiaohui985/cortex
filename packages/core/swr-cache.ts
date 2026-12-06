/**
 * Shared Stale-While-Revalidate + single-flight cache for backend catalogs,
 * readiness probes, and gateway snapshots.
 */
export class SwrCache<T> {
  private value?: T;
  private freshUntil = 0;
  private staleUntil = 0;
  private pending?: Promise<T>;
  private freshTtlMs: number;
  private staleTtlMs: number;
  private now: () => number;

  constructor(options: {
    freshTtlMs?: number;
    staleTtlMs?: number;
    now?: () => number;
  } = {}) {
    this.freshTtlMs = options.freshTtlMs ?? 60_000;
    this.staleTtlMs = Math.max(
      this.freshTtlMs,
      options.staleTtlMs ?? 15 * 60_000,
    );
    this.now = options.now ?? Date.now;
  }

  peek(): T | undefined {
    return this.value;
  }

  invalidate() {
    this.value = undefined;
    this.freshUntil = 0;
    this.staleUntil = 0;
  }

  async get(
    loader: () => Promise<T>,
    options: { force?: boolean; canServeStale?: (v: T) => boolean } = {},
  ): Promise<T> {
    const force = options.force === true;
    const now = this.now();
    if (!force && this.value !== undefined) {
      if (this.freshUntil > now) return this.value;
      const staleOk = options.canServeStale
        ? options.canServeStale(this.value)
        : true;
      if (staleOk && this.staleUntil > now) {
        if (!this.pending) void this.refresh(loader).catch(() => {});
        return this.value;
      }
    }
    if (this.pending) return this.pending;
    return this.refresh(loader);
  }

  private refresh(loader: () => Promise<T>): Promise<T> {
    const work = loader().then((val) => {
      const doneAt = this.now();
      this.value = val;
      this.freshUntil = doneAt + this.freshTtlMs;
      this.staleUntil = doneAt + this.staleTtlMs;
      return val;
    });
    const tracked = work.finally(() => {
      if (this.pending === tracked) this.pending = undefined;
    });
    this.pending = tracked;
    return tracked;
  }
}
