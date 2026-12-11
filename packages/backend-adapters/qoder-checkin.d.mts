import type { CheckinSnapshot } from "../core/checkin.ts";
export function selectQoderDailyCampaign(body: any, now?: number): any | null;
export function qoderCheckinSnapshot(
  campaign: any,
  account: string,
  now?: number,
): CheckinSnapshot;
export function queryQoderCheckin(
  input: any,
  io: {
    auth(): Promise<{ userId: string; token: string }>;
    request(path: string, method: string, auth: any): Promise<any>;
    now?(): number;
  },
): Promise<CheckinSnapshot>;
