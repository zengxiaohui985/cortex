import { createHash, randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { SecretStore } from "@cortex/contracts";

export interface ApiKeySummary {
  id: string;
  name: string;
  prefix: string;
  enabled: boolean;
  createdAt: number;
  lastUsedAt: number | null;
}

function hashKey(plain: string): string {
  return createHash("sha256").update(plain).digest("hex");
}

function maskPrefix(plain: string): string {
  if (plain.length <= 14) return `${plain.slice(0, 6)}••••`;
  return `${plain.slice(0, 12)}••••${plain.slice(-4)}`;
}

export class ApiKeyStore {
  private readonly db: DatabaseSync;
  private readonly secrets: SecretStore;
  private readonly lastTouchMs = new Map<string, number>();

  constructor(db: DatabaseSync, secrets: SecretStore) {
    this.db = db;
    this.secrets = secrets;
  }

  async createKey(name: string, slug?: string): Promise<{ summary: ApiKeySummary; fullKey: string }> {
    const id = `key_${randomBytes(6).toString("hex")}`;
    const tag = (slug || "local").replace(/[^a-z0-9]/gi, "").toLowerCase().slice(0, 10) || "local";
    const fullKey = `ctx_${tag}_${randomBytes(16).toString("hex")}`;
    const keyHash = hashKey(fullKey);
    const prefix = maskPrefix(fullKey);
    const secretRef = `api_key:${id}`;
    const now = Date.now();

    await this.secrets.set(secretRef, fullKey);
    try {
      this.db
        .prepare(
          `INSERT INTO api_keys (id, key_hash, name, prefix, secret_ref, scopes_json, enabled, created_at)
           VALUES (?, ?, ?, ?, ?, '["inference:run","models:read"]', 1, ?)`,
        )
        .run(id, keyHash, name.trim(), prefix, secretRef, now);
    } catch (err) {
      await this.secrets.delete(secretRef).catch(() => {});
      throw err;
    }

    return {
      summary: { id, name: name.trim(), prefix, enabled: true, createdAt: now, lastUsedAt: null },
      fullKey,
    };
  }

  listKeys(): ApiKeySummary[] {
    const rows = this.db
      .prepare(
        "SELECT id, name, prefix, enabled, created_at, last_used_at FROM api_keys WHERE revoked_at IS NULL ORDER BY created_at ASC",
      )
      .all() as Array<{
      id: string;
      name: string;
      prefix: string;
      enabled: number;
      created_at: number;
      last_used_at: number | null;
    }>;
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      prefix: r.prefix,
      enabled: r.enabled === 1,
      createdAt: r.created_at,
      lastUsedAt: r.last_used_at,
    }));
  }

  getKeyByName(name: string): ApiKeySummary | null {
    const r = this.db
      .prepare(
        "SELECT id, name, prefix, enabled, created_at, last_used_at FROM api_keys WHERE name = ? AND enabled = 1 AND revoked_at IS NULL LIMIT 1",
      )
      .get(name) as
      | { id: string; name: string; prefix: string; enabled: number; created_at: number; last_used_at: number | null }
      | undefined;
    if (!r) return null;
    return {
      id: r.id,
      name: r.name,
      prefix: r.prefix,
      enabled: r.enabled === 1,
      createdAt: r.created_at,
      lastUsedAt: r.last_used_at,
    };
  }

  async revealKey(id: string): Promise<string | null> {
    const row = this.db
      .prepare("SELECT secret_ref FROM api_keys WHERE id = ? AND revoked_at IS NULL")
      .get(id) as { secret_ref: string | null } | undefined;
    if (!row?.secret_ref) return null;
    return this.secrets.get(row.secret_ref);
  }

  verifyBearerToken(token: string | undefined): { id: string; name: string } | null {
    if (!token) return null;
    const keyHash = hashKey(token.trim());
    const row = this.db
      .prepare(
        "SELECT id, name, last_used_at FROM api_keys WHERE key_hash = ? AND enabled = 1 AND revoked_at IS NULL",
      )
      .get(keyHash) as { id: string; name: string; last_used_at: number | null } | undefined;
    if (!row) return null;
    const now = Date.now();
    const prevTouch = Math.max(row.last_used_at ?? 0, this.lastTouchMs.get(row.id) ?? 0);
    if (now - prevTouch >= 60_000) {
      this.lastTouchMs.set(row.id, now);
      this.db.prepare("UPDATE api_keys SET last_used_at = ? WHERE id = ?").run(now, row.id);
    }
    return { id: row.id, name: row.name };
  }

  setKeyEnabled(id: string, enabled: boolean): void {
    this.db
      .prepare("UPDATE api_keys SET enabled = ? WHERE id = ? AND revoked_at IS NULL")
      .run(enabled ? 1 : 0, id);
  }

  async deleteKey(id: string): Promise<void> {
    this.lastTouchMs.delete(id);
    const row = this.db
      .prepare("SELECT secret_ref FROM api_keys WHERE id = ?")
      .get(id) as { secret_ref: string | null } | undefined;
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      this.db
        .prepare("UPDATE api_keys SET enabled = 0, revoked_at = ? WHERE id = ?")
        .run(Date.now(), id);
      this.db
        .prepare("DELETE FROM scope_grants WHERE subject_type = 'api_key' AND subject_id = ?")
        .run(id);
      this.db.exec("COMMIT;");
    } catch (err) {
      this.db.exec("ROLLBACK;");
      throw err;
    }
    if (row?.secret_ref) {
      await this.secrets.delete(row.secret_ref);
    }
  }
}
