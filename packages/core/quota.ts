/** Membership quota snapshots, independent of request Token accounting. */
export type QuotaWindow = {
  id: string;
  label: string;
  windowMinutes: number | null;
  remainingPercent: number | null;
  remainingAmount: number | null;
  resetsAt: string | null;
  disabled: boolean;
};
export type QuotaGroup = {
  id: string;
  name: string;
  plan: string | null;
  windows: QuotaWindow[];
  credits?: {
    availablePoints: number | null;
    balancePoints: number | null;
    reservedPoints: number | null;
    updatedAt: string | null;
    source?: "workbuddy" | "qoder" | "trae" | "minimax" | "lobsterai";
    unit?: string;
    remainingPercent?: number | null;
    totalPoints?: number | null;
    usedPoints?: number | null;
    refreshesAt?: string | null;
    unlimited?: boolean;
    planName?: string | null;
    planExpiresAt?: string | null;
    planRemainingCredits?: number | null;
    planUsedCredits?: number | null;
    planTotalCredits?: number | null;
    todayUsedPoints?: number | null;
    todayRequests?: number | null;
    recent7dUsedPoints?: number | null;
    breakdown?: {
      name: string;
      availablePoints: number | null;
      totalPoints: number | null;
      expiresAt?: string | null;
    }[];
  };
};
export type QuotaData = { groups: QuotaGroup[] };
export type BackendQuota = QuotaData & {
  backend: string;
  name: string;
  status: "available" | "not_provided" | "unavailable";
  checkedAt: string;
};
const record = (v: any): v is Record<string, any> =>
  !!v && typeof v === "object" && !Array.isArray(v);
const label = (v: unknown, fallback: string) =>
  typeof v === "string" && v.trim()
    ? v.replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 180)
    : fallback;
const percentage = (v: unknown, scale = 1) =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= scale
    ? (v / scale) * 100
    : null;
function resetTime(v: unknown, unixSeconds = false): string | null {
  const ms = unixSeconds
    ? typeof v === "number" && Number.isSafeInteger(v) && v > 0
      ? v * 1000
      : NaN
    : typeof v === "string" && /^\d{4}-\d\d-\d\dT/.test(v)
      ? Date.parse(v)
      : NaN;
  return Number.isFinite(ms) && ms > 0 && ms <= 8640000000000000
    ? new Date(ms).toISOString()
    : null;
}
function windowLabel(minutes: number | null, fallback: string) {
  if (minutes === 300) return "5 小时额度";
  if (minutes === 10080) return "每周额度";
  if (minutes !== null)
    return minutes % 60 === 0
      ? `${minutes / 60} 小时额度`
      : `${minutes} 分钟额度`;
  return fallback;
}
export function codexQuota(value: any): QuotaData {
  const multi = record(value?.rateLimitsByLimitId)
    ? Object.entries(value.rateLimitsByLimitId).filter(([, v]) => record(v))
    : [];
  const buckets: [string, any][] = multi.length
    ? multi
    : record(value?.rateLimits)
      ? [["codex", value.rateLimits]]
      : [];
  return {
    groups: buckets.flatMap(([key, bucket]) => {
      const windows = ["primary", "secondary"].flatMap((id, index) => {
        const w = bucket[id];
        if (!record(w)) return [];
        const minutes =
          Number.isSafeInteger(w.windowDurationMins) && w.windowDurationMins > 0
            ? w.windowDurationMins
            : null;
        const used = percentage(w.usedPercent, 100);
        return [
          {
            id,
            label: windowLabel(minutes, `额度窗口 ${index + 1}`),
            windowMinutes: minutes,
            remainingPercent: used === null ? null : 100 - used,
            remainingAmount: null,
            resetsAt: resetTime(w.resetsAt, true),
            disabled: false,
          },
        ];
      });
      if (!windows.length) return [];
      const id = label(bucket.limitId, key);
      return [
        {
          id,
          name: label(bucket.limitName, id === "codex" ? "Codex" : id),
          plan:
            typeof bucket.planType === "string"
              ? label(bucket.planType, "")
              : null,
          windows,
        },
      ];
    }),
  };
}
export function antigravityQuota(value: any): QuotaData {
  const summary = value?.response;
  if (!record(summary)) return { groups: [] };
  const groups = Array.isArray(summary.groups) ? summary.groups : [];
  const sources = [
    ...groups,
    ...(Array.isArray(summary.buckets) && summary.buckets.length
      ? [{ displayName: "其他额度", buckets: summary.buckets }]
      : []),
  ];
  // A bucket may appear in both the legacy list and the grouped view.
  const seen = new Set<string>();
  return {
    groups: sources.flatMap((group, i) => {
      if (!record(group) || !Array.isArray(group.buckets)) return [];
      const windows = group.buckets.flatMap((w: any, index: number) => {
        if (!record(w)) return [];
        const id = label(w.bucketId, `group-${i}-window-${index}`);
        if (seen.has(id)) return [];
        seen.add(id);
        const minutes =
          w.window === "5h" ? 300 : w.window === "weekly" ? 10080 : null;
        const amount =
          typeof w.remainingAmount === "string" &&
          /^\d+$/.test(w.remainingAmount)
            ? Number(w.remainingAmount)
            : w.remainingAmount;
        return [
          {
            id,
            label: windowLabel(minutes, label(w.displayName, "额度窗口")),
            windowMinutes: minutes,
            remainingPercent: percentage(w.remainingFraction),
            remainingAmount:
              Number.isSafeInteger(amount) && amount >= 0 ? amount : null,
            resetsAt: resetTime(w.resetTime),
            disabled: w.disabled === true,
          },
        ];
      });
      if (!windows.length) return [];
      const rawName = label(group.displayName, "模型额度");
      const name =
        rawName === "Gemini Models"
          ? "Gemini 模型"
          : rawName === "Claude and GPT models"
            ? "Claude 与 GPT 模型"
            : rawName;
      return [{ id: `group-${i}`, name, plan: null, windows }];
    }),
  };
}

