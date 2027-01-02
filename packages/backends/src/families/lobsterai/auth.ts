import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { getPlatformAdapter } from "@cortex/platform";
import { assertOwnedRegularFileSync, maskPhone } from "../../shared/async-utils.ts";
import { readOwnedPrivateFile } from "../../shared/local-files.ts";

export interface LobsterAIAuthContext {
  accessToken: string;
  subjectLabel: string;
  accountMode: string | null;
  enterpriseId: string | null;
  coworkSessionId: string | null;
  dshSessionId: string | null;
  nickname: string | null;
  userId: string | null;
  phoneMasked: string | null;
}

export interface LobsterAILoopbackState {
  version: number;
  appVersion: string;
  tokenProxyPort: number;
  proxyToken: string;
}

const SESSION_ID_RE = /^[a-zA-Z0-9_.:-]{1,128}$/;

export function getLobsterAIDataDir(override?: string): string | null {
  if (override) return override;
  return getPlatformAdapter().apps.lobsterai.getDataDir();
}

function extractJwtSubject(jwt: string): string {
  const parts = jwt.split(".");
  if (parts.length < 2) return "default";
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as Record<
      string,
      unknown
    >;
    for (const k of ["sub", "userId", "user_id", "uid", "accountId", "account_id", "openId", "open_id", "id"]) {
      const v = payload[k];
      if (v !== undefined && v !== null && String(v).trim()) {
        return String(v).trim();
      }
    }
  } catch {
    // ignore
  }
  return "default";
}

