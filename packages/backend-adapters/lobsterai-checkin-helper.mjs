import { createHmac, randomUUID } from "node:crypto";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { desktopDataRoot } from "./desktop-layout.mjs";
import { readOwnedPrivateFile } from "./local-client-files.mjs";
import { readLobsterAIAccessToken } from "./lobsterai-inspect-helper.mjs";

const LOBSTERAI_API_ORIGIN = "https://lobsterai-server.youdao.com";
const ACTIVITY_CODE_RE = /^[a-z0-9][a-z0-9_-]{2,63}$/;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._:-]{1,64}$/;

const todayBeijing = (now = Date.now) =>
  new Date(now() + 8 * 3600000).toISOString().slice(0, 10);

function isRecord(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function nonNegativePoints(v) {
  if (typeof v === "string" && /^\d+(?:\.\d+)?$/.test(v.trim())) {
    v = Number(v.trim());
  }
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
}

function positiveInt(v) {
  return typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : null;
}

/**
 * Derive a stable, salt-scoped account hash from a stable JWT subject claim
 * (never hashing the raw rotating accessToken as a permanent account ID).
 */
export function deriveLobsterAIAccountHash(accessToken, salt) {
  let subject = null;
  if (typeof accessToken === "string") {
    const parts = accessToken.split(".");
    if (parts.length >= 2 && parts[1]) {
      try {
        const payload = JSON.parse(
          Buffer.from(parts[1], "base64url").toString("utf8"),
        );
        if (isRecord(payload)) {
          for (const key of [
            "sub",
            "userId",
            "user_id",
            "uid",
            "accountId",
            "account_id",
            "openId",
            "open_id",
            "id",
          ]) {
            const val = payload[key];
            if (
              (typeof val === "string" && val.trim()) ||
              (typeof val === "number" && Number.isSafeInteger(val))
            ) {
              subject = String(val).trim();
              break;
            }
          }
        }
      } catch {
        // Non-JWT or unparseable payload: fall through to stable fallback.
      }
    }
  }
  return createHmac("sha256", String(salt || ""))
    .update(`lobsterai:${subject ?? "default"}`)
    .digest("hex");
}

function makeIdempotencyKey() {
  const key = `daily-check-in-${randomUUID()}`.slice(0, 64);
  if (!IDEMPOTENCY_KEY_RE.test(key)) {
    throw new Error("invalid_idempotency_key");
  }
  return key;
}

async function apiRequest(url, options, fetchImpl = fetch) {
  const parsed = new URL(url);
  if (parsed.origin !== LOBSTERAI_API_ORIGIN) {
    throw new Error("lobsterai_disallowed_origin");
  }
  const response = await fetchImpl(url, {
    ...options,
    redirect: "error",
    credentials: "omit",
    cache: "no-store",
    signal: AbortSignal.timeout(15000),
  });
  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  return { ok: response.ok, status: response.status, payload };
}

function mapHttpOrBusinessError(res, account, day, activity = "daily") {
  if (res.status === 401 || res.payload?.code === 51102) {
    return {
      account,
      day,
      activity,
      status: "login_required",
      expectedPoints: null,
      failureCode: "login_required",
    };
  }
  if (res.status === 429) {
    return {
      account,
      day,
      activity,
      status: "failed",
      expectedPoints: null,
      failureCode: "rate_limited",
    };
  }
  if (res.status >= 500) {
    return {
      account,
      day,
      activity,
      status: "failed",
      expectedPoints: null,
      failureCode: "official_server_error",
    };
  }
  const code = res.payload?.code;
  if (code === 51100 || code === 51101 || code === 51103 || code === 51105) {
    return {
      account,
      day,
      activity,
      status: "unavailable",
      expectedPoints: null,
      failureCode: "daily_not_offered",
    };
  }
  return null;
}

async function fetchSlot(headers, appVersion, platform, fetchImpl) {
  const plat = platform === "win32" ? "win32" : "darwin";
  const url = `${LOBSTERAI_API_ORIGIN}/api/client-activities/slot?placement=desktop_sidebar&clientVersion=${encodeURIComponent(
    appVersion,
  )}&containerApiVersion=2&platform=${encodeURIComponent(plat)}`;
  return apiRequest(url, { method: "GET", headers }, fetchImpl);
}

function validateSlot(res) {
  if (!res.ok || !isRecord(res.payload) || res.payload.code !== 0) return null;
  const data = res.payload.data;
  if (!isRecord(data) || data.slotState !== "available") return null;
  const activity = data.activity;
  if (!isRecord(activity)) return null;
  const activityCode =
    typeof activity.activityCode === "string" ? activity.activityCode : "";
  const configRevision = positiveInt(activity.configRevision);
  const placement = activity.placement ?? data.placement;
  if (
    activity.activityType !== "daily_check_in" ||
    placement !== "desktop_sidebar" ||
    activity.templateKey !== "native_daily_check_in_v1" ||
    !ACTIVITY_CODE_RE.test(activityCode) ||
    !configRevision
  ) {
    return null;
  }
  return { activityCode, configRevision };
}

async function fetchContext(headers, activityCode, configRevision, fetchImpl) {
  const url = `${LOBSTERAI_API_ORIGIN}/api/client-activities/${encodeURIComponent(
    activityCode,
  )}/context?configRevision=${configRevision}`;
  return apiRequest(url, { method: "GET", headers }, fetchImpl);
}

function hasCheckInAction(actions) {
  if (!Array.isArray(actions)) return true;
  return actions.some(
    (a) =>
      a === "check_in" ||
      (isRecord(a) && (a.actionId === "check_in" || a.id === "check_in")),
  );
}

function parseContext(res, expectedCode, expectedRevision) {
  if (!res.ok || !isRecord(res.payload) || res.payload.code !== 0) return null;
  const data = res.payload.data;
  if (!isRecord(data)) return null;
  const returnedCode =
    typeof data.activityCode === "string"
      ? data.activityCode
      : typeof data.activity?.activityCode === "string"
        ? data.activity.activityCode
        : null;
  const returnedRevision =
    positiveInt(data.configRevision) ??
    positiveInt(data.activity?.configRevision);
  if (returnedCode !== null && returnedCode !== expectedCode) {
    return null;
  }
  if (returnedRevision !== null && returnedRevision !== expectedRevision) {
    return null;
  }
  if (data.authenticated === false) {
    return { unauthenticated: true };
  }
  if (data.lifecycleState !== "active" || data.authenticated !== true) {
    return { inactive: true };
  }
  const state = isRecord(data.state) ? data.state : {};
  const reward = isRecord(data.reward) ? data.reward : {};
  const expectedPoints =
    nonNegativePoints(state.rewardCredits) ??
    nonNegativePoints(state.expectedCredits) ??
    nonNegativePoints(reward.credits) ??
    nonNegativePoints(data.creditsPerCheckIn);
  const earnedPoints =
    nonNegativePoints(state.claimedCredits) ??
    nonNegativePoints(state.claimedCreditsToday) ??
    nonNegativePoints(state.earnedCredits) ??
    nonNegativePoints(state.creditsGranted);
  const expiresAt =
    typeof state.expiresAt === "string" && Number.isFinite(Date.parse(state.expiresAt))
      ? state.expiresAt
      : null;
  const claimedToday = state.claimedToday === true;
  const completed = state.completed === true;
  const canClaim =
    !claimedToday &&
    !completed &&
    (!Array.isArray(data.actions) || hasCheckInAction(data.actions));
  return {
    claimedToday,
    completed,
    canClaim,
    expectedPoints,
    earnedPoints,
    expiresAt,
  };
}

export async function runLobsterAICheckin(input = {}, deps = {}) {
  const action = input.action === "claim" ? "claim" : "status";
  const fetchImpl = deps.fetch ?? fetch;
  const now = deps.now ?? Date.now;
  const day = todayBeijing(now);
  const salt = String(input.salt || "");
  const platform = input.platform ?? process.platform;
  let appVersion =
    typeof input.appVersion === "string" && input.appVersion.trim()
      ? input.appVersion.trim().slice(0, 64)
      : "";
  if (!appVersion) {
    try {
      const dataDir =
        input.dataDir || join(desktopDataRoot(platform, deps.env ?? process.env), "LobsterAI");
      const rawState = await readOwnedPrivateFile(
        join(dataDir, "dsh-profile", "loopback-state.json"),
        262144,
      );
      const parsedState = JSON.parse(rawState);
      if (typeof parsedState?.appVersion === "string" && parsedState.appVersion.trim()) {
        appVersion = parsedState.appVersion.trim().slice(0, 64);
      }
    } catch {
      // Ignore fallback read errors.
    }
  }
  if (!appVersion) appVersion = "0.0.0";

  let tokenResult;
  if (typeof deps.readToken === "function") {
    tokenResult = await deps.readToken(input);
  } else {
    tokenResult = await readLobsterAIAccessToken({
      dataDir: input.dataDir,
      platform,
      env: deps.env,
      getuid: deps.getuid,
      windowsOwner: deps.windowsOwner,
    });
  }

  const fallbackAccount = createHmac("sha256", salt)
    .update("lobsterai:anonymous")
    .digest("hex");

  if (!tokenResult?.ok || !tokenResult.accessToken) {
    return {
      ok: true,
      snapshot: {
        account: fallbackAccount,
        day,
        activity: "daily",
        status: "login_required",
        expectedPoints: null,
        failureCode: "login_required",
      },
    };
  }

  const account = deriveLobsterAIAccountHash(tokenResult.accessToken, salt);
  const headers = {
    Authorization: `Bearer ${tokenResult.accessToken}`,
    Accept: "application/json",
    "Cache-Control": "no-store",
    "X-LobsterAI-Client-Version": appVersion,
  };

  if (
    action === "claim" &&
    ((input.expectedAccount && input.expectedAccount !== account) ||
      (input.expectedDay && input.expectedDay !== day))
  ) {
    return {
      ok: true,
      snapshot: {
        account,
        day,
        activity: "daily",
        status: "failed",
        expectedPoints: null,
      },
    };
  }

  // 1. Discover activity slot
  let slotRes;
  try {
    slotRes = await fetchSlot(headers, appVersion, platform, fetchImpl);
  } catch {
    return {
      ok: true,
      snapshot: {
        account,
        day,
        activity: "daily",
        status: "failed",
        expectedPoints: null,
        failureCode: "network_error",
      },
    };
  }

  const slotErr = mapHttpOrBusinessError(slotRes, account, day);
  if (slotErr) return { ok: true, snapshot: slotErr };

  const slot = validateSlot(slotRes);
  if (!slot) {
    return {
      ok: true,
      snapshot: {
        account,
        day,
        activity: "daily",
        status: "unavailable",
        expectedPoints: null,
        failureCode: "daily_not_offered",
      },
    };
  }

  // 2. Inspect activity context
  let ctxRes;
  try {
    ctxRes = await fetchContext(
      headers,
      slot.activityCode,
      slot.configRevision,
      fetchImpl,
    );
  } catch {
    return {
      ok: true,
      snapshot: {
        account,
        day,
        activity: slot.activityCode,
        status: "failed",
        expectedPoints: null,
        failureCode: "network_error",
      },
    };
  }

  const ctxErr = mapHttpOrBusinessError(ctxRes, account, day, slot.activityCode);
  if (ctxErr) return { ok: true, snapshot: ctxErr };

  const ctx = parseContext(ctxRes, slot.activityCode, slot.configRevision);
  if (!ctx) {
    return {
      ok: true,
      snapshot: {
        account,
        day,
        activity: slot.activityCode,
        status: "failed",
        expectedPoints: null,
        failureCode: "client_incompatible",
      },
    };
  }
  if (ctx.unauthenticated) {
    return {
      ok: true,
      snapshot: {
        account,
        day,
        activity: slot.activityCode,
        status: "login_required",
        expectedPoints: null,
        failureCode: "login_required",
      },
    };
  }
  if (ctx.inactive) {
    return {
      ok: true,
      snapshot: {
        account,
        day,
        activity: slot.activityCode,
        status: "unavailable",
        expectedPoints: null,
        failureCode: "daily_not_offered",
      },
    };
  }

  if (ctx.claimedToday) {
    return {
      ok: true,
      snapshot: {
        account,
        day,
        activity: slot.activityCode,
        status: "claimed",
        expectedPoints: ctx.expectedPoints,
        earnedPoints: ctx.earnedPoints,
        expiresAt: ctx.expiresAt,
      },
    };
  }

  if (!ctx.canClaim) {
    return {
      ok: true,
      snapshot: {
        account,
        day,
        activity: slot.activityCode,
        status: "unavailable",
        expectedPoints: ctx.expectedPoints,
        failureCode: "daily_not_offered",
      },
    };
  }

  if (action === "status") {
    return {
      ok: true,
      snapshot: {
        account,
        day,
        activity: slot.activityCode,
        status: "available",
        expectedPoints: ctx.expectedPoints,
      },
    };
  }

  // 3. Execute daily check-in action (single POST with idempotencyKey; never blind-retry)
  const idempotencyKey = (deps.idempotencyKey ?? makeIdempotencyKey)();
  let claimRes;
  try {
    claimRes = await apiRequest(
      `${LOBSTERAI_API_ORIGIN}/api/client-activities/${encodeURIComponent(
        slot.activityCode,
      )}/actions/check_in`,
      {
        method: "POST",
        headers: {
          ...headers,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          configRevision: slot.configRevision,
          idempotencyKey,
          payload: {},
        }),
      },
      fetchImpl,
    );
  } catch {
    // Uncertain outcome after POST was initiated: mark pending, never blind-retry.
    return {
      ok: true,
      snapshot: {
        account,
        day,
        activity: slot.activityCode,
        status: "pending",
        expectedPoints: ctx.expectedPoints,
      },
    };
  }

  const claimCode = claimRes.payload?.code;

  // 51104 AlreadyClaimed -> re-query context; never fabricate new points
  if (claimCode === 51104) {
    try {
      const verifyRes = await fetchContext(
        headers,
        slot.activityCode,
        slot.configRevision,
        fetchImpl,
      );
      const verified = parseContext(
        verifyRes,
        slot.activityCode,
        slot.configRevision,
      );
      if (verified?.claimedToday) {
        return {
          ok: true,
          snapshot: {
            account,
            day,
            activity: slot.activityCode,
            status: "claimed",
            expectedPoints: verified.expectedPoints ?? ctx.expectedPoints,
            earnedPoints: verified.earnedPoints ?? null,
            expiresAt: verified.expiresAt ?? null,
          },
        };
      }
    } catch {
      // Fall through to pending
    }
    return {
      ok: true,
      snapshot: {
        account,
        day,
        activity: slot.activityCode,
        status: "pending",
        expectedPoints: ctx.expectedPoints,
      },
    };
  }

  // 51106 RevisionMismatch -> re-fetch slot + context; do NOT blindly POST again
  if (claimCode === 51106) {
    try {
      const refreshedSlotRes = await fetchSlot(
        headers,
        appVersion,
        platform,
        fetchImpl,
      );
      const refreshedSlot = validateSlot(refreshedSlotRes);
      if (refreshedSlot) {
        const refreshedCtxRes = await fetchContext(
          headers,
          refreshedSlot.activityCode,
          refreshedSlot.configRevision,
          fetchImpl,
        );
        const refreshedCtx = parseContext(
          refreshedCtxRes,
          refreshedSlot.activityCode,
          refreshedSlot.configRevision,
        );
        if (refreshedCtx?.claimedToday) {
          return {
            ok: true,
            snapshot: {
              account,
              day,
              activity: refreshedSlot.activityCode,
              status: "claimed",
              expectedPoints: refreshedCtx.expectedPoints,
              earnedPoints: refreshedCtx.earnedPoints,
              expiresAt: refreshedCtx.expiresAt,
            },
          };
        }
        if (refreshedCtx && !refreshedCtx.unauthenticated && !refreshedCtx.inactive) {
          return {
            ok: true,
            snapshot: {
              account,
              day,
              activity: refreshedSlot.activityCode,
              status: "available",
              expectedPoints: refreshedCtx.expectedPoints,
            },
          };
        }
      }
    } catch {
      // Fall through to failed
    }
    return {
      ok: true,
      snapshot: {
        account,
        day,
        activity: slot.activityCode,
        status: "failed",
        expectedPoints: ctx.expectedPoints,
      },
    };
  }

  const claimErr = mapHttpOrBusinessError(
    claimRes,
    account,
    day,
    slot.activityCode,
  );
  if (claimErr) return { ok: true, snapshot: claimErr };

  const result = claimRes.payload?.data?.result;
  const creditsGranted = nonNegativePoints(result?.creditsGranted);
  const claimSuccess =
    claimRes.ok &&
    claimCode === 0 &&
    isRecord(result) &&
    result.activityCode === slot.activityCode &&
    result.actionId === "check_in" &&
    creditsGranted !== null &&
    creditsGranted > 0;

  if (!claimSuccess) {
    return {
      ok: true,
      snapshot: {
        account,
        day,
        activity: slot.activityCode,
        status: "pending",
        expectedPoints: ctx.expectedPoints,
      },
    };
  }

  // Re-GET context to confirm claimedToday === true before saving claimed
  try {
    const confirmRes = await fetchContext(
      headers,
      slot.activityCode,
      slot.configRevision,
      fetchImpl,
    );
    const confirmed = parseContext(
      confirmRes,
      slot.activityCode,
      slot.configRevision,
    );
    if (confirmed?.claimedToday) {
      return {
        ok: true,
        snapshot: {
          account,
          day,
          activity: slot.activityCode,
          status: "claimed",
          expectedPoints: confirmed.expectedPoints ?? ctx.expectedPoints,
          earnedPoints: creditsGranted,
          expiresAt: confirmed.expiresAt ?? null,
        },
      };
    }
  } catch {
    // Fall through to pending
  }

  return {
    ok: true,
    snapshot: {
      account,
      day,
      activity: slot.activityCode,
      status: "pending",
      expectedPoints: ctx.expectedPoints,
    },
  };
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const text = Buffer.concat(chunks).toString("utf8").trim();
  return text ? JSON.parse(text) : {};
}

const isMain =
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  readStdin()
    .then((input) => runLobsterAICheckin(input))
    .then((result) => {
      process.stdout.write(JSON.stringify(result));
    })
    .catch((err) => {
      process.stdout.write(
        JSON.stringify({
          ok: false,
          error: err?.message ? String(err.message).slice(0, 120) : "checkin_failed",
        }),
      );
      process.exitCode = 1;
    });
}
