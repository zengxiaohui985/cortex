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
 * Computes the incremental messages to send on a cached stateful session.
 * Skips the single leading `assistant` reply (already held in upstream session memory)
 * so incremental turns never duplicate `Assistant:` inside a user prompt, and returns
 * `null` if any foreign assistant turn appears in the delta (forcing a clean rebuild).
 */
export function computeReuseDelta(
  prevHashes: readonly string[],
  nextMessages: readonly CanonicalMessage[],
  nextHashes: readonly string[],
): CanonicalMessage[] | null {
  if (!isStrictPrefix(prevHashes, nextHashes)) return null;
  const delta = nextMessages.slice(prevHashes.length);
  if (delta.length === 0) return null;
  if (delta[0].role === "assistant") {
    const rest = delta.slice(1);
    if (rest.length === 0) return null;
    if (rest.some((m) => m.role === "assistant")) return null;
    return rest;
  }
  if (delta.some((m) => m.role === "assistant")) return null;
  return delta;
}

/**
 * Bounded LRU + idle-TTL session cache shared by stateful backend adapters.
 * Timers are unref'd so parked sessions never keep Node alive on exit.
 */
export class SessionCache<T> {
  private readonly entries = new Map<string, { value: T; timer?: NodeJS.Timeout }>();
  private readonly driftResetAt = new Map<string, number>();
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

  /**
   * Bounded self-healing gate: returns true at most once per `cooldownMs` for a
   * conversation key when the model emits degraded/malformed envelope markup, telling
   * the caller to drop the corrupted upstream session instead of parking it while
   * avoiding per-turn cache-miss thrashing.
   */
  shouldResetForDrift(key: string | undefined, cooldownMs: number = 60_000): boolean {
    if (!key) return false;
    const now = Date.now();
    const last = this.driftResetAt.get(key);
    if (last !== undefined && now - last < cooldownMs) {
      return false;
    }
    this.driftResetAt.set(key, now);
    if (this.driftResetAt.size > Math.max(64, this.maxEntries * 4)) {
      const cutoff = now - cooldownMs;
      for (const [k, ts] of this.driftResetAt) {
        if (ts < cutoff) this.driftResetAt.delete(k);
      }
    }
    return true;
  }

  clear(): T[] {
    const vals: T[] = [];
    for (const item of this.entries.values()) {
      if (item.timer) clearTimeout(item.timer);
      vals.push(item.value);
    }
    this.entries.clear();
    this.driftResetAt.clear();
    return vals;
  }
}
