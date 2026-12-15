import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
} from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  checkinDay,
  type CheckinContext,
  type CheckinSnapshot,
} from "../core/checkin.ts";

export type CodeBuddyRegion = "cn" | "intl";

const CODEBUDDY_UA = "CodeBuddyIDE/1.106.1";
const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");

function regionConfig(region: CodeBuddyRegion = "cn") {
  return region === "intl"
    ? {
        base: "https://www.workbuddy.ai",
        domain: "www.workbuddy.ai",
        filePrefix: "codebuddy-intl-cloud-auth",
      }
    : {
        base: "https://copilot.tencent.com",
        domain: "copilot.tencent.com",
        filePrefix: "codebuddy-cloud-auth",
      };
}

export type CodeBuddyCloudAuth = {
  version: 1;
  accessToken: string;
  refreshToken?: string;
  expiresAt: number;
  refreshExpiresAt?: number;
  userId: string;
  enterpriseId?: string;
  tenantId?: string;
  nickname?: string;
  uin?: string;
  domain?: string;
  updatedAt: string;
};

export type CodeBuddyOAuthPublicStatus = {
  authorized: boolean;
  expired: boolean;
  pending: boolean;
  nickname: string | null;
  expiresAt: string | null;
  authUrl: string | null;
  error: string | null;
};

function defaultDataDir() {
  return process.env.CORTEX_DATA_DIR?.trim() || join(PROJECT_ROOT, "data");
}

function authPaths(
  dataDir = defaultDataDir(),
  region: CodeBuddyRegion = "cn",
) {
  const { filePrefix } = regionConfig(region);
  return {
    enc: join(dataDir, `${filePrefix}.enc`),
    key: join(dataDir, `${filePrefix}.key`),
  };
}

async function loadOrCreateSecretKey(keyPath: string): Promise<Buffer> {
  try {
    const raw = (await readFile(keyPath, "utf8")).trim();
    const buf = Buffer.from(raw, "hex");
    if (buf.length === 32) return buf;
  } catch {}
  await mkdir(dirname(keyPath), { recursive: true });
  const key = randomBytes(32);
  await writeFile(keyPath, key.toString("hex") + "\n", { mode: 0o600 });
  return key;
}

async function readExistingKey(keyPath: string): Promise<Buffer | null> {
  try {
    const raw = (await readFile(keyPath, "utf8")).trim();
    const buf = Buffer.from(raw, "hex");
    return buf.length === 32 ? buf : null;
  } catch {
    return null;
  }
}

export async function saveCodeBuddyCloudAuth(
  auth: CodeBuddyCloudAuth,
  dataDir = defaultDataDir(),
  region: CodeBuddyRegion = "cn",
): Promise<void> {
  const { enc, key: keyPath } = authPaths(dataDir, region);
  await mkdir(dirname(enc), { recursive: true });
  const key = await loadOrCreateSecretKey(keyPath);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const plaintext = Buffer.from(JSON.stringify(auth), "utf8");
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  const payload = JSON.stringify({
    v: 1,
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    data: encrypted.toString("base64"),
  });
  await writeFile(enc, payload, { mode: 0o600 });
}

export async function loadCodeBuddyCloudAuth(
  dataDir = defaultDataDir(),
  region: CodeBuddyRegion = "cn",
): Promise<CodeBuddyCloudAuth | null> {
  const { enc, key: keyPath } = authPaths(dataDir, region);
  const key = await readExistingKey(keyPath);
  if (!key) return null;
  let raw: string;
  try {
    raw = await readFile(enc, "utf8");
  } catch {
    return null;
  }
  try {
    const parsed = JSON.parse(raw);
    if (parsed?.v !== 1 || !parsed.iv || !parsed.tag || !parsed.data) {
      return null;
    }
    const decipher = createDecipheriv(
      "aes-256-gcm",
      key,
      Buffer.from(parsed.iv, "base64"),
    );
    decipher.setAuthTag(Buffer.from(parsed.tag, "base64"));
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(parsed.data, "base64")),
      decipher.final(),
    ]);
    const auth = JSON.parse(decrypted.toString("utf8"));
    if (
      !auth ||
      typeof auth.accessToken !== "string" ||
      !auth.accessToken ||
      typeof auth.userId !== "string" ||
      !auth.userId
    ) {
      return null;
    }
    return auth as CodeBuddyCloudAuth;
  } catch {
    return null;
  }
}

