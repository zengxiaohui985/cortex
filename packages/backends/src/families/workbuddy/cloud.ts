import { randomUUID } from "node:crypto";
import type { ChannelQuota, CheckinOutcome, SecretStore } from "@cortex/contracts";

export type CodeBuddyRegion = "cn" | "intl";

const CODEBUDDY_UA = "CodeBuddyIDE/1.106.1";

function regionConfig(region: CodeBuddyRegion) {
  return region === "intl"
    ? {
        base: "https://www.workbuddy.ai",
        domain: "www.workbuddy.ai",
        secretKey: "workbuddy-intl:cloud-oauth",
      }
    : {
        base: "https://copilot.tencent.com",
        domain: "copilot.tencent.com",
        secretKey: "workbuddy-cn:cloud-oauth",
      };
}

export interface CodeBuddyCloudAuth {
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
}

export interface CodeBuddyOAuthPublicStatus {
  authorized: boolean;
  expired: boolean;
  pending: boolean;
  nickname: string | null;
  expiresAt: string | null;
  authUrl: string | null;
  error: string | null;
}

interface PendingOAuth {
  state: string;
  authUrl: string;
  controller: AbortController;
  error: string | null;
  startedAt: number;
}

const activeOAuthMap = new Map<CodeBuddyRegion, PendingOAuth>();

export function buildCodeBuddyHeaders(
  auth?: Pick<CodeBuddyCloudAuth, "accessToken" | "userId" | "enterpriseId" | "tenantId">,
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
  if (auth?.accessToken) headers.Authorization = `Bearer ${auth.accessToken}`;
  if (auth?.userId) headers["X-User-Id"] = auth.userId;
  if (auth?.enterpriseId) headers["X-Enterprise-Id"] = auth.enterpriseId;
  if (auth?.tenantId) headers["X-Tenant-Id"] = auth.tenantId;
  return headers;
}

function numOrNull(v: unknown): number | null {
  const n = typeof v === "string" && /^\d+(?:\.\d+)?$/.test(v) ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : null;
}

async function loadCloudAuth(
  secrets: SecretStore | undefined,
  region: CodeBuddyRegion,
): Promise<CodeBuddyCloudAuth | null> {
  if (!secrets) return null;
  const { secretKey } = regionConfig(region);
  const raw = await secrets.get(secretKey).catch(() => null);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<CodeBuddyCloudAuth>;
    if (!parsed || typeof parsed.accessToken !== "string" || !parsed.accessToken) return null;
    if (typeof parsed.userId !== "string" || !parsed.userId) return null;
    return parsed as CodeBuddyCloudAuth;
  } catch {
    return null;
  }
}

async function saveCloudAuth(
  secrets: SecretStore,
  region: CodeBuddyRegion,
  auth: CodeBuddyCloudAuth,
): Promise<void> {
  const { secretKey } = regionConfig(region);
  await secrets.set(secretKey, JSON.stringify(auth));
}

async function fetchJsonSafe(
  url: string,
  init: RequestInit,
  fetchImpl: typeof fetch = fetch,
): Promise<{ status: number; json: Record<string, unknown> | null }> {
  const res = await fetchImpl(url, {
    redirect: "error",
    credentials: "omit",
    ...init,
  });
  const ct = (res.headers.get("content-type") || "").toLowerCase();
  const text = await res.text();
  const trimmed = text.trimStart();
  const isHtml =
    ct.includes("text/html") || trimmed.startsWith("<!") || trimmed.startsWith("<html");
  if (res.status === 401 || res.status === 403 || isHtml) {
    throw new Error("login_required");
  }
  if (res.status === 429) {
    throw new Error("rate_limited");
  }
  if (res.status >= 500) {
    throw new Error(`server_error_${res.status}`);
  }
  try {
    return { status: res.status, json: JSON.parse(text) as Record<string, unknown> };
  } catch {
    return { status: res.status, json: null };
  }
}

export function cancelCodeBuddyOAuth(region?: CodeBuddyRegion): void {
  const keys = region ? [region] : (["cn", "intl"] as const);
  for (const r of keys) {
    const prev = activeOAuthMap.get(r);
    if (prev) {
      prev.controller.abort();
      activeOAuthMap.delete(r);
    }
  }
}