function deterministicDshSessionId(coworkSessionId: string): string {
  const h = createHash("sha256").update(`lobsterai-dsh-session:${coworkSessionId}`).digest("hex").slice(0, 32);
  return `session-${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

export async function readLobsterAISqliteAuth(dataDir: string): Promise<LobsterAIAuthContext | null> {
  const dbPath = path.join(dataDir, "lobsterai.sqlite");
  if (!existsSync(dbPath)) return null;

  let db: DatabaseSync | null = null;
  try {
    // Never write to lobsterai.sqlite
    const safeDbPath = assertOwnedRegularFileSync(dbPath);
    db = new DatabaseSync(safeDbPath, { readOnly: true });
    const row = db
      .prepare("SELECT value FROM kv WHERE key = 'auth_tokens'")
      .get() as { value?: string } | undefined;
    if (!row?.value) return null;
    const authJson = JSON.parse(row.value) as Record<string, unknown>;
    const accessToken = String(authJson.accessToken ?? authJson.access_token ?? "").trim();
    if (!accessToken) return null;

    let accountMode: string | null = null;
    let enterpriseId: string | null = null;
    try {
      const entRow = db
        .prepare("SELECT value FROM kv WHERE key = 'enterprise_account_context'")
        .get() as { value?: string } | undefined;
      if (entRow?.value) {
        const ent = JSON.parse(entRow.value) as Record<string, unknown>;
        if (typeof ent.accountMode === "string" && ent.accountMode.trim()) {
          accountMode = ent.accountMode.trim().slice(0, 40);
        }
        if (ent.enterpriseId !== undefined && ent.enterpriseId !== null) {
          enterpriseId = String(ent.enterpriseId).trim().slice(0, 64) || null;
        }
      }
    } catch {
      // optional table key
    }

    let nickname: string | null = null;
    let userId: string | null = null;
    let phoneMasked: string | null = null;
    try {
      const userRow = db
        .prepare("SELECT value FROM kv WHERE key = 'auth_user'")
        .get() as { value?: string } | undefined;
      if (userRow?.value) {
        const u = JSON.parse(userRow.value) as Record<string, unknown>;
        if (typeof u.nickname === "string" && u.nickname.trim()) {
          nickname = u.nickname.trim().slice(0, 64);
        }
        if (u.userId !== undefined && u.userId !== null && String(u.userId).trim()) {
          userId = String(u.userId).trim().slice(0, 64);
        }
        if (typeof u.phone === "string" && u.phone.trim()) {
          phoneMasked = maskPhone(u.phone);
        }
        if (!accountMode && typeof u.accountMode === "string" && u.accountMode.trim()) {
          accountMode = u.accountMode.trim().slice(0, 40);
        }
      }
    } catch {
      // optional profile key
    }

    let coworkSessionId: string | null = null;
    let dshSessionId: string | null = null;
    try {
      const sRow = db
        .prepare(
          `SELECT s.id AS cowork_id, b.dsh_session_id AS dsh_id
           FROM cowork_sessions s
           LEFT JOIN local_dsh_session_bindings b ON b.cowork_session_id = s.id
           WHERE s.status != 'error' AND s.parent_session_id IS NULL
           ORDER BY CASE WHEN s.title IN ('Cortex', 'Cortex 专用') THEN 0 ELSE 1 END, s.updated_at DESC
           LIMIT 1`,
        )
        .get() as { cowork_id?: string; dsh_id?: string | null } | undefined;
      if (sRow?.cowork_id && SESSION_ID_RE.test(sRow.cowork_id)) {
        coworkSessionId = sRow.cowork_id;
        dshSessionId =
          sRow.dsh_id && SESSION_ID_RE.test(sRow.dsh_id)
            ? sRow.dsh_id
            : deterministicDshSessionId(coworkSessionId);
      }
    } catch {
      // session tables optional in minimal fixtures
    }

    return {
      accessToken,
      subjectLabel: extractJwtSubject(accessToken),
      accountMode,
      enterpriseId,
      coworkSessionId,
      dshSessionId,
      nickname,
      userId,
      phoneMasked,
    };
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

export function readLobsterAIDesktopVersion(loopbackAppVersion?: string): string {
  return getPlatformAdapter().apps.lobsterai.readDesktopVersion(loopbackAppVersion);
}

export async function readLobsterAILoopbackState(
  dataDir: string,
): Promise<LobsterAILoopbackState | null> {
  const statePath = path.join(dataDir, "dsh-profile", "loopback-state.json");
  if (!existsSync(statePath)) return null;
  try {
    const raw = await readOwnedPrivateFile(statePath, 256 * 1024);
    const json = JSON.parse(raw) as {
      version?: number;
      appVersion?: string;
      ports?: { tokenProxy?: number };
      proxyToken?: string;
    };
    // STRICT whitelist: NEVER read or store mcpBridgeSecret
    const port = Number(json.ports?.tokenProxy);
    const proxyToken = typeof json.proxyToken === "string" ? json.proxyToken.trim() : "";
    if (!Number.isInteger(port) || port < 1 || port > 65535 || !proxyToken) {
      return null;
    }
    return {
      version: Number(json.version) || 1,
      appVersion: readLobsterAIDesktopVersion(json.appVersion),
      tokenProxyPort: port,
      proxyToken,
    };
  } catch {
    return null;
  }
}

export async function verifyLobsterAILoopbackPort(port: number): Promise<boolean> {
  const listeners = await getPlatformAdapter().apps.lobsterai.listDesktopListeningPorts();
  return listeners.some((l) => l.port === port);
}

/**
 * Strictly read-only lookup of a synced native cowork session bound to a DSH session ID.
 * Never writes to lobsterai.sqlite.
 */
export function readLobsterAISessionBindingByDshId(
  dataDir: string,
  dshSessionId: string,
): { coworkSessionId: string; dshSessionId: string; title: string | null } | null {
  const target = dshSessionId.trim();
  if (!SESSION_ID_RE.test(target)) return null;
  const dbPath = path.join(dataDir, "lobsterai.sqlite");
  if (!existsSync(dbPath)) return null;

  let db: DatabaseSync | null = null;
  try {
    const safeDbPath = assertOwnedRegularFileSync(dbPath);
    db = new DatabaseSync(safeDbPath, { readOnly: true });
    const row = db
      .prepare(
        `SELECT s.id AS cowork_session_id, s.title AS title, b.dsh_session_id AS dsh_session_id
         FROM local_dsh_session_bindings b
         JOIN cowork_sessions s ON s.id = b.cowork_session_id
         WHERE b.dsh_session_id = ?
         LIMIT 1`,
      )
      .get(target) as { cowork_session_id?: string; dsh_session_id?: string; title?: string | null } | undefined;
    if (!row?.cowork_session_id || !SESSION_ID_RE.test(String(row.cowork_session_id))) {
      return null;
    }
    return {
      coworkSessionId: String(row.cowork_session_id),
      dshSessionId:
        row.dsh_session_id && SESSION_ID_RE.test(String(row.dsh_session_id))
          ? String(row.dsh_session_id)
          : target,
      title: row.title ? String(row.title) : null,
    };
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}