export async function clearCodeBuddyCloudAuth(
  dataDir = defaultDataDir(),
  region: CodeBuddyRegion = "cn",
): Promise<void> {
  const { enc } = authPaths(dataDir, region);
  await rm(enc, { force: true }).catch(() => {});
}

export async function hasCodeBuddyCloudAuth(
  dataDir = defaultDataDir(),
  region: CodeBuddyRegion = "cn",
): Promise<boolean> {
  const auth = await loadCodeBuddyCloudAuth(dataDir, region);
  return Boolean(auth && auth.accessToken);
}

export function buildCodeBuddyHeaders(
  auth?: Pick<
    CodeBuddyCloudAuth,
    "accessToken" | "userId" | "enterpriseId" | "tenantId"
  >,
  region: CodeBuddyRegion = "cn",
): Record<string, string> {
  const { domain } = regionConfig(region);
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "X-Domain": domain,
    "X-Product": "SaaS",
    "X-Product-Code": "codebuddy",
    "User-Agent": CODEBUDDY_UA,
  };
  if (auth?.accessToken) {
    headers.Authorization = `Bearer ${auth.accessToken}`;
  }
  if (auth?.userId) {
    headers["X-User-Id"] = auth.userId;
  }
  if (auth?.enterpriseId) {
    headers["X-Enterprise-Id"] = auth.enterpriseId;
  }
  if (auth?.tenantId) {
    headers["X-Tenant-Id"] = auth.tenantId;
  }
  return headers;
}

async function fetchJsonSafe(
  url: string,
  init: RequestInit,
  fetchImpl: typeof fetch = fetch,
): Promise<{ status: number; json: any | null; isHtml: boolean }> {
  let response: Response;
  try {
    response = await fetchImpl(url, {
      redirect: "error",
      credentials: "omit",
      ...init,
    });
  } catch (error: any) {
    if (error?.name === "AbortError") throw error;
    throw Error("network_error");
  }
  const ct = (response.headers.get("content-type") || "").toLowerCase();
  const text = await response.text();
  const trimmed = text.trimStart();
  const isHtml =
    ct.includes("text/html") ||
    trimmed.startsWith("<!") ||
    trimmed.startsWith("<html");
  if (response.status === 401 || response.status === 403) {
    throw Error("login_required");
  }
  if (response.status === 429) {
    throw Error("rate_limited");
  }
  if (response.status >= 500) {
    throw Error("official_server_error");
  }
  if (isHtml) {
    throw Error("login_required");
  }
  try {
    return { status: response.status, json: JSON.parse(text), isHtml: false };
  } catch {
    return { status: response.status, json: null, isHtml: false };
  }
}

export function parseCodeBuddyUserResource(
  payload: any,
  now = Date.now(),
): {
  usageLeft: number;
  usageTotal: number;
  usageUsed: number;
  refreshAt: number | null;
  expireAt: number | null;
  checkedAt: string;
} {
  const accounts = payload?.data?.Response?.Data?.Accounts;
  if (payload?.code !== 0 || !Array.isArray(accounts)) {
    throw Error("codebuddy_credits_unavailable");
  }
  let left = 0;
  let total = 0;
  let used = 0;
  let earliestActiveEnd: number | null = null;
  let latestDeductionEnd: number | null = null;
  for (const acc of accounts) {
    if (!acc || typeof acc !== "object") continue;
    const size = Number(
      acc.CycleCapacitySizePrecise ?? acc.CycleCapacitySize ?? 0,
    );
    const remain = Number(
      acc.CycleCapacityRemainPrecise ?? acc.CycleCapacityRemain ?? 0,
    );
    const consumed = Number(
      acc.CycleCapacityUsedPrecise ?? acc.CycleCapacityUsed ?? 0,
    );
    if (Number.isFinite(size) && size >= 0) total += size;
    if (Number.isFinite(remain) && remain >= 0) left += remain;
    if (Number.isFinite(consumed) && consumed >= 0) used += consumed;
    const endMs =
      typeof acc.DeductionEndTime === "number" &&
      Number.isFinite(acc.DeductionEndTime) &&
      acc.DeductionEndTime > 0
        ? acc.DeductionEndTime
        : null;
    if (endMs !== null) {
      if (latestDeductionEnd === null || endMs > latestDeductionEnd) {
        latestDeductionEnd = endMs;
      }
      if (
        acc.Status === 0 &&
        endMs > now &&
        (earliestActiveEnd === null || endMs < earliestActiveEnd)
      ) {
        earliestActiveEnd = endMs;
      }
    }
  }
  return {
    usageLeft: Number(left.toFixed(6)),
    usageTotal: Number(total.toFixed(6)),
    usageUsed: Number(used.toFixed(6)),
    refreshAt: earliestActiveEnd,
    expireAt: latestDeductionEnd,
    checkedAt: new Date(now).toISOString(),
  };
}

