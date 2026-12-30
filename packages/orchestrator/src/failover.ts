export interface CooldownEntry {
  channelId: string;
  reason: string;
  untilMs: number;
}

export class CooldownManager {
  private readonly map = new Map<string, CooldownEntry>();

  setCooldown(channelId: string, reason: string, durationMs: number = 180_000): void {
    this.map.set(channelId, {
      channelId,
      reason,
      untilMs: Date.now() + durationMs,
    });
  }

  getActive(channelId: string, now: number = Date.now()): CooldownEntry | null {
    const entry = this.map.get(channelId);
    if (!entry) return null;
    if (now >= entry.untilMs) {
      this.map.delete(channelId);
      return null;
    }
    return entry;
  }

  clear(channelId: string): void {
    this.map.delete(channelId);
  }

  listActive(now: number = Date.now()): CooldownEntry[] {
    const out: CooldownEntry[] = [];
    for (const [k, v] of this.map.entries()) {
      if (now >= v.untilMs) this.map.delete(k);
      else out.push(v);
    }
    return out;
  }
}
