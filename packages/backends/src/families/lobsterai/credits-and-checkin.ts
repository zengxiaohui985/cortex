import { randomUUID } from "node:crypto";
import type { ChannelQuota, CheckinOutcome } from "@cortex/contracts";
import { getPlatformAdapter } from "@cortex/platform";
import type { LobsterAIAuthContext } from "./auth.ts";

export const LOBSTERAI_ORIGIN = "https://lobsterai-server.youdao.com";

export async function fetchLobsterAIQuota(
  auth: LobsterAIAuthContext,
  appVersion: string,
  fetchImpl: typeof fetch = fetch,
  origin: string = LOBSTERAI_ORIGIN,
): Promise<ChannelQuota> {
  const res = await fetchImpl(`${origin}/api/user/profile-summary`, {
    method: "GET",
    redirect: "error",
    headers: {
      authorization: `Bearer ${auth.accessToken}`,
      accept: "application/json",
      "cache-control": "no-store",
      "x-lobsterai-client-version": appVersion || "0.0.0",
    },
    signal: AbortSignal.timeout(15_000),
  });
  const payload = (await res.json().catch(() => ({}))) as {
    code?: number;
    data?: {
      totalCreditsRemaining?: number | string;
      creditItems?: Array<{
        type?: string;
        label?: string;
        creditsRemaining?: number | string;
        expiresAt?: string;
      }>;
    };
  };
  if (res.status === 401 || payload.code === 51102) {
    return { type: "usage_only", label: "需重新登录", detail: "LobsterAI 登录态已失效" };
  }
  if (!res.ok || payload.code !== 0 || !payload.data) {
    return { type: "usage_only", label: "额度查询失败", detail: `HTTP ${res.status}` };
  }
  const rem = Number(payload.data.totalCreditsRemaining);
  if (!Number.isFinite(rem) || rem < 0) {
    return { type: "usage_only", label: "暂无积分数据", detail: "响应缺少 totalCreditsRemaining" };
  }
  const firstExp = Array.isArray(payload.data.creditItems)
    ? payload.data.creditItems.find((it) => typeof it?.expiresAt === "string" && it.expiresAt.trim())
        ?.expiresAt
    : undefined;

  return {
    type: "points",
    remaining: Math.round(rem * 100) / 100,
    total: null, // Official API does not return a total cap
    used: null,
    unit: "积分",
    ...(firstExp ? { resetText: firstExp } : {}),
  };
}

function readPositiveNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