export async function fetchCodeBuddyCloudCredits(options?: {
  dataDir?: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  region?: CodeBuddyRegion;
}) {
  const region = options?.region ?? "cn";
  const { base } = regionConfig(region);
  const auth = await loadCodeBuddyCloudAuth(options?.dataDir, region);
  if (!auth) throw Error("login_required");
  if (auth.expiresAt && Date.now() >= auth.expiresAt) {
    throw Error("login_required");
  }
  const signal = options?.signal
    ? AbortSignal.any([options.signal, AbortSignal.timeout(20000)])
    : AbortSignal.timeout(20000);
  const { json } = await fetchJsonSafe(
    `${base}/v2/billing/meter/get-user-resource`,
    {
      method: "POST",
      headers: buildCodeBuddyHeaders(auth, region),
      body: "{}",
      signal,
    },
    options?.fetchImpl,
  );
  if (!json) throw Error("codebuddy_credits_unavailable");
  if (json.code === 401 || json.code === 10004 || json.code === 10005) {
    throw Error("login_required");
  }
  return parseCodeBuddyUserResource(json);
}

function hashAccount(salt: string, userId: string) {
  return createHash("sha256").update(`${salt}:codebuddy:${userId}`).digest("hex");
}

function numOrNull(v: unknown): number | null {
  const n = typeof v === "string" && /^\d+(?:\.\d+)?$/.test(v) ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : null;
}

export function mapCodeBuddyCheckinStatus(
  json: any,
  account: string,
  day: string,
): CheckinSnapshot {
  const code = Number(json?.code);
  if (code === 1002 || code === 1003) {
    return {
      account,
      day,
      activity: "daily",
      status: "unavailable",
      expectedPoints: null,
      failureCode: "daily_not_offered",
    };
  }
  if (code === 10001 || code === 1001) {
    return {
      account,
      day,
      activity: "daily",
      status: "claimed",
      expectedPoints: numOrNull(json?.data?.daily_credit) ?? null,
      earnedPoints: numOrNull(json?.data?.today_credit) ?? null,
    };
  }
  if (code === 401 || code === 10004 || code === 10005) {
    throw Error("login_required");
  }
  if (code !== 0 || !json?.data) {
    throw Error("checkin_backend_unavailable");
  }
  const d = json.data;
  const expectedPoints = numOrNull(d.daily_credit ?? d.today_credit);
  if (d.active === false) {
    return {
      account,
      day,
      activity: "daily",
      status: "unavailable",
      expectedPoints: null,
      failureCode: "daily_not_offered",
    };
  }
  if (d.today_checked_in === true) {
    return {
      account,
      day,
      activity: "daily",
      status: "claimed",
      expectedPoints,
      earnedPoints: numOrNull(d.today_credit ?? d.daily_credit),
    };
  }
  return {
    account,
    day,
    activity: "daily",
    status: "available",
    expectedPoints,
  };
}