/** Use the same authoritative wallet balance as the official desktop sidebar. */
export function phanthyCreditQuota(value: any): QuotaData {
  if (value?.available !== true || !record(value.balance))
    return { groups: [] };
  const points = (v: unknown, negative = true): number | null => {
    if (typeof v === "string" && /^-?\d+(?:\.\d+)?$/.test(v)) v = Number(v);
    return typeof v === "number" &&
      Number.isFinite(v) &&
      Math.abs(v) <= Number.MAX_SAFE_INTEGER &&
      (negative || v >= 0)
      ? v
      : null;
  };
  const availablePoints = points(value.balance.availablePoints);
  const balancePoints = points(value.balance.balancePoints);
  const reservedPoints = points(value.balance.reservedPoints, false);
  const totalPoints = points(value.balance.totalPoints, false);
  const usedPoints =
    totalPoints !== null &&
    availablePoints !== null &&
    totalPoints >= availablePoints
      ? Math.round((totalPoints - availablePoints) * 100) / 100
      : null;
  const planName =
    typeof value.plan?.name === "string" && value.plan.name.trim()
      ? value.plan.name.trim()
      : null;
  const planExpiresAt = resetTime(
    value.plan?.expiresAt ?? value.currentPlan?.resetsAt,
  );
  const planRemainingCredits = points(
    value.currentPlan?.remainingCredits,
    false,
  );
  const planUsedCredits = points(value.currentPlan?.usedCredits, false);
  const planTotalCredits = points(value.currentPlan?.totalCredits, false);
  let todayUsedPoints: number | null = null;
  let todayRequests: number | null = null;
  let recent7dUsedPoints: number | null = null;
  if (Array.isArray(value.usageByDayModel)) {
    const now = new Date();
    const localDay = (d: Date) =>
      `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    const todayStr = localDay(now);
    const cutoffStr = localDay(new Date(now.getTime() - 6 * 86400000));
    let todayPts = 0,
      todayReq = 0,
      weekPts = 0;
    let sawToday = false,
      sawWeek = false;
    for (const item of value.usageByDayModel) {
      if (!record(item) || typeof item.date !== "string") continue;
      const cost = points(item.costPoints, false);
      const reqs = points(item.requestCount, false);
      if (item.date === todayStr) {
        if (cost !== null) {
          todayPts += cost;
          sawToday = true;
        }
        if (reqs !== null) todayReq += reqs;
      }
      if (item.date >= cutoffStr && cost !== null) {
        weekPts += cost;
        sawWeek = true;
      }
    }
    if (sawToday) {
      todayUsedPoints = Math.round(todayPts * 100) / 100;
      todayRequests = todayReq;
    } else if (value.usageByDayModel.length > 0) {
      todayUsedPoints = 0;
      todayRequests = 0;
    }
    if (sawWeek) recent7dUsedPoints = Math.round(weekPts * 100) / 100;
  }
  const credits = {
    availablePoints,
    balancePoints,
    reservedPoints,
    updatedAt: resetTime(value.balanceFetchedAt ?? value.fetchedAt),
    ...(totalPoints !== null ? { totalPoints } : {}),
    ...(usedPoints !== null ? { usedPoints } : {}),
    ...(planName ? { planName } : {}),
    ...(planExpiresAt ? { planExpiresAt } : {}),
    ...(planRemainingCredits !== null ? { planRemainingCredits } : {}),
    ...(planUsedCredits !== null ? { planUsedCredits } : {}),
    ...(planTotalCredits !== null ? { planTotalCredits } : {}),
    ...(todayUsedPoints !== null ? { todayUsedPoints } : {}),
    ...(todayRequests !== null ? { todayRequests } : {}),
    ...(recent7dUsedPoints !== null ? { recent7dUsedPoints } : {}),
  };
  if (
    [
      credits.availablePoints,
      credits.balancePoints,
      credits.reservedPoints,
    ].every((v) => v === null)
  )
    return { groups: [] };
  return {
    groups: [
      {
        id: "account-credits",
        name: "账号积分",
        plan: planName,
        windows: [],
        credits,
      },
    ],
  };
}

/** WorkBuddy's official getAccountUsage aggregate; never inferred from request cost. */
export function workBuddyCreditQuota(value: any): QuotaData {
  if (!record(value)) return { groups: [] };
  const points = (v: unknown, signed = false): number | null => {
    if (typeof v === "string" && /^-?\d+(?:\.\d+)?$/.test(v)) v = Number(v);
    return typeof v === "number" &&
      Number.isFinite(v) &&
      Math.abs(v) <= Number.MAX_SAFE_INTEGER &&
      (signed || v >= 0)
      ? v
      : null;
  };
  const unlimited =
    value.usageLeft === "unlimited" && value.usageTotal === "unlimited";
  const availablePoints = points(value.usageLeft, true);
  const totalPoints = points(value.usageTotal);
  const usedPoints = points(value.usageUsed);
  if (
    !unlimited &&
    [availablePoints, totalPoints, usedPoints].every((v) => v === null)
  )
    return { groups: [] };
  const refresh = points(value.refreshAt);
  return {
    groups: [
      {
        id: "account-credits",
        name: "账号积分",
        plan: null,
        windows: [],
        credits: {
          source: "workbuddy",
          availablePoints,
          balancePoints: null,
          reservedPoints: null,
          totalPoints,
          usedPoints,
          unlimited,
          refreshesAt:
            refresh !== null && refresh > 0 && refresh <= 8640000000000000
              ? new Date(refresh).toISOString()
              : null,
          updatedAt: resetTime(value.checkedAt),
        },
      },
    ],
  };
}

/** Official account buckets are kept separate; account identity is never returned. */
export function qoderCreditQuota(value: any): QuotaData {
  if (!record(value)) return { groups: [] };
  const number = (n: any): number | null =>
    typeof n === "number" &&
    Number.isFinite(n) &&
    Math.abs(n) <= Number.MAX_SAFE_INTEGER &&
    n >= 0
      ? n
      : null;
  const plans: Record<string, string> = {
    personal_professional_trial: "个人专业版试用",
    personal_professional: "个人专业版",
    personal_ultimate: "个人旗舰版",
    free: "免费版",
  };
  const plan =
    typeof value.userType === "string"
      ? (plans[value.userType] ?? label(value.userType, "Qoder"))
      : null;
  const expires =
    typeof value.expiresAt === "number" &&
    Number.isSafeInteger(value.expiresAt) &&
    value.expiresAt > 1e12 &&
    value.expiresAt <= 8640000000000000
      ? new Date(value.expiresAt).toISOString()
      : null;
  return {
    groups: (
      [
        ["plan", "套餐积分", value.userQuota],
        ["addon", "加购积分", value.addOnQuota],
        ["organization", "组织积分", value.orgResourcePackage],
      ] as [string, string, any][]
    ).flatMap(([id, name, bucket]) => {
      if (!record(bucket)) return [];
      const remaining = number(bucket.remaining),
        used = number(bucket.used),
        total = number(id === "organization" ? bucket.cap : bucket.total);
      if ([remaining, used, total].every((n) => n === null)) return [];
      const pct = percentage(bucket.percentage, 100);
      return [
        {
          id: "qoder-" + id,
          name,
          plan: id === "plan" ? plan : null,
          windows: [],
          credits: {
            source: "qoder" as const,
            unit: "Credits",
            availablePoints: remaining,
            balancePoints: null,
            reservedPoints: null,
            usedPoints: used,
            totalPoints: total,
            remainingPercent: pct === null ? null : 100 - pct,
            updatedAt: new Date().toISOString(),
            ...(id === "plan" && expires ? { planExpiresAt: expires } : {}),
          },
        },
      ];
    }),
  };
}

/** Official v2 total_balance is authoritative; pack balances follow the desktop's zero-usage default. */
export function traeCreditQuota(value: any): QuotaData {
  const number = (v: unknown): number | null =>
    typeof v === "number" &&
    Number.isFinite(v) &&
    Math.abs(v) <= Number.MAX_SAFE_INTEGER
      ? v
      : null;
  if (!record(value) || number(value.totalBalance) === null)
    return { groups: [] };
  const packs = (Array.isArray(value.packs) ? value.packs : []).filter(
    (p: any) => record(p) && number(p.total) !== null && p.total > 0,
  );
  const unbounded =
    Array.isArray(value.packs) && value.packs.some((p: any) => p?.total === -1);
  const total = packs.reduce((sum: number, p: any) => sum + p.total, 0);
  // The official page treats absent usage on an existing credit pack as unused.
  const used = packs.reduce(
    (sum: number, p: any) => sum + (number(p.used) ?? 0),
    0,
  );
  return {
    groups: [
      {
        id: "account-credits",
        name: "账号积分",
        plan: null,
        windows: [],
        credits: {
          source: "trae",
          availablePoints: value.totalBalance,
          balancePoints: null,
          reservedPoints: null,
          totalPoints: packs.length && !unbounded ? number(total) : null,
          usedPoints: packs.length && !unbounded ? number(used) : null,
          updatedAt: resetTime(value.checkedAt),
          breakdown: packs.map((p: any) => ({
            name: label(p.name, "积分"),
            totalPoints: p.total,
            availablePoints: number(
              Math.max(0, p.total - (number(p.used) ?? 0)),
            ),
            expiresAt: resetTime(p.expiresAt, true),
          })),
        },
      },
    ],
  };
}

export function miniMaxCreditQuota(value: any): QuotaData {
  if (value?.loginRequired || !record(value?.credits)) return { groups: [] };
  const points = (v: unknown): number | null => {
    if (typeof v === "string" && /^\d+(?:\.\d+)?$/.test(v)) v = Number(v);
    return typeof v === "number" &&
      Number.isFinite(v) &&
      v >= 0 &&
      v <= Number.MAX_SAFE_INTEGER
      ? v
      : null;
  };
  const total = points(value.credits.total);
  if (total === null) return { groups: [] };
  return {
    groups: [
      {
        id: "minimax-account",
        name: "账号积分",
        plan: value.quotaState === "not-subscribed" ? "未订阅 M Plan" : null,
        windows: [],
        credits: {
          source: "minimax",
          unit: "Credits",
          availablePoints: total,
          balancePoints: total,
          reservedPoints: null,
          updatedAt: resetTime(value.checkedAt),
          breakdown: [
            {
              name: "已购积分",
              availablePoints: points(value.credits.purchased),
              totalPoints: null,
            },
            {
              name: "赠送积分",
              availablePoints: points(value.credits.free),
              totalPoints: null,
            },
          ].filter((b) => b.availablePoints !== null),
        },
      },
    ],
  };
}

export function lobsterAICreditQuota(value: any): QuotaData {
  if (value?.loginRequired || !record(value?.credits)) return { groups: [] };
  const points = (v: unknown): number | null => {
    if (typeof v === "string" && /^\d+(?:\.\d+)?$/.test(v.trim())) v = Number(v.trim());
    return typeof v === "number" &&
      Number.isFinite(v) &&
      v >= 0 &&
      v <= Number.MAX_SAFE_INTEGER
      ? v
      : null;
  };
  const total = points(value.credits.totalCreditsRemaining);
  if (total === null) return { groups: [] };
  const items = Array.isArray(value.credits.creditItems)
    ? value.credits.creditItems
    : [];
  const breakdown = items
    .filter((item: any) => record(item))
    .slice(0, 64)
    .map((item: any) => {
      const remaining = points(item.creditsRemaining);
      if (remaining === null) return null;
      return {
        name: label(item.label ?? item.type, "积分"),
        availablePoints: remaining,
        totalPoints: null,
        // Preserve raw expiresAt string verbatim without assuming UTC.
        expiresAt:
          typeof item.expiresAt === "string" && item.expiresAt.trim()
            ? item.expiresAt.trim().slice(0, 80)
            : null,
      };
    })
    .filter(Boolean) as {
    name: string;
    availablePoints: number | null;
    totalPoints: number | null;
    expiresAt?: string | null;
  }[];
  return {
    groups: [
      {
        id: "lobsterai-account",
        name: "账号积分",
        plan: null,
        windows: [],
        credits: {
          source: "lobsterai",
          unit: "Credits",
          availablePoints: total,
          balancePoints: total,
          reservedPoints: null,
          updatedAt: resetTime(value.checkedAt),
          breakdown,
        },
      },
    ],
  };
}

export class QuotaService {
  private wallet?:import("./phanthy-wallet.ts").PhanthyWallet;
  private cache = new Map<string, { until: number; value: BackendQuota }>();
  private pending = new Map<string, Promise<BackendQuota>>();
  private readers: Record<string, () => Promise<QuotaData>>;
  private now: () => number;
  constructor(
    readers: Record<string, () => Promise<QuotaData>>,
    now = Date.now,
    wallet?:import("./phanthy-wallet.ts").PhanthyWallet,
  ) {
    this.wallet=wallet;
    this.readers = readers;
    this.now = now;
  }
  private async read(backend: string, name: string, force: boolean) {
    const cached = this.cache.get(backend);
    // Even manual refreshes coalesce and have a short cooldown.
    if (
      cached &&
      ((cached.until > this.now() && !force) ||
        this.now() - Date.parse(cached.value.checkedAt) < 5000)
    )
      return cached.value;
    const pending = this.pending.get(backend);
    if (pending) return pending;
    const work = (async (): Promise<BackendQuota> => {
      let groups: QuotaGroup[] = [],
        status: BackendQuota["status"] = "unavailable";
      try {
        const reader = this.readers[backend];
        if (reader) {
          groups = (await reader()).groups;
          status = groups.length ? "available" : "not_provided";
        }
      } catch {
        /* Never expose raw account, credential or upstream errors. */
      }
      const value = {
        backend,
        name,
        status,
        groups,
        checkedAt: new Date(this.now()).toISOString(),
      };
      this.cache.set(backend, {
        value,
        until: this.now() + (status === "available" ? 60000 : 10000),
      });
      return value;
    })();
    this.pending.set(backend, work);
    try {
      return await work;
    } finally {
      this.pending.delete(backend);
    }
  }
  async report(force = false) {
    const backends = await Promise.all([
      this.read("codex-client", "Codex", force),
      this.read("antigravity-client", "Antigravity", force),
      this.wallet?.read(force) ?? this.read("phanthy-client", "PhanthyWork", force),
      this.read("workbuddy-client", "WorkBuddy", force),
      this.read("trae-client", "Trae", force),
      this.read("qoder-client", "Qoder", force),
      this.read("minimax-client", "MiniMax Code", force),
      this.read("lobsterai-client", "LobsterAI", force),
    ]);
    return { inferencePerformed: false, refreshAfterMs: 60000, backends };
  }
  invalidate(backend: string) {
    this.cache.delete(backend);
  }
  cachedSnapshot(): Map<string, BackendQuota> {
    const map = new Map<string, BackendQuota>();
    for (const [backend, entry] of this.cache.entries()) {
      map.set(backend, entry.value);
    }
    return map;
  }
}
