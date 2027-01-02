interface CacheEntry<T> {
  value: T;
  fetchedAt: number;
  expiresAt: number;
}

export class SwrCache<T> {
  private readonly store = new Map<string, CacheEntry<T>>();
  private readonly inflight = new Map<string, Promise<T>>();
  private readonly epochs = new Map<string, number>();
  private globalEpoch = 0;
  private readonly ttlMs: number;
  private readonly defaultMaxStaleMs?: number;

  constructor(ttlMs: number = 30_000, opts?: { maxStaleMs?: number }) {
    this.ttlMs = ttlMs;
    this.defaultMaxStaleMs = opts?.maxStaleMs;
  }

  private currentGen(key: string): number {
    return (this.epochs.get(key) ?? 0) + this.globalEpoch;
  }

  getFresh(key: string, now: number = Date.now()): T | undefined {
    const entry = this.store.get(key);
    if (!entry) return undefined;
    if (now > entry.expiresAt) return undefined;
    return entry.value;
  }

  getStale(key: string): T | undefined {
    return this.store.get(key)?.value;
  }

  private startFetch(
    key: string,
    fetcher: () => Promise<T>,
    ttlMs?: number,
    ttlForValue?: (value: T) => number,
    forceNew?: boolean,
  ): Promise<T> {
    if (!forceNew) {
      const existing = this.inflight.get(key);
      if (existing) return existing;
    } else {
      this.epochs.set(key, (this.epochs.get(key) ?? 0) + 1);
    }
    const startGen = this.currentGen(key);
    const p = fetcher()
      .then((value) => {
        if (this.currentGen(key) === startGen) {
          const ttl = ttlForValue ? ttlForValue(value) : (ttlMs ?? this.ttlMs);
          const ts = Date.now();
          this.store.set(key, { value, fetchedAt: ts, expiresAt: ts + ttl });
        }
        return value;
      })
      .finally(() => {
        if (this.inflight.get(key) === p) {
          this.inflight.delete(key);
        }
      });
    this.inflight.set(key, p);
    return p;
  }

  async getOrFetch(
    key: string,
    fetcher: () => Promise<T>,
    opts?: {
      forceRefresh?: boolean;
      ttlMs?: number;
      ttlForValue?: (value: T) => number;
      maxStaleMs?: number;
      now?: number;
    },
  ): Promise<T> {
    const now = opts?.now ?? Date.now();
    const maxStaleMs = opts?.maxStaleMs ?? this.defaultMaxStaleMs;
    if (!opts?.forceRefresh) {
      const existing = this.store.get(key);
      if (existing) {
        const withinMaxStale =
          maxStaleMs === undefined || now - existing.fetchedAt <= maxStaleMs;
        if (withinMaxStale) {
          if (now > existing.expiresAt && !this.inflight.has(key)) {
            void this.startFetch(key, fetcher, opts?.ttlMs, opts?.ttlForValue).catch(() => {});
          }
          return existing.value;
        }
      }
    }

    return this.startFetch(key, fetcher, opts?.ttlMs, opts?.ttlForValue, opts?.forceRefresh);
  }

  invalidate(key?: string): void {
    if (key === undefined) {
      this.globalEpoch += 1;
      this.store.clear();
      this.inflight.clear();
      this.epochs.clear();
    } else {
      this.epochs.set(key, (this.epochs.get(key) ?? 0) + 1);
      this.store.delete(key);
      this.inflight.delete(key);
    }
  }
}
