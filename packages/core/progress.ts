const validId =
  /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
export const stages = [
  "queued",
  "connecting_client",
  "preparing_request",
  "waiting_model",
  "receiving_summary",
  "receiving_answer",
  "succeeded",
  "failed",
  "cancelled",
] as const;
export type ProgressStage = (typeof stages)[number];
type Entry = {
  owner: string;
  alias: string;
  stage: ProgressStage;
  created: number;
  updated: number;
  expires: number;
  errorCode?: string;
};
/** Short-lived numeric/status metadata only, scoped to the authenticated inference key. */
export class ProgressRegistry {
  entries = new Map<string, Entry>();
  cleanup() {
    const now = Date.now();
    for (const [id, e] of this.entries)
      if (e.expires <= now) this.entries.delete(id);
  }
  begin(owner: string, id: unknown, alias: string): string | null {
    if (typeof id !== "string" || !validId.test(id)) return null;
    this.cleanup();
    if (this.entries.has(id) || this.entries.size >= 1024) return null;
    const now = Date.now();
    this.entries.set(id, {
      owner,
      alias,
      stage: "queued",
      created: now,
      updated: now,
      expires: now + 12 * 60_000,
    });
    return id;
  }
  update(id: string | null, stage: ProgressStage, errorCode?: string) {
    if (!id) return;
    const entry = this.entries.get(id);
    if (!entry) return;
    const current = stages.indexOf(entry.stage),
      next = stages.indexOf(stage);
    if (current >= 6 || next < current) return;
    entry.stage = stage;
    entry.updated = Date.now();
    entry.errorCode = errorCode;
    if (next >= 6) entry.expires = Date.now() + 60_000;
  }
  get(owner: string, id: string) {
    this.cleanup();
    const e = this.entries.get(id);
    if (!e || e.owner !== owner) return null;
    return {
      alias: e.alias,
      stage: e.stage,
      elapsed_ms: Date.now() - e.created,
      updated_at: e.updated,
      ...(e.errorCode ? { error_code: e.errorCode } : {}),
    };
  }
}
