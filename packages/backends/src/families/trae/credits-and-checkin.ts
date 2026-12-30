import type { ChannelQuota, CheckinOutcome } from "@cortex/contracts";
import type { TraeAuthManager, TraeAuthSession } from "./auth.ts";

interface TraePackItem {
  display_desc?: string;
  expire_time?: number;
  entitlement_base_info?: {
    end_time?: number;
    quota?: { credits_limit?: number };
  };
  usage?: { credits_amount?: number };
}

export async function fetchTraeCredits(
  authMgr: TraeAuthManager,
  fetchImpl: typeof fetch = fetch,
): Promise<ChannelQuota> {
  const sess = await authMgr.getValidSession();
  if (!sess) {
    return { type: "usage_only", label: "未登录", detail: "请先登录 Trae CN 桌面端" };
  }

  const doCall = (s: TraeAuthSession) =>
    fetchImpl(`${s.product.accountHost}/trae/api/v2/pay/ide_user_ent_usage`, {
      method: "POST",
      redirect: "error",
      headers: {
        "content-type": "application/json",
        authorization: `Cloud-IDE-JWT ${s.jwt}`,
      },
      body: JSON.stringify({
        require_usage: true,
        req_source: s.product.solo ? 2 : 1,
      }),
      signal: AbortSignal.timeout(10_000),
    });

  let res = await doCall(sess);
  if (res.status === 401) {
    const refreshed = await authMgr.getValidSession({ forceRefresh: true });
    if (refreshed && refreshed.jwt !== sess.jwt) res = await doCall(refreshed);
  }
  if (!res.ok) {
    return { type: "usage_only", label: "额度查询失败", detail: `HTTP ${res.status}` };
  }
  const raw = (await res.json()) as {
    code?: number;
    total_balance?: number;
    balance_summary?: unknown[];
    user_entitlement_pack_list?: TraePackItem[];
  };
  if (raw.code !== undefined && raw.code !== 0) {
    return { type: "usage_only", label: "额度异常", detail: `code ${raw.code}` };
  }
  const balance = Number(raw.total_balance);
  if (!Number.isFinite(balance)) {
    return { type: "usage_only", label: "暂无额度数据", detail: "响应缺少 total_balance" };
  }

  const packs = Array.isArray(raw.user_entitlement_pack_list)
    ? raw.user_entitlement_pack_list
    : [];
  let hasUnbounded = false;
  let totalSum = 0;
  let usedSum = 0;
  let hasPack = false;
  let earliestExpSec: number | null = null;

  for (const p of packs) {
    const limit = Number(p.entitlement_base_info?.quota?.credits_limit ?? 0);
    if (limit === -1) {
      hasUnbounded = true;
      continue;
    }
    if (limit > 0) {
      hasPack = true;
      totalSum += limit;
      usedSum += Number(p.usage?.credits_amount ?? 0);
      const exp = Number(p.expire_time ?? p.entitlement_base_info?.end_time ?? 0);
      if (exp > 0 && (earliestExpSec === null || exp < earliestExpSec)) {
        earliestExpSec = exp;
      }
    }
  }

  const resetText = earliestExpSec
    ? `${new Date(earliestExpSec * 1000).toLocaleDateString("zh-CN")} 到期`
    : undefined;

  return {
    type: "points",
    remaining: Math.round(balance * 100) / 100,
    total: hasPack && !hasUnbounded ? Math.round(totalSum * 100) / 100 : null,
    used: hasPack && !hasUnbounded ? Math.round(usedSum * 100) / 100 : null,
    unit: "积分",
    ...(resetText ? { resetText } : {}),
  };
}

export async function runTraeCheckin(
  authMgr: TraeAuthManager,
  opts: { day: string; action: "status" | "claim" },
  fetchImpl: typeof fetch = fetch,
): Promise<CheckinOutcome> {
  const sess = await authMgr.getValidSession();
  if (!sess) {
    return { status: "failed", final: false, detail: { reason: "login_required" } };
  }
  if (!sess.deviceId) {
    return { status: "failed", final: false, detail: { reason: "device_id_missing" } };
  }

  const post = async (endpoint: "status" | "claim", s: TraeAuthSession) => {
    const res = await fetchImpl(`${s.product.accountHost}/trae/api/v2/ug/checkin_credits/${endpoint}`, {
      method: "POST",
      redirect: "error",
      headers: {
        "content-type": "application/json",
        authorization: `Cloud-IDE-JWT ${s.jwt}`,
        "x-device-id": s.deviceId,
      },
      body: JSON.stringify({ req_source: s.product.solo ? 2 : 1 }),
      signal: AbortSignal.timeout(10_000),
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return { ok: res.ok, status: res.status, json };
  };

  let curSess = sess;
  let statusRes = await post("status", curSess);
  if (statusRes.status === 401) {
    const ref = await authMgr.getValidSession({ forceRefresh: true });
    if (ref && ref.jwt !== curSess.jwt) {
      curSess = ref;
      statusRes = await post("status", curSess);
    }
  }
  if (!statusRes.ok) {
    return { status: "failed", final: false, detail: { httpStatus: statusRes.status } };
  }
  const sData = ((statusRes.json.data as Record<string, unknown> | undefined) ?? statusRes.json);
  if (sData.checked_in === true) {
    return {
      status: "claimed",
      final: true,
      earnedPoints: typeof sData.credits === "number" ? sData.credits : undefined,
      detail: { verified: true, alreadyClaimed: true },
    };
  }
  if (sData.enable !== true) {
    return { status: "unverified", final: false, detail: { reason: "checkin_disabled" } };
  }
  if (opts.action === "status") {
    return {
      status: "available",
      final: false,
      detail: { expectedPoints: typeof sData.credits === "number" ? sData.credits : null },
    };
  }

  const claimRes = await post("claim", curSess);
  const claimCode = claimRes.json.code;
  if (!claimRes.ok || (claimCode !== undefined && claimCode !== 0)) {
    return {
      status: "failed",
      final: false,
      detail: { httpStatus: claimRes.status, code: claimCode },
    };
  }
  const cData = (claimRes.json.data as Record<string, unknown> | undefined) ?? claimRes.json;
  const earned = typeof cData.credits === "number" ? cData.credits : undefined;

  // Confirm after claim by re-querying /status
  const afterRes = await post("status", curSess);
  const aData = (afterRes.json.data as Record<string, unknown> | undefined) ?? afterRes.json;
  if (afterRes.ok && aData.checked_in === true) {
    return {
      status: "claimed",
      final: true,
      earnedPoints: earned,
      detail: { verified: true },
    };
  }
  return {
    status: "unverified",
    final: false,
    earnedPoints: earned,
    detail: { reason: "claim_unconfirmed" },
  };
}
