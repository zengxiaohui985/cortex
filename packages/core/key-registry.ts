import { usageAggregate } from "./store.ts";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { InferenceKeys } from "./keys.ts";
import { BackendError } from "../backend-adapters/error.ts";
const DEFAULT = "default";
const fingerprint = (key: string) =>
  createHash("sha256").update(JSON.stringify(key)).digest("hex");
const invalid = (message: string): never => {
  throw new BackendError("invalid_request", message);
};
export type KeyIdentity = { id: string; name: string; owner: string };
export class KeyRegistry {
  private busy = false;
  readonly primary: InferenceKeys;
  readonly db: DatabaseSync;
  constructor(primary: InferenceKeys, db: DatabaseSync) {
    this.primary = primary;
    this.db = db;
    db.exec(`CREATE TABLE IF NOT EXISTS inference_keys (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, note TEXT NOT NULL DEFAULT '',
      verifier TEXT UNIQUE, preview TEXT NOT NULL, status TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL
    )`);
    db.prepare(
      "INSERT OR IGNORE INTO inference_keys(id,name,note,verifier,preview,status,created_at) VALUES(?,?,?,?,?,?,?)",
    ).run(
      DEFAULT,
      "默认密钥",
      "保留现有客户端配置",
      null,
      "",
      "active",
      new Date().toISOString(),
    );
  }
  private row(id: string): any {
    const row = this.db
      .prepare("SELECT * FROM inference_keys WHERE id=?")
      .get(id);
    if (!row) throw new BackendError("key_not_found", "密钥不存在");
    return row;
  }
  private version(row: any) {
    return (
      row.revision +
      ":" +
      (row.id === DEFAULT ? this.primary.owner() : row.verifier).slice(0, 16)
    );
  }
  private check(id: string, revision: unknown) {
    if (this.busy)
      throw new BackendError("key_conflict", "密钥操作正在进行，请稍后重试");
    const row = this.row(id);
    if (revision !== this.version(row))
      throw new BackendError("key_conflict", "密钥已变更，请刷新后重试");
    if (row.status === "revoked")
      throw new BackendError("key_conflict", "此密钥已撤销，不能继续修改");
    return row;
  }
  private label(value: unknown, field: string, max: number, required = false) {
    if (
      typeof value !== "string" ||
      value.length > max ||
      /[\x00-\x1f\x7f]/.test(value) ||
      (required && !value.trim())
    )
      invalid(
        `${field}${required ? "不能为空，且" : ""}最多 ${max} 个字符，不能包含控制字符`,
      );
    return (value as string).trim();
  }
  private view(row: any) {
    const usage = this.db
      .prepare(
        `SELECT COUNT(*) AS calls,MAX(timestamp) AS last_used,${usageAggregate} FROM requests WHERE COALESCE(key_id,'default')=?`,
      )
      .get(row.id)!;
    return {
      id: row.id,
      name: row.name,
      note: row.note,
      preview:
        row.id === DEFAULT ? this.primary.metadata().preview : row.preview,
      status: row.status,
      revision: this.version(row),
      createdAt: row.created_at,
      lastUsedAt: usage.last_used ?? null,
      requestCount: usage.calls,
      tokens: {
        input: usage.input_tokens,
        output: usage.output_tokens,
        total: usage.total_tokens,
        cached: usage.cached_input_tokens,
        reasoning: usage.reasoning_output_tokens,
        reportedRequests: usage.usage_reported_requests,
        partialRequests: usage.usage_partial_requests,
        missingRequests: usage.usage_missing_requests,
      },
      isDefault: row.id === DEFAULT,
      canReveal: row.id === DEFAULT,
    };
  }
  list() {
    return this.db
      .prepare(
        "SELECT * FROM inference_keys ORDER BY CASE WHEN id='default' THEN 0 ELSE 1 END,created_at DESC",
      )
      .all()
      .map((row) => this.view(row));
  }
  authenticate(authorization: string | undefined): KeyIdentity | null {
    if (!authorization?.startsWith("Bearer ")) return null;
    const base = this.row(DEFAULT);
    if (base.status === "active" && this.primary.matches(authorization))
      return { id: base.id, name: base.name, owner: this.primary.owner() };
    const verifier = fingerprint(authorization.slice(7));
    const row = this.db
      .prepare(
        "SELECT id,name,verifier FROM inference_keys WHERE verifier=? AND status='active'",
      )
      .get(verifier);
    return row
      ? {
          id: String(row.id),
          name: String(row.name),
          owner: String(row.verifier),
        }
      : null;
  }
  create(value: any) {
    if (this.busy)
      throw new BackendError("key_conflict", "密钥操作正在进行，请稍后重试");
    const name = this.label(value?.name, "名称", 64, true),
      note = this.label(value?.note ?? "", "备注", 256);
    const count = this.db
      .prepare(
        "SELECT COUNT(*) AS n FROM inference_keys WHERE status!='revoked'",
      )
      .get()!;
    if (Number(count.n) >= 128)
      throw new BackendError("resource_limit", "最多保留 128 个未撤销密钥");
    const id = "key_" + randomUUID(),
      key = "sk-cortex-" + randomBytes(32).toString("base64url");
    this.db
      .prepare(
        "INSERT INTO inference_keys(id,name,note,verifier,preview,status,created_at) VALUES(?,?,?,?,?,'active',?)",
      )
      .run(
        id,
        name,
        note,
        fingerprint(key),
        "sk-cortex-••••" + key.slice(-6),
        new Date().toISOString(),
      );
    return { ...this.view(this.row(id)), key };
  }
  update(id: string, value: any) {
    const row = this.check(id, value?.revision);
    const name =
      value.name === undefined
        ? row.name
        : this.label(value.name, "名称", 64, true);
    const note =
      value.note === undefined ? row.note : this.label(value.note, "备注", 256);
    if (value.enabled !== undefined && typeof value.enabled !== "boolean")
      invalid("启用状态必须为布尔值");
    const status =
      value.enabled === undefined
        ? row.status
        : value.enabled
          ? "active"
          : "disabled";
    this.db
      .prepare(
        "UPDATE inference_keys SET name=?,note=?,status=?,revision=revision+1 WHERE id=?",
      )
      .run(name, note, status, id);
    return this.view(this.row(id));
  }
  revoke(id: string, value: any) {
    if (value?.confirm !== true) invalid("请明确确认撤销此密钥");
    this.check(id, value.revision);
    this.db
      .prepare(
        "UPDATE inference_keys SET status='revoked',revision=revision+1 WHERE id=?",
      )
      .run(id);
    return this.view(this.row(id));
  }
  async rotate(id: string, value: any) {
    if (value?.confirm !== true) invalid("请明确确认重置此密钥");
    this.check(id, value.revision);
    this.busy = true;
    try {
      let key: string;
      if (id === DEFAULT) {
        await this.primary.rotate(this.primary.revision);
        key = this.primary.reveal();
      } else {
        key = "sk-cortex-" + randomBytes(32).toString("base64url");
        this.db
          .prepare(
            "UPDATE inference_keys SET verifier=?,preview=?,revision=revision+1 WHERE id=?",
          )
          .run(fingerprint(key), "sk-cortex-••••" + key.slice(-6), id);
      }
      return { ...this.view(this.row(id)), key };
    } finally {
      this.busy = false;
    }
  }
  async rotateLegacy(revision: number) {
    if (this.busy)
      throw new BackendError("key_conflict", "密钥操作正在进行，请稍后重试");
    if (this.row(DEFAULT).status === "revoked")
      throw new BackendError("key_conflict", "默认密钥已撤销，请创建新密钥");
    this.busy = true;
    try {
      return await this.primary.rotate(revision);
    } finally {
      this.busy = false;
    }
  }
  reveal(id: string, value: any) {
    if (value?.reveal !== true) invalid("需要明确的查看密钥操作");
    const row = this.row(id);
    if (id !== DEFAULT)
      throw new BackendError(
        "key_conflict",
        "完整密钥仅在创建或重置时显示，请重置后重新分配",
      );
    return { ...this.view(row), key: this.primary.reveal() };
  }
}
