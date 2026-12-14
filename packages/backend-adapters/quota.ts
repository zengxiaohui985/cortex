import { miniMaxClient } from "./minimax-client.ts";
import { lobsterAIClient } from "./lobsterai-client.ts";
import { miniMaxCreditQuota, lobsterAICreditQuota } from "../core/quota.ts";
import { qoderClient } from "./qoder-client.ts";
import { qoderCreditQuota, traeCreditQuota } from "../core/quota.ts";
import { readTraeDesktopCredits } from "./trae-credits.ts";
import { CodexRpc } from "./codex.ts";
import { readAntigravityCliQuota } from "./antigravity.ts";
import { BackendError } from "./error.ts";
import {
  codexQuota,
  phanthyCreditQuota,
  workBuddyCreditQuota,
} from "../core/quota.ts";
import {
  discoverDesktopGateway,
  validateGatewayUrl,
} from "./phanthywork/gateway.mjs";
import { fetchPhanthyCloudCredits } from "./phanthywork/credits.mjs";
import { WorkBuddyRuntime } from "./workbuddy-client.ts";
import { sharedTraeServer, verifyTraeBinary } from "./trae-client.ts";
import { resourceLimits } from "../core/resource-limits.ts";

/** Dedicated read-only connection; never creates a thread or starts a model turn. */
export async function readCodexQuota(factory = () => new CodexRpc()) {
  const client = factory();
  const timer = setTimeout(
    () =>
      client.close(new BackendError("quota_timeout", "Quota query timed out")),
    12000,
  );
  timer.unref?.();
  try {
    await client.initialize();
    return codexQuota(
      await client.request("account/rateLimits/read", {}, 10000),
    );
  } finally {
    clearTimeout(timer);
    await client.shutdown();
  }
}
export async function readAntigravityQuota() {
  return readAntigravityCliQuota();
}

/** Read-only desktop wallet query; the official client owns authentication. */
async function readPhanthyDesktopCredits(
  io: { discover?: () => Promise<any>; fetch?: typeof fetch } = {},
) {
  const gateway = await (io.discover ?? discoverDesktopGateway)();
  if (
    gateway?.source !== "desktop-process" ||
    !Number.isSafeInteger(gateway.pid) ||
    gateway.pid <= 0 ||
    !Number.isInteger(gateway.controlPort) ||
    gateway.controlPort < 1 ||
    gateway.controlPort > 65535 ||
    Number(new URL(validateGatewayUrl(gateway.baseURL)).port) ===
      gateway.controlPort
  )
    throw new BackendError(
      "phanthy_quota_unavailable",
      "未发现已验证的 PhanthyWork 官方管理接口。",
    );
  const response = await (io.fetch ?? fetch)(
    `http://127.0.0.1:${gateway.controlPort}/api/credits-usage`,
    {
      method: "GET",
      redirect: "error",
      credentials: "omit",
      signal: AbortSignal.timeout(15000),
    },
  );
  if (!response.ok) {
    await response.body?.cancel();
    throw new BackendError(
      "phanthy_quota_unavailable",
      "PhanthyWork 积分接口暂时不可用。",
    );
  }
  const reader = response.body?.getReader();
  if (!reader)
    throw new BackendError(
      "phanthy_quota_unavailable",
      "PhanthyWork 未返回积分数据。",
    );
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > resourceLimits.upstreamBytes)
        throw new BackendError(
          "upstream_too_large",
          "积分数据超过本机内存保护上限。",
        );
      chunks.push(value);
    }
    const value = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)),
    );
    if (value?.available !== true)
      throw new BackendError(
        "phanthy_quota_unavailable",
        "请确认 PhanthyWork 已登录。",
      );
    return phanthyCreditQuota(value);
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** Prefer direct read-only cloud credits query without launching desktop; fall back to desktop sidecar if running. */
export async function readPhanthyCredits(
  io: {
    discover?: () => Promise<any>;
    fetch?: typeof fetch;
    cloud?: () => Promise<any>;
  } = {},
) {
  if (io.discover) {
    return readPhanthyDesktopCredits(io);
  }
  try {
    const value = await (io.cloud ?? (() => fetchPhanthyCloudCredits({ fetchImpl: io.fetch })))();
    if (value?.available === true) {
      const quota = phanthyCreditQuota(value);
      if (quota.groups.length > 0) return quota;
    }
  } catch {
    // Fall back to a running desktop sidecar if local OAuth credentials are missing or expired.
  }
  return readPhanthyDesktopCredits(io);
}

