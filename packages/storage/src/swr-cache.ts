interface CacheEntry<T> {
  value: T;
  fetchedAt: number;
  expiresAt: number;
}

export class SwrCache<T> {
  private readonly store = new Map<string, CacheEntry<T>>();
  private readonly inflight = new Map<string, Promise<T>>();
  private readonly ttlMs: number;

  constructor(ttlMs: number = 30_000) {
    this.ttlMs = ttlMs;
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
  ): Promise<T> {
    const existing = this.inflight.get(key);
    if (existing) return existing;
    const p = fetcher()
      .then((value) => {
        const ttl = ttlForValue ? ttlForValue(value) : (ttlMs ?? this.ttlMs);
        this.store.set(key, { value, fetchedAt: Date.now(), expiresAt: Date.now() + ttl });
        return value;
      })
      .finally(() => {
        this.inflight.delete(key);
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
      now?: number;
    },
  ): Promise<T> {
    const now = opts?.now ?? Date.now();
    if (!opts?.forceRefresh) {
      const existing = this.store.get(key);
      if (existing) {
        if (now > existing.expiresAt && !this.inflight.has(key)) {
          // True Stale-While-Revalidate: return stale immediately and refresh silently in background.
          void this.startFetch(key, fetcher, opts?.ttlMs, opts?.ttlForValue).catch(() => {});
        }
        return existing.value;
      }
    }

    return this.startFetch(key, fetcher, opts?.ttlMs, opts?.ttlForValue);
  }

  invalidate(key?: string): void {
    if (key === undefined) {
      this.store.clear();
    } else {
      this.store.delete(key);
    }
  }
}
