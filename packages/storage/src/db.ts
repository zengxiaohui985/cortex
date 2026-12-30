import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

/**
 * Cortex SQLite Schema v1 — strictly 13 core tables (tool_ledger removed).
 */
const MIGRATION_001_SQL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version     INTEGER PRIMARY KEY,
  name        TEXT NOT NULL,
  checksum    TEXT NOT NULL,
  applied_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS profiles (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  preset        TEXT NOT NULL CHECK (preset IN ('raw', 'enhanced', 'host')),
  profile_json  TEXT NOT NULL CHECK (json_valid(profile_json)),
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS route_aliases (
  alias              TEXT PRIMARY KEY,
  profile_id         TEXT NOT NULL REFERENCES profiles(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  pool_json          TEXT NOT NULL CHECK (json_valid(pool_json)),
  advertised_context INTEGER CHECK (advertised_context IS NULL OR advertised_context > 0),
  enabled            INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_route_aliases_profile ON route_aliases(profile_id);

CREATE TABLE IF NOT EXISTS model_overrides (
  backend_id           TEXT NOT NULL,
  model_id             TEXT NOT NULL,
  context_tokens       INTEGER CHECK (context_tokens IS NULL OR context_tokens > 0),
  max_output_tokens    INTEGER CHECK (max_output_tokens IS NULL OR max_output_tokens > 0),
  effort_mapping_json  TEXT CHECK (effort_mapping_json IS NULL OR json_valid(effort_mapping_json)),
  updated_at           INTEGER NOT NULL,
  PRIMARY KEY (backend_id, model_id)
);

CREATE TABLE IF NOT EXISTS openai_instances (
  id                     TEXT PRIMARY KEY CHECK (id LIKE 'openai:%'),
  name                   TEXT NOT NULL,
  base_url               TEXT NOT NULL,
  key_ref                TEXT,
  effort_field_path      TEXT NOT NULL DEFAULT 'reasoning_effort',
  default_context_tokens INTEGER CHECK (default_context_tokens IS NULL OR default_context_tokens > 0),
  enabled                INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  extra_headers_json     TEXT CHECK (extra_headers_json IS NULL OR json_valid(extra_headers_json)),
  created_at             INTEGER NOT NULL,
  updated_at             INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS workspace_roots (
  realpath  TEXT PRIMARY KEY,
  label     TEXT,
  added_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS channel_settings (
  channel_id    TEXT PRIMARY KEY,
  enabled       INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  auto_checkin  INTEGER NOT NULL DEFAULT 0 CHECK (auto_checkin IN (0, 1)),
  updated_at    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS api_keys (
  id            TEXT PRIMARY KEY,
  key_hash      TEXT NOT NULL,
  name          TEXT NOT NULL,
  prefix        TEXT NOT NULL,
  secret_ref    TEXT,
  scopes_json   TEXT NOT NULL CHECK (json_valid(scopes_json)),
  enabled       INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  created_at    INTEGER NOT NULL,
  revoked_at    INTEGER,
  last_used_at  INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS uk_api_keys_key_hash ON api_keys(key_hash);

CREATE TABLE IF NOT EXISTS scope_grants (
  subject_type  TEXT NOT NULL CHECK (subject_type IN ('api_key', 'system', 'cron')),
  subject_id    TEXT NOT NULL,
  scope         TEXT NOT NULL,
  granted_at    INTEGER NOT NULL,
  revoked_at    INTEGER,
  updated_at    INTEGER NOT NULL,
  PRIMARY KEY (subject_type, subject_id, scope)
);
CREATE INDEX IF NOT EXISTS idx_scope_grants_active ON scope_grants(subject_type, subject_id) WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS app_settings (
  key         TEXT PRIMARY KEY,
  value_json  TEXT NOT NULL CHECK (json_valid(value_json)),
  updated_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS checkin_records (
  day            TEXT NOT NULL CHECK (length(day) = 10),
  channel_id     TEXT NOT NULL,
  account_key    TEXT NOT NULL,
  status         TEXT NOT NULL CHECK (status IN ('available', 'claimed', 'already_running_desktop', 'desktop_started', 'unverified', 'failed')),
  final          INTEGER NOT NULL CHECK (final IN (0, 1)),
  earned_points  INTEGER CHECK (earned_points IS NULL OR earned_points >= 0),
  points_balance INTEGER CHECK (points_balance IS NULL OR points_balance >= 0),
  detail_json    TEXT CHECK (detail_json IS NULL OR json_valid(detail_json)),
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL,
  PRIMARY KEY (day, channel_id, account_key),
  CHECK (final = 0 OR status = 'claimed'),
  CHECK (status <> 'desktop_started' OR (final = 0 AND COALESCE(earned_points, 0) = 0)),
  CHECK (status <> 'already_running_desktop' OR (final = 0 AND COALESCE(earned_points, 0) = 0))
);

CREATE TABLE IF NOT EXISTS quota_snapshots (
  channel_id        TEXT NOT NULL,
  account_key       TEXT NOT NULL,
  bucket_id         TEXT NOT NULL,
  label             TEXT NOT NULL DEFAULT '',
  enabled           INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  exhausted         INTEGER NOT NULL DEFAULT 0 CHECK (exhausted IN (0, 1)),
  remaining         REAL,
  limit_value       REAL,
  used_ratio        REAL CHECK (used_ratio IS NULL OR (used_ratio >= 0 AND used_ratio <= 1)),
  is_pay_as_you_go  INTEGER NOT NULL DEFAULT 0 CHECK (is_pay_as_you_go IN (0, 1)),
  reset_at          INTEGER,
  fetched_at        INTEGER NOT NULL,
  expires_at        INTEGER NOT NULL,
  PRIMARY KEY (channel_id, account_key, bucket_id)
);
CREATE INDEX IF NOT EXISTS idx_quota_snapshots_expires ON quota_snapshots(expires_at);

CREATE TABLE IF NOT EXISTS request_logs (
  request_id        TEXT PRIMARY KEY,
  api_key_id        TEXT REFERENCES api_keys(id) ON DELETE SET NULL ON UPDATE CASCADE,
  client_key_id     TEXT,
  ts                INTEGER NOT NULL,
  day               TEXT NOT NULL,
  alias             TEXT NOT NULL,
  profile_preset    TEXT NOT NULL CHECK (profile_preset IN ('raw', 'enhanced', 'host')),
  backend_id        TEXT,
  model_requested   TEXT NOT NULL,
  model_actual      TEXT,
  status_code       INTEGER NOT NULL,
  error_code        TEXT,
  ttft_ms           INTEGER CHECK (ttft_ms IS NULL OR ttft_ms >= 0),
  duration_ms       INTEGER NOT NULL CHECK (duration_ms >= 0),
  usage_json        TEXT CHECK (usage_json IS NULL OR json_valid(usage_json)),
  decision_json     TEXT NOT NULL CHECK (json_valid(decision_json)),
  privacy_hits_json TEXT CHECK (privacy_hits_json IS NULL OR json_valid(privacy_hits_json)),
  tool_summary_json TEXT CHECK (tool_summary_json IS NULL OR json_valid(tool_summary_json)),
  cancel_reason     TEXT
);
CREATE INDEX IF NOT EXISTS idx_request_logs_ts_id ON request_logs(ts, request_id);
CREATE INDEX IF NOT EXISTS idx_request_logs_day ON request_logs(day);
CREATE INDEX IF NOT EXISTS idx_request_logs_backend_ts ON request_logs(backend_id, ts);
CREATE INDEX IF NOT EXISTS idx_request_logs_alias_ts ON request_logs(alias, ts);
CREATE INDEX IF NOT EXISTS idx_request_logs_errors ON request_logs(ts) WHERE status_code >= 400;
`;

export function openCortexDatabase(dbPath: string): DatabaseSync {
  if (dbPath !== ":memory:") {
    mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  if (dbPath !== ":memory:") {
    db.exec("PRAGMA journal_mode = WAL;");
  }
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("PRAGMA foreign_keys = ON;");

  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version     INTEGER PRIMARY KEY,
      name        TEXT NOT NULL,
      checksum    TEXT NOT NULL,
      applied_at  INTEGER NOT NULL
    );
  `);

  const applied = db
    .prepare("SELECT version FROM schema_migrations WHERE version = 1")
    .get() as { version: number } | undefined;

  if (!applied) {
    const checksum = createHash("sha256").update(MIGRATION_001_SQL).digest("hex");
    db.exec("BEGIN;");
    try {
      db.exec(MIGRATION_001_SQL);
      db.prepare(
        "INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (1, '001_init_core_tables', ?, ?)",
      ).run(checksum, Date.now());
      db.exec("COMMIT;");
    } catch (err) {
      db.exec("ROLLBACK;");
      throw err;
    }
  }
  return db;
}

export function listCoreTables(db: DatabaseSync): string[] {
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all() as Array<{ name: string }>;
  return rows.map((r) => r.name);
}