export async function runCodeBuddyCloudCheckin(
  action: "status" | "claim",
  ctx: CheckinContext,
  options?: {
    dataDir?: string;
    fetchImpl?: typeof fetch;
    region?: CodeBuddyRegion;
  },
): Promise<CheckinSnapshot> {
  const region = options?.region ?? "cn";
  const { base } = regionConfig(region);
  const auth = await loadCodeBuddyCloudAuth(options?.dataDir, region);
  if (!auth) {
    return {
      account: "0".repeat(64),
      day: checkinDay(),
      activity: "daily",
      status: "authorization_required",
      expectedPoints: null,
    };
  }
  if (auth.expiresAt && Date.now() >= auth.expiresAt) {
    throw Error("login_required");
  }
  const account = hashAccount(ctx.salt, `${region}:${auth.userId}`);
  const day = checkinDay();
  const headers = buildCodeBuddyHeaders(auth, region);
  const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(20000)]);

  const statusRes = await fetchJsonSafe(
    `${base}/v2/billing/meter/checkin-activity-status`,
    {
      method: "POST",
      headers,
      body: "{}",
      signal,
    },
    options?.fetchImpl,
  );
  if (!statusRes.json) throw Error("checkin_backend_unavailable");
  const snapshot = mapCodeBuddyCheckinStatus(statusRes.json, account, day);
  if (action === "status" || snapshot.status !== "available") {
    return snapshot;
  }
  if (
    (ctx.expectedAccount && ctx.expectedAccount !== account) ||
    (ctx.expectedDay && ctx.expectedDay !== day)
  ) {
    return snapshot;
  }

  const claimRes = await fetchJsonSafe(
    `${base}/v2/billing/meter/daily-checkin`,
    {
      method: "POST",
      headers,
      body: "{}",
      signal,
    },
    options?.fetchImpl,
  );
  const claimJson = claimRes.json;
  if (!claimJson) throw Error("checkin_backend_unavailable");
  const code = Number(claimJson.code);
  if (code === 0 || code === 10001 || code === 1001) {
    const earned =
      numOrNull(claimJson.data?.credit ?? claimJson.data?.today_credit) ??
      snapshot.expectedPoints;
    return {
      account,
      day,
      activity: "daily",
      status: "claimed",
      expectedPoints: snapshot.expectedPoints,
      earnedPoints: earned,
    };
  }
  if (code === 1002 || code === 1003) {
    return {
      account,
      day,
      activity: "daily",
      status: "unavailable",
      expectedPoints: null,
      failureCode: "daily_not_offered",
    };
  }
  if (code === 401 || code === 10004 || code === 10005) {
    throw Error("login_required");
  }
  throw Error("checkin_backend_unavailable");
}

type PendingOAuth = {
  state: string;
  authUrl: string;
  controller: AbortController;
  error: string | null;
  startedAt: number;
};

const activeOAuthMap = new Map<CodeBuddyRegion, PendingOAuth>();

