import { createHash } from "node:crypto";
import type { CanonicalMessage } from "@cortex/contracts";

export function canonicalMessageHash(msg: CanonicalMessage): string {
  const payload = {
    role: msg.role,
    content: msg.content,
    ...(msg.toolCalls ? { toolCalls: msg.toolCalls } : {}),
    ...(msg.toolCallId ? { toolCallId: msg.toolCallId } : {}),
    ...(msg.name ? { name: msg.name } : {}),
  };
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

export function isStrictPrefix(
  prev: readonly string[],
  next: readonly string[],
): boolean {
  return prev.length < next.length && prev.every((h, i) => next[i] === h);
}

/**
 * Bounded LRU + idle-TTL session cache shared by stateful backend adapters.
 * Timers are unref'd so parked sessions never keep Node alive on exit.
 */
export class SessionCache<T> {
  private readonly entries = new Map<string, { value: T; timer?: NodeJS.Timeout }>();
  private readonly maxEntries: number;
  private readonly idleMs: number;
  private readonly onEvict?: (value: T) => void | Promise<void>;

  constructor(options: {
    maxEntries?: number;
    idleMs?: number;
    onEvict?: (value: T) => void | Promise<void>;
  } = {}) {
    this.maxEntries = options.maxEntries ?? 32;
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

  park(key: string, value: T): void {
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