export async function startCodeBuddyOAuth(opts: {
  secrets: SecretStore;
  region?: CodeBuddyRegion;
  fetchImpl?: typeof fetch;
  originOverride?: string;
  onAuthorized?: () => void;
}): Promise<{ authUrl: string; state: string }> {
  const region = opts.region ?? "cn";
  const base = (opts.originOverride ?? regionConfig(region).base).replace(/\/+$/, "");
  const fetchImpl = opts.fetchImpl ?? fetch;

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
      signal: AbortSignal.timeout(15_000),
    },
    fetchImpl,
  );
  const data = (json?.data && typeof json.data === "object"
    ? json.data
    : {}) as Record<string, unknown>;
  if (Number(json?.code) !== 0 || typeof data.state !== "string" || typeof data.authUrl !== "string") {
    throw new Error("codebuddy_oauth_state_failed");
  }
  const state = data.state;
  const parsedUrl = new URL(data.authUrl);
  if (
    parsedUrl.protocol !== "https:" &&
    !(opts.originOverride && parsedUrl.protocol === "http:")
  ) {
    throw new Error("codebuddy_oauth_invalid_scheme");
  }
  parsedUrl.searchParams.set("version", "1.106.1");
  parsedUrl.searchParams.set("loginSessionId", randomUUID());
  const authUrl = parsedUrl.toString();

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
      let tokenData: Record<string, unknown> | null = null;
      while (!controller.signal.aborted && Date.now() < deadline) {
        try {
          const poll = await fetchJsonSafe(
            `${base}/v2/plugin/auth/token?state=${encodeURIComponent(state)}`,
            {
              method: "GET",
              headers: buildCodeBuddyHeaders(undefined, region),
              signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]),
            },
            fetchImpl,
          );
          const code = Number(poll.json?.code ?? -1);
          if (code === 0 && poll.json?.data && typeof poll.json.data === "object") {
            tokenData = poll.json.data as Record<string, unknown>;
            break;
          }
          if (code && code !== 11217) {
            pending.error = `auth_poll_code_${code}`;
            return;
          }
        } catch (err) {
          if (controller.signal.aborted) return;
          if (err instanceof Error && err.message === "login_required") {
            pending.error = "auth_rejected";
            return;
          }
        }
        await new Promise<void>((resolve) => {
          const onAbort = () => {
            clearTimeout(t);
            resolve();
          };
          const t = setTimeout(() => {
            controller.signal.removeEventListener("abort", onAbort);
            resolve();
          }, 2_000);
          t.unref?.();
          if (controller.signal.aborted) {
            onAbort();
            return;
          }
          controller.signal.addEventListener("abort", onAbort, { once: true });
        });
      }
      if (controller.signal.aborted) return;
      if (!tokenData) {
        pending.error = "auth_timeout";
        return;
      }

      const accessToken = String(
        tokenData.accessToken ?? tokenData.access_token ?? tokenData.token ?? "",
      ).trim();
      if (!accessToken) {
        pending.error = "missing_access_token";
        return;
      }
      const accRes = await fetchJsonSafe(
        `${base}/v2/plugin/login/account?state=${encodeURIComponent(state)}`,
        {
          method: "GET",
          headers: buildCodeBuddyHeaders({ accessToken, userId: "" }, region),
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]),
        },
        fetchImpl,
      );
      const acc = (accRes.json?.data && typeof accRes.json.data === "object"
        ? accRes.json.data
        : {}) as Record<string, unknown>;
      const userId = String(acc.uid ?? acc.userId ?? acc.user_id ?? tokenData.userId ?? "").trim();
      if (!userId) {
        pending.error = "missing_user_id";
        return;
      }
      const now = Date.now();
      const expiresIn = Number(tokenData.expiresIn ?? tokenData.expires_in ?? 0);
      const refreshExpiresIn = Number(
        tokenData.refreshExpiresIn ?? tokenData.refresh_expires_in ?? 0,
      );
      await saveCloudAuth(opts.secrets, region, {
        version: 1,
        accessToken,
        ...(typeof tokenData.refreshToken === "string" && tokenData.refreshToken
          ? { refreshToken: tokenData.refreshToken }
          : {}),
        expiresAt: expiresIn > 0 ? now + expiresIn * 1000 : now + 28 * 86400_000,
        ...(refreshExpiresIn > 0 ? { refreshExpiresAt: now + refreshExpiresIn * 1000 } : {}),
        userId,
        ...(typeof acc.enterpriseId === "string" && acc.enterpriseId
          ? { enterpriseId: acc.enterpriseId }
          : typeof acc.enterprise_id === "string" && acc.enterprise_id
            ? { enterpriseId: acc.enterprise_id }
            : {}),
        ...(typeof acc.tenantId === "string" && acc.tenantId
          ? { tenantId: acc.tenantId }
          : typeof acc.tenant_id === "string" && acc.tenant_id
            ? { tenantId: acc.tenant_id }
            : {}),
        ...(typeof acc.nickname === "string" && acc.nickname ? { nickname: acc.nickname } : {}),
        ...(typeof acc.uin === "string" && acc.uin ? { uin: acc.uin } : {}),
        ...(typeof tokenData.domain === "string" && tokenData.domain
          ? { domain: tokenData.domain }
          : {}),
        updatedAt: new Date(now).toISOString(),
      });
      if (activeOAuthMap.get(region) === pending) activeOAuthMap.delete(region);
      opts.onAuthorized?.();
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
  secrets: SecretStore | undefined,
  region: CodeBuddyRegion = "cn",
): Promise<CodeBuddyOAuthPublicStatus> {
  const auth = await loadCloudAuth(secrets, region);
  const expired = Boolean(auth && auth.expiresAt && Date.now() >= auth.expiresAt);
  const active = activeOAuthMap.get(region) ?? null;
  const pending = Boolean(
    active &&
      !active.controller.signal.aborted &&
      !active.error &&
      Date.now() - active.startedAt < 180_000,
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
    authUrl: pending ? active!.authUrl : null,
    error: active?.error ?? null,
  };
}

