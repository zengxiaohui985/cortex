export function fetchPhanthyCloudCredits(deps?: {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  getToken?: (options?: {
    forceRefresh?: boolean;
    rejectedToken?: string | null;
  }) => Promise<string>;
  readCandidatesImpl?: (env?: NodeJS.ProcessEnv) => Promise<any[]>;
  writeCredentialImpl?: (
    credential: any,
    env?: NodeJS.ProcessEnv,
  ) => Promise<void>;
  acquireLockImpl?: (env?: NodeJS.ProcessEnv) => Promise<() => Promise<void>>;
  now?: () => number;
}): Promise<{
  available: true;
  balance: {
    availablePoints: number;
    reservedPoints: number;
    totalPoints: number | null;
    balancePoints: number | null;
  };
  plan?: { name: string | null; expiresAt: string | null };
  currentPlan?: {
    windowKind: string | null;
    usedCredits: number | null;
    remainingCredits: number | null;
    totalCredits: number | null;
    remainingPercentage: number | null;
    resetsAt: string | null;
  };
  usageByDayModel: Array<{
    date: string;
    model: string;
    costPoints: number;
    requestCount: number;
  }>;
  fetchedAt: string;
  balanceFetchedAt: string;
}>;
export function createCloudTokenProvider(deps?: Record<string, any>): (options?: {
  forceRefresh?: boolean;
  rejectedToken?: string | null;
}) => Promise<string>;
export function isCredentialValid(credential: any, now?: number): boolean;
export function credentialsDirectory(env?: NodeJS.ProcessEnv): string;
export function credentialsFile(env?: NodeJS.ProcessEnv): string;
export function keychainService(env?: NodeJS.ProcessEnv): string;
export function keychainServiceCandidates(env?: NodeJS.ProcessEnv): string[];