/** No ACP session/prompt is created; the helper exposes only a whitelisted balance. */
export async function readWorkBuddyCredits(
  factory = () => WorkBuddyRuntime.open(undefined, true),
) {
  const runtime = await factory();
  try {
    return workBuddyCreditQuota(await runtime.accountCredits());
  } finally {
    await runtime.stop();
  }
}

/** Opt-in v2 desktop credits; legacy CLI quota remains available when credential access is disabled. */
export async function readTraeQuota(host = sharedTraeServer) {
  if (process.env.CORTEX_TRAE_CREDITS === "1") {
    return traeCreditQuota(await readTraeDesktopCredits());
  }
  await verifyTraeBinary();
  const client = await host.ensureClient();
  try {
    const usageResp = await client.request(
      "model/internalUsage/read",
      {},
      8000,
    );
    const windows: any[] = [];
    const u = usageResp?.usage;
    if (u && typeof u.usage_percent === "number") {
      windows.push({
        id: "weekly",
        label: "每周基础额度",
        windowMinutes: 10080,
        remainingPercent: Math.max(0, Math.min(100, 100 - u.usage_percent)),
        remainingAmount:
          typeof u.quota_remaining === "number" ? u.quota_remaining : null,
        resetsAt:
          typeof u.reset_time === "number" && u.reset_time > 0
            ? new Date(u.reset_time * 1000).toISOString()
            : null,
        disabled: !!u.is_depleted,
      });
    }
    if (Array.isArray(usageResp?.dailyUsage)) {
      for (const d of usageResp.dailyUsage) {
        if (!d || typeof d.usagePercent !== "number") continue;
        windows.push({
          id: String(d.quotaKey || "daily"),
          label: String(d.quotaKey || "每日额度"),
          windowMinutes: 1440,
          remainingPercent: Math.max(0, Math.min(100, 100 - d.usagePercent)),
          remainingAmount: Number.isFinite(Number(d.quotaRemaining))
            ? Number(d.quotaRemaining)
            : null,
          resetsAt:
            typeof d.resetTime === "number" && d.resetTime > 0
              ? new Date(d.resetTime * 1000).toISOString()
              : null,
          disabled: !!d.isDepleted,
        });
      }
    }
    if (windows.length) {
      return {
        groups: [
          {
            id: "trae",
            name: "Trae",
            plan: null,
            windows,
          },
        ],
      };
    }
  } catch {
    // Older CLI versions may not expose quota; fall through to a login check.
  }
  const info = await client.request("account/read", {}, 8000);
  if (info?.account?.type !== "trae") {
    throw new Error("Trae account is not signed in");
  }
  return { groups: [] };
}

/** Quota lookup creates no user prompt and never starts inference. */
export async function readQoderQuota(client = qoderClient) {
  return qoderCreditQuota(await client.usageInfo());
}

/** Official CLI runtime performs authentication; no credential files are decoded by Cortex. */
export async function readMiniMaxQuota(client = miniMaxClient) {
  return miniMaxCreditQuota(await client.inspect(true));
}

/** Isolated read-only helper queries cloud profile summary without exposing tokens. */
export async function readLobsterAIQuota(client = lobsterAIClient) {
  return lobsterAICreditQuota(await client.credits(true));
}
