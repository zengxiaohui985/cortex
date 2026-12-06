import type { CheckinSnapshot } from "../core/checkin.ts";
export function queryTraeCheckin(
  input: any,
  io?: any,
): Promise<CheckinSnapshot>;

export function readRegisteredTraeDevice(root?: string): Promise<string>;