export async function startCodeBuddyOAuth(options?: {
  dataDir?: string;
  fetchImpl?: typeof fetch;
  onAuthorized?: () => void;
  region?: CodeBuddyRegion;
}): Promise<{ authUrl: string; state: string }> {
  const region = options?.region ?? "cn";
  const { base } = regionConfig(region);
  const fetchImpl = options?.fetchImpl ?? fetch;
  const dataDir = options?.dataDir ?? defaultDataDir();
  const prev = activeOAuthMap.get(region);
  if (prev) {
    prev.controller.abort();
    activeOAuthMap.delete(region);
  }
  const { json } = await fetchJsonSafe(
    `${base}/v2/plugin/auth/state?platform=ide`,
    {
      method: "POST",
      headers: buildCodeBuddyHeaders(undefined, region),
      body: "{}",
      signal: AbortSignal.timeout(15000),
    },
    fetchImpl,
  );
  if (json?.code !== 0 || !json?.data?.state || !json?.data?.authUrl) {
    throw Error("codebuddy_oauth_state_failed");
  }
  const state = String(json.data.state);
  const url = new URL(String(json.data.authUrl));
  url.searchParams.set("version", "1.106.1");
  url.searchParams.set("loginSessionId", randomUUID());
  const authUrl = url.toString();

  const controller = new AbortController();
  const pending: PendingOAuth = {
    state,
    authUrl,
    controller,
    error: null,
    startedAt: Date.now(),
  };
  activeOAuthMap.set(region, pending);

  void (async () => {
    const deadline = Date.now() + 180_000;
    try {
      let tokenData: any = null;
      while (!controller.signal.aborted && Date.now() < deadline) {
        try {
          const poll = await fetchJsonSafe(
            `${base}/v2/plugin/auth/token?state=${encodeURIComponent(state)}`,
            {
              method: "GET",
              headers: buildCodeBuddyHeaders(undefined, region),
              signal: AbortSignal.any([
                controller.signal,
                AbortSignal.timeout(10000),
              ]),
            },
            fetchImpl,
          );
          if (poll.json?.code === 0 && poll.json?.data) {
            tokenData = poll.json.data;
            break;
          }
          if (poll.json?.code && poll.json.code !== 11217) {
            pending.error = `auth_poll_code_${poll.json.code}`;
            return;
          }
        } catch (err: any) {
          if (controller.signal.aborted) return;
          if (err?.message === "login_required") {
            pending.error = "auth_rejected";
            return;
          }
        }
        await new Promise((r) => setTimeout(r, 2000));
      }
      if (controller.signal.aborted) return;
      if (!tokenData) {
        pending.error = "auth_timeout";
        return;
      }
      const accessToken =
        tokenData.accessToken || tokenData.access_token || tokenData.token;
      if (typeof accessToken !== "string" || !accessToken) {
        pending.error = "missing_access_token";
        return;
      }
      const accRes = await fetchJsonSafe(
        `${base}/v2/plugin/login/account?state=${encodeURIComponent(state)}`,
        {
          method: "GET",
          headers: buildCodeBuddyHeaders({ accessToken, userId: "" }, region),
          signal: AbortSignal.any([
            controller.signal,
            AbortSignal.timeout(15000),
          ]),
        },
        fetchImpl,
      );
      const acc = accRes.json?.data ?? {};
      const userId = String(
        acc.uid || acc.userId || acc.user_id || tokenData.userId || "",
      );
      if (!userId) {
        pending.error = "missing_user_id";
        return;
      }
      const now = Date.now();
      const expiresIn = Number(tokenData.expiresIn ?? tokenData.expires_in ?? 0);
      const refreshExpiresIn = Number(
        tokenData.refreshExpiresIn ?? tokenData.refresh_expires_in ?? 0,
      );
      await saveCodeBuddyCloudAuth(
        {
          version: 1,
          accessToken,
          refreshToken:
            typeof tokenData.refreshToken === "string"
              ? tokenData.refreshToken
              : undefined,
          expiresAt:
            expiresIn > 0 ? now + expiresIn * 1000 : now + 28 * 86400_000,
          refreshExpiresAt:
            refreshExpiresIn > 0 ? now + refreshExpiresIn * 1000 : undefined,
          userId,
          enterpriseId:
            typeof acc.enterpriseId === "string" && acc.enterpriseId
              ? acc.enterpriseId
              : typeof acc.enterprise_id === "string" && acc.enterprise_id
                ? acc.enterprise_id
                : undefined,
          tenantId:
            typeof acc.tenantId === "string" && acc.tenantId
              ? acc.tenantId
              : typeof acc.tenant_id === "string" && acc.tenant_id
                ? acc.tenant_id
                : undefined,
          nickname:
            typeof acc.nickname === "string" && acc.nickname
              ? acc.nickname
              : undefined,
          uin: typeof acc.uin === "string" && acc.uin ? acc.uin : undefined,
          domain:
            typeof tokenData.domain === "string" ? tokenData.domain : undefined,
          updatedAt: new Date(now).toISOString(),
        },
        dataDir,
        region,
      );
      if (activeOAuthMap.get(region) === pending) activeOAuthMap.delete(region);
      options?.onAuthorized?.();
    } catch {
      if (!controller.signal.aborted) {
        pending.error = "oauth_failed";
      }
    } finally {
      if (activeOAuthMap.get(region) === pending && !pending.error) {
        activeOAuthMap.delete(region);
      }
    }
  })();

  return { authUrl, state };
}

export async function getCodeBuddyOAuthStatus(
  dataDir = defaultDataDir(),
  region: CodeBuddyRegion = "cn",
): Promise<CodeBuddyOAuthPublicStatus> {
  const auth = await loadCodeBuddyCloudAuth(dataDir, region);
  const expired = Boolean(auth && auth.expiresAt && Date.now() >= auth.expiresAt);
  const activeOAuth = activeOAuthMap.get(region) ?? null;
  const pending = Boolean(
    activeOAuth &&
      !activeOAuth.controller.signal.aborted &&
      !activeOAuth.error &&
      Date.now() - activeOAuth.startedAt < 180_000,
  );
  return {
    authorized: Boolean(auth && !expired),
    expired,
    pending,
    nickname: auth?.nickname ?? null,
    expiresAt:
      auth?.expiresAt && Number.isFinite(auth.expiresAt)
        ? new Date(auth.expiresAt).toISOString()
        : null,
    authUrl: pending ? activeOAuth!.authUrl : null,
    error: activeOAuth?.error ?? null,
  };
}

export async function revokeCodeBuddyOAuth(
  dataDir = defaultDataDir(),
  region: CodeBuddyRegion = "cn",
): Promise<void> {
  const activeOAuth = activeOAuthMap.get(region);
  if (activeOAuth) {
    activeOAuth.controller.abort();
    activeOAuthMap.delete(region);
  }
  await clearCodeBuddyCloudAuth(dataDir, region);
}