export async function revokeCodeBuddyOAuth(
  secrets: SecretStore | undefined,
  region: CodeBuddyRegion = "cn",
): Promise<void> {
  const active = activeOAuthMap.get(region);
  if (active) {
    active.controller.abort();
    activeOAuthMap.delete(region);
  }
  if (secrets) {
    await secrets.delete(regionConfig(region).secretKey).catch(() => {});
  }
}

export function parseCodeBuddyUserResource(
  payload: Record<string, unknown>,
  now = Date.now(),
): ChannelQuota {
  const data = payload.data as { Response?: { Data?: { Accounts?: unknown[] } } } | undefined;
  const accounts = data?.Response?.Data?.Accounts;
  if (Number(payload.code) !== 0 || !Array.isArray(accounts)) {
    return { type: "usage_only", label: "暂无积分数据", detail: "响应缺少 Accounts" };
  }
  let left = 0;
  let total = 0;
  let used = 0;
  let earliestActiveEnd: number | null = null;
  let latestEnd: number | null = null;
  for (const raw of accounts) {
    if (!raw || typeof raw !== "object") continue;
    const acc = raw as Record<string, unknown>;
    const size = Number(acc.CycleCapacitySizePrecise ?? acc.CycleCapacitySize ?? 0);
    const remain = Number(acc.CycleCapacityRemainPrecise ?? acc.CycleCapacityRemain ?? 0);
    const consumed = Number(acc.CycleCapacityUsedPrecise ?? acc.CycleCapacityUsed ?? 0);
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
      if (latestEnd === null || endMs > latestEnd) latestEnd = endMs;
      if (
        acc.Status === 0 &&
        endMs > now &&
        (earliestActiveEnd === null || endMs < earliestActiveEnd)
      ) {
        earliestActiveEnd = endMs;
      }
    }
  }
  const resetMs = earliestActiveEnd ?? latestEnd;
  return {
    type: "points",
    remaining: Math.round(left * 100) / 100,
    total: total > 0 ? Math.round(total * 100) / 100 : null,
    used: Math.round(used * 100) / 100,
    unit: "积分",
    ...(resetMs ? { resetText: `${new Date(resetMs).toLocaleDateString("zh-CN")} 重置` } : {}),
  };
}

