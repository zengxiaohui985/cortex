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
    let detail: Record<string, unknown> | null = null;
    if (r.detail_json) {
      try {
        detail = JSON.parse(r.detail_json) as Record<string, unknown>;
      } catch {
        detail = null;
      }
    }
    return {
      day: r.day,
      channelId: r.channel_id,
      accountKey: r.account_key,
      status: r.status,
      final: r.final === 1,
      earnedPoints: r.earned_points,
      pointsBalance: r.points_balance,
      detail,
      updatedAt: r.updated_at,
    };
  }
}
