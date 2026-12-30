import type { DatabaseSync } from "node:sqlite";
import type { CheckinOutcome } from "@cortex/contracts";

export interface CheckinRecordRow {
  day: string;
  channelId: string;
  accountKey: string;
  status: CheckinOutcome["status"];
  final: boolean;
  earnedPoints: number | null;
  pointsBalance: number | null;
  detail: Record<string, unknown> | null;
  updatedAt: number;
}

export class CheckinStore {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  record(day: string, channelId: string, accountKey: string, outcome: CheckinOutcome): void {
    const now = Date.now();
    // Safety invariant enforced both here and in SQLite CHECK constraints
    const isDesktop =
      outcome.status === "desktop_started" || outcome.status === "already_running_desktop";
    const finalFlag = isDesktop ? 0 : outcome.status === "claimed" && outcome.final ? 1 : 0;
    const earned = isDesktop ? 0 : (outcome.earnedPoints ?? null);

    this.db
      .prepare(
        `INSERT INTO checkin_records (day, channel_id, account_key, status, final, earned_points, points_balance, detail_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(day, channel_id, account_key) DO UPDATE SET
           status = excluded.status,
           final = excluded.final,
           earned_points = excluded.earned_points,
           points_balance = excluded.points_balance,
           detail_json = excluded.detail_json,
           updated_at = excluded.updated_at`,
      )
      .run(
        day,
        channelId,
        accountKey,
        outcome.status,
        finalFlag,
        earned,
        outcome.pointsBalance ?? null,
        outcome.detail ? JSON.stringify(outcome.detail) : null,
        now,
        now,
      );
  }

  get(day: string, channelId: string, accountKey: string = "default"): CheckinRecordRow | null {
    const r = this.db
      .prepare(
        `SELECT day, channel_id, account_key, status, final, earned_points, points_balance, detail_json, updated_at
         FROM checkin_records WHERE day = ? AND channel_id = ? AND account_key = ?`,
      )
      .get(day, channelId, accountKey) as
      | {
          day: string;
          channel_id: string;
          account_key: string;
          status: CheckinOutcome["status"];
          final: number;
          earned_points: number | null;
          points_balance: number | null;
          detail_json: string | null;
          updated_at: number;
        }
      | undefined;
    if (!r) return null;
    return {
      day: r.day,
      channelId: r.channel_id,
      accountKey: r.account_key,
      status: r.status,
      final: r.final === 1,
      earnedPoints: r.earned_points,
      pointsBalance: r.points_balance,
      detail: r.detail_json ? JSON.parse(r.detail_json) : null,
      updatedAt: r.updated_at,
    };
  }

  /**
   * Upsert-tombstone scope grant/revoke (fixes B-01 / D-03: no ineffective UPDATE, no OR bypass).
   */
  setScopeGrant(
    subjectType: "api_key" | "system" | "cron",
    subjectId: string,
    scope: string,
    granted: boolean,
  ): void {
    const now = Date.now();
    const revokedAt = granted ? null : now;
    this.db
      .prepare(
        `INSERT INTO scope_grants (subject_type, subject_id, scope, granted_at, revoked_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(subject_type, subject_id, scope) DO UPDATE SET
           granted_at = COALESCE(scope_grants.granted_at, excluded.granted_at),
           revoked_at = excluded.revoked_at,
           updated_at = excluded.updated_at`,
      )
      .run(subjectType, subjectId, scope, now, revokedAt, now);
  }

  hasActiveScopeGrant(
    subjectType: "api_key" | "system" | "cron",
    subjectId: string,
    scope: string,
  ): boolean {
    const row = this.db
      .prepare(
        "SELECT revoked_at FROM scope_grants WHERE subject_type = ? AND subject_id = ? AND scope = ?",
      )
      .get(subjectType, subjectId, scope) as { revoked_at: number | null } | undefined;
    return Boolean(row && row.revoked_at === null);
  }
}