export async function runLobsterAICheckin(
  auth: LobsterAIAuthContext,
  appVersion: string,
  opts: { day: string; action: "status" | "claim" },
  fetchImpl: typeof fetch = fetch,
  origin: string = LOBSTERAI_ORIGIN,
): Promise<CheckinOutcome> {
  const platform = getPlatformAdapter().lobsterPlatform;
  const headers = {
    authorization: `Bearer ${auth.accessToken}`,
    accept: "application/json",
    "cache-control": "no-store",
    "x-lobsterai-client-version": appVersion || "0.0.0",
  };

  const getSlot = async () => {
    const url =
      `${origin}/api/client-activities/slot?placement=desktop_sidebar` +
      `&clientVersion=${encodeURIComponent(appVersion || "0.0.0")}` +
      `&containerApiVersion=2&platform=${platform}`;
    const res = await fetchImpl(url, { method: "GET", redirect: "error", headers, signal: AbortSignal.timeout(15_000) });
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return { ok: res.ok, status: res.status, json };
  };

  const getContext = async (activityCode: string, configRevision: number) => {
    const url = `${origin}/api/client-activities/${encodeURIComponent(activityCode)}/context?configRevision=${configRevision}`;
    const res = await fetchImpl(url, { method: "GET", redirect: "error", headers, signal: AbortSignal.timeout(15_000) });
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return { ok: res.ok, status: res.status, json };
  };

  const slotRes = await getSlot();
  if (slotRes.status === 401 || slotRes.json.code === 51102) {
    return { status: "failed", final: false, detail: { reason: "login_required" } };
  }
  const slotData = (slotRes.json.data ?? {}) as Record<string, unknown>;
  const act = (slotData.activity ?? {}) as Record<string, unknown>;
  const activityCode = typeof act.activityCode === "string" ? act.activityCode : "";
  const configRevision = Number(act.configRevision ?? slotData.configRevision);
  if (
    !slotRes.ok ||
    slotRes.json.code !== 0 ||
    slotData.slotState !== "available" ||
    act.activityType !== "daily_check_in" ||
    !/^[a-z0-9][a-z0-9_-]{2,63}$/.test(activityCode) ||
    !Number.isSafeInteger(configRevision) ||
    configRevision <= 0
  ) {
    return { status: "unverified", final: false, detail: { reason: "daily_not_offered" } };
  }

  const ctxRes = await getContext(activityCode, configRevision);
  if (ctxRes.status === 401 || ctxRes.json.code === 51102) {
    return { status: "failed", final: false, detail: { reason: "login_required" } };
  }
  if (!ctxRes.ok || ctxRes.json.code !== 0) {
    return { status: "failed", final: false, detail: { httpStatus: ctxRes.status } };
  }
  const ctxData = (ctxRes.json.data ?? {}) as Record<string, unknown>;
  if (ctxData.authenticated === false) {
    return { status: "failed", final: false, detail: { reason: "login_required" } };
  }
  const state = (ctxData.state ?? {}) as Record<string, unknown>;
  const claimedToday = state.claimedToday === true;
  // Official app.asar contract: state.rewardCredits is the daily reward; state.claimedCredits is the cumulative multi-day total.
  const dailyReward = readPositiveNumber(state.rewardCredits);

  if (claimedToday) {
    return {
      status: "claimed",
      final: true,
      ...(dailyReward != null ? { earnedPoints: dailyReward } : {}),
      detail: { verified: true, alreadyClaimed: true },
    };
  }
  if (ctxData.lifecycleState !== "active" || state.completed === true) {
    return { status: "unverified", final: false, detail: { reason: "not_active" } };
  }
  if (opts.action === "status") {
    return {
      status: "available",
      final: false,
      detail: { expectedPoints: dailyReward },
    };
  }

  // Step 3: POST claim — never blind-retry on network error
  let claimRes: Response;
  try {
    claimRes = await fetchImpl(
      `${origin}/api/client-activities/${encodeURIComponent(activityCode)}/actions/check_in`,
      {
        method: "POST",
        redirect: "error",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({
          configRevision,
          idempotencyKey: `daily-check-in-${randomUUID()}`.slice(0, 64),
          payload: {},
        }),
        signal: AbortSignal.timeout(15_000),
      },
    );
  } catch {
    return { status: "unverified", final: false, detail: { reason: "network_pending" } };
  }

  const claimJson = (await claimRes.json().catch(() => ({}))) as Record<string, unknown>;
  const cCode = Number(claimJson.code ?? -1);
  if (claimRes.status === 401 || cCode === 51102) {
    return { status: "failed", final: false, detail: { reason: "login_required" } };
  }
  if (cCode === 51104) {
    // AlreadyClaimed — confirm via /context and use daily rewardCredits (never cumulative claimedCredits)
    const check = await getContext(activityCode, configRevision);
    const chState = ((check.json.data as Record<string, unknown> | undefined)?.state ?? {}) as Record<string, unknown>;
    if (check.ok && chState.claimedToday === true) {
      const earned = readPositiveNumber(chState.rewardCredits) ?? dailyReward;
      return {
        status: "claimed",
        final: true,
        ...(earned != null ? { earnedPoints: earned } : {}),
        detail: { verified: true, alreadyClaimed: true },
      };
    }
    return { status: "unverified", final: false, detail: { reason: "already_claimed_unconfirmed" } };
  }
  if (cCode === 51106) {
    // RevisionMismatch — do NOT auto re-POST
    return { status: "unverified", final: false, detail: { reason: "revision_mismatch" } };
  }
  if (!claimRes.ok || cCode !== 0) {
    return {
      status: "failed",
      final: false,
      detail: { httpStatus: claimRes.status, code: cCode },
    };
  }
  const result = (((claimJson.data as Record<string, unknown> | undefined)?.result ?? {}) as Record<string, unknown>);
  const granted = Number(result.creditsGranted ?? 0);

  // Confirm claim by re-GETting /context
  const confirm = await getContext(activityCode, configRevision);
  const confState = ((confirm.json.data as Record<string, unknown> | undefined)?.state ?? {}) as Record<string, unknown>;
  if (confirm.ok && confState.claimedToday === true) {
    return {
      status: "claimed",
      final: true,
      ...(granted > 0 ? { earnedPoints: granted } : {}),
      detail: { verified: true },
    };
  }
  return {
    status: "unverified",
    final: false,
    ...(granted > 0 ? { earnedPoints: granted } : {}),
    detail: { reason: "claim_unconfirmed" },
  };
}
