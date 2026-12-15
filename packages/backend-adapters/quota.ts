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
import { fetchPhanthyCloudCredits } from "./phanthywork/credits.mjs";
import { WorkBuddyRuntime } from "./workbuddy-client.ts";
import {
  fetchCodeBuddyCloudCredits,
  hasCodeBuddyCloudAuth,
} from "./codebuddy-cloud.ts";
import { sharedTraeServer, verifyTraeBinary } from "./trae-client.ts";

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

export async function readPhanthyCredits(
  { cloud = fetchPhanthyCloudCredits }: { cloud?: () => Promise<unknown> } = {},
) {
  const quota = phanthyCreditQuota(await cloud());
  if (!quota.groups.length)
    throw new BackendError("phanthy_quota_unavailable", "暂时无法读取 PhanthyWork 云端积分。");
  return quota;
}

/** Prefer desktop-free cloud OAuth credits when authorized; fall back to local desktop helper. */
export async function readWorkBuddyCredits(
  factory?: () => Promise<WorkBuddyRuntime>,
) {
  if (!factory && (await hasCodeBuddyCloudAuth())) {
    return workBuddyCreditQuota(await fetchCodeBuddyCloudCredits());
  }
  const runtime = await (factory ?? (() => WorkBuddyRuntime.open(undefined, true)))();
  try {
    return workBuddyCreditQuota(await runtime.accountCredits());
  } finally {
    await runtime.stop();
  }
}

export async function readCodeBuddyIntlCredits() {
  if (!(await hasCodeBuddyCloudAuth(undefined, "intl"))) {
    throw new BackendError(
      "workbuddy_unavailable",
      "请在渠道管理完成 CodeBuddy 国际版网页授权后再查看积分。",
    );
  }
  return workBuddyCreditQuota(
    await fetchCodeBuddyCloudCredits({ region: "intl" }),
  );
}

/** Opt-in v2 desktop credits; legacy CLI quota remains available when credential access is disabled. */
export async function readTraeQuota(host = sharedTraeServer) {
  if (
    process.env.CORTEX_TRAE_CREDITS === "1" ||
    process.env.CORTEX_TRAE_CHECKIN === "1"
  ) {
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
