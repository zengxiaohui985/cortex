import { createHash } from "node:crypto";

export const hashValue = (value: unknown): string =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

export const messageHash = (message: any): string => {
  const { reasoning_content: _displayOnly, ...rest } = message ?? {};
  return hashValue(rest);
};

export const isStrictPrefix = (
  prev: readonly string[],
  next: readonly string[],
): boolean =>
  prev.length < next.length && prev.every((h, i) => next[i] === h);

export const isPrefix = (
  prev: readonly string[],
  next: readonly string[],
): boolean =>
  prev.length <= next.length && prev.every((h, i) => next[i] === h);

export const sessionKeyFromExecution = (execution: any): string | undefined =>
  typeof execution?.sessionId === "string" && execution.sessionId
    ? `${execution.sessionId}:${execution.kind ?? "normal"}`
    : undefined;

/**
 * Bounded LRU + idle-TTL session cache shared across stateful backend adapters.
 * Guarantees unref'd timers and clean eviction callbacks on overflow or timeout.
 */
export class SessionCache<T> {
  private entries = new Map<string, { value: T; timer?: NodeJS.Timeout }>();
  private maxEntries: number;
  private idleMs: number;
  private onEvict?: (value: T) => void | Promise<void>;

  constructor(options: {
    maxEntries?: number;
    idleMs?: number;
    onEvict?: (value: T) => void | Promise<void>;
  } = {}) {
    this.maxEntries = options.maxEntries ?? 64;
    this.idleMs = options.idleMs ?? 15 * 60_000;
    this.onEvict = options.onEvict;
  }

  get size(): number {
    return this.entries.size;
  }

  take(key: string | undefined): T | undefined {
    if (!key) return undefined;
    const item = this.entries.get(key);
    if (!item) return undefined;
    this.entries.delete(key);
    if (item.timer) clearTimeout(item.timer);
    return item.value;
  }

  park(key: string, value: T) {
    const existing = this.take(key);
    if (existing !== undefined) void this.onEvict?.(existing);
    while (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      const evicted = this.take(oldestKey);
      if (evicted !== undefined) void this.onEvict?.(evicted);
    }
    const timer =
      this.idleMs > 0
        ? setTimeout(() => {
            const expired = this.take(key);
            if (expired !== undefined) void this.onEvict?.(expired);
          }, this.idleMs)
        : undefined;
    timer?.unref?.();
    this.entries.set(key, { value, timer });
  }

  values(): T[] {
    return [...this.entries.values()].map((e) => e.value);
  }

  clear(): T[] {
    const vals: T[] = [];
    for (const item of this.entries.values()) {
      if (item.timer) clearTimeout(item.timer);
      vals.push(item.value);
    }
    this.entries.clear();
    return vals;
  }
}