export async function fetchCodeBuddyCloudQuota(
  secrets: SecretStore | undefined,
  region: CodeBuddyRegion = "cn",
  fetchImpl: typeof fetch = fetch,
  originOverride?: string,
): Promise<ChannelQuota> {
  const auth = await loadCloudAuth(secrets, region);
  if (!auth || (auth.expiresAt && Date.now() >= auth.expiresAt)) {
    return { type: "usage_only", label: "未授权", detail: "请在渠道配置中点击云端授权登录" };
  }
  const base = (originOverride ?? regionConfig(region).base).replace(/\/+$/, "");
  try {
    const { json } = await fetchJsonSafe(
      `${base}/v2/billing/meter/get-user-resource`,
      {
        method: "POST",
        headers: buildCodeBuddyHeaders(auth, region),
        body: "{}",
        signal: AbortSignal.timeout(15_000),
      },
      fetchImpl,
    );
    if (!json) {
      return { type: "usage_only", label: "额度查询失败", detail: "响应非 JSON" };
    }
    const code = Number(json.code ?? -1);
    if (code === 401 || code === 10004 || code === 10005) {
      return { type: "usage_only", label: "未授权", detail: "云端登录态已失效，请重新授权" };
    }
    return parseCodeBuddyUserResource(json);
  } catch (err) {
    if (err instanceof Error && err.message === "login_required") {
      return { type: "usage_only", label: "未授权", detail: "请在渠道配置中重新授权登录" };
    }
    return {
      type: "usage_only",
      label: "额度查询失败",
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function runCodeBuddyCloudCheckin(
  secrets: SecretStore | undefined,
  region: CodeBuddyRegion,
  opts: { day: string; action: "status" | "claim" },
  fetchImpl: typeof fetch = fetch,
  originOverride?: string,
): Promise<CheckinOutcome> {
  const auth = await loadCloudAuth(secrets, region);
  if (!auth || (auth.expiresAt && Date.now() >= auth.expiresAt)) {
    return { status: "failed", final: false, detail: { reason: "login_required" } };
  }
  const base = (originOverride ?? regionConfig(region).base).replace(/\/+$/, "");
  const headers = buildCodeBuddyHeaders(auth, region);

  try {
    const statusRes = await fetchJsonSafe(
      `${base}/v2/billing/meter/checkin-activity-status`,
      {
        method: "POST",
        headers,
        body: "{}",
        signal: AbortSignal.timeout(15_000),
      },
      fetchImpl,
    );
    const sJson = statusRes.json;
    if (!sJson) {
      return { status: "failed", final: false, detail: { reason: "invalid_response" } };
    }
    const sCode = Number(sJson.code ?? -1);
    if (sCode === 401 || sCode === 10004 || sCode === 10005) {
      return { status: "failed", final: false, detail: { reason: "login_required" } };
    }
    if (sCode === 1002 || sCode === 1003) {
      return { status: "unverified", final: false, detail: { reason: "daily_not_offered" } };
    }
    const sData = (sJson.data && typeof sJson.data === "object"
      ? sJson.data
      : {}) as Record<string, unknown>;
    if (sCode === 10001 || sCode === 1001) {
      const earned = numOrNull(sData.today_credit ?? sData.daily_credit);
      return {
        status: "claimed",
        final: true,
        ...(earned != null ? { earnedPoints: earned } : {}),
        detail: { verified: true, alreadyClaimed: true },
      };
    }
    if (sCode !== 0) {
      return { status: "failed", final: false, detail: { code: sCode } };
    }
    if (sData.active === false) {
      return { status: "unverified", final: false, detail: { reason: "daily_not_offered" } };
    }
    const expectedPoints = numOrNull(sData.daily_credit ?? sData.today_credit);
    if (sData.today_checked_in === true) {
      const earned = numOrNull(sData.today_credit ?? sData.daily_credit);
      return {
        status: "claimed",
        final: true,
        ...(earned != null ? { earnedPoints: earned } : {}),
        detail: { verified: true, alreadyClaimed: true },
      };
    }
    if (opts.action === "status") {
      return { status: "available", final: false, detail: { expectedPoints } };
    }

    const claimRes = await fetchJsonSafe(
      `${base}/v2/billing/meter/daily-checkin`,
      {
        method: "POST",
        headers,
        body: "{}",
        signal: AbortSignal.timeout(15_000),
      },
      fetchImpl,
    );
    const cJson = claimRes.json;
    if (!cJson) {
      return { status: "unverified", final: false, detail: { reason: "invalid_response" } };
    }
    const cCode = Number(cJson.code ?? -1);
    if (cCode === 0 || cCode === 10001 || cCode === 1001) {
      const cData = (cJson.data && typeof cJson.data === "object"
        ? cJson.data
        : {}) as Record<string, unknown>;
      const earned = numOrNull(cData.credit ?? cData.today_credit) ?? expectedPoints;
      return {
        status: "claimed",
        final: true,
        ...(earned != null ? { earnedPoints: earned } : {}),
        detail: { verified: true },
      };
    }
    if (cCode === 1002 || cCode === 1003) {
      return { status: "unverified", final: false, detail: { reason: "daily_not_offered" } };
    }
    if (cCode === 401 || cCode === 10004 || cCode === 10005) {
      return { status: "failed", final: false, detail: { reason: "login_required" } };
    }
    return { status: "failed", final: false, detail: { code: cCode } };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return { status: "failed", final: false, detail: { reason } };
  }
}
