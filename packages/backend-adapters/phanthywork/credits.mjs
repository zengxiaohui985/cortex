import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import {
  chmod,
  mkdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";

const API_ORIGIN = "https://code.phanthy.com";
const TOKEN_ENDPOINT = `${API_ORIGIN}/oauth/token`;
const SERVICE = "phanthy code-credentials";
const CLIENT_ID = "phanthy-code-cli";
const SCOPES =
  "org:create_api_key user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload";
const SKEW_MS = 120_000;
const LOCK_STALE_MS = 30_000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

export function credentialsDirectory(env = process.env) {
  return (env.PHANTHY_CONFIG_DIR || join(homedir(), ".phanthy-code")).normalize(
    "NFC",
  );
}

export function keychainService(env = process.env) {
  if (!env.PHANTHY_CONFIG_DIR) return SERVICE;
  const hash = createHash("sha256")
    .update(credentialsDirectory(env))
    .digest("hex")
    .slice(0, 8);
  return `${SERVICE}-${hash}`;
}

export function keychainServiceCandidates(env = process.env) {
  if (env.PHANTHY_CONFIG_DIR) return [keychainService(env)];
  return [
    ...new Set([
      keychainService({ ...env, PHANTHY_CONFIG_DIR: credentialsDirectory(env) }),
      SERVICE,
    ]),
  ];
}

function keychainAccount(env, deps = {}) {
  if (env.USER != null) return env.USER;
  try {
    return (deps.userInfoImpl || userInfo)().username;
  } catch {
    return env.USERNAME || "claude-code-user";
  }
}

export function credentialsFile(env = process.env) {
  return join(credentialsDirectory(env), ".credentials.json");
}

function runSecurity(args) {
  return new Promise((resolve, reject) => {
    const child = spawn("/usr/bin/security", args, {
      stdio: ["ignore", "pipe", "ignore"],
    });
    let output = "";
    const timeout = setTimeout(() => {
      child.kill();
      reject(
        Object.assign(new Error("phanthy_keychain_timeout"), {
          code: "ETIMEDOUT",
        }),
      );
    }, 5000);
    child.stdout.on("data", (chunk) => (output += chunk));
    child.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(timeout);
      code === 0
        ? resolve(output)
        : reject(
            Object.assign(new Error(`security_exit_${code}`), { code }),
          );
    });
  });
}

function normalizeCredential(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const value = raw.claudeAiOauth ?? raw;
  if (typeof value?.accessToken !== "string" || !value.accessToken.trim())
    return null;
  const expiresAt = value.expiresAt == null ? null : Number(value.expiresAt);
  if (expiresAt != null && !Number.isFinite(expiresAt)) return null;
  return {
    accessToken: value.accessToken,
    refreshToken:
      typeof value.refreshToken === "string" && value.refreshToken.trim()
        ? value.refreshToken
        : null,
    expiresAt,
    rawEnvelope: raw,
  };
}

export function isCredentialValid(credential, now = Date.now()) {
  return Boolean(
    typeof credential?.accessToken === "string" &&
      credential.accessToken.trim() &&
      (credential.expiresAt == null ||
        (Number.isFinite(credential.expiresAt) &&
          credential.expiresAt > now + SKEW_MS)),
  );
}

async function readAllCandidates(env = process.env, deps = {}) {
  if (env.PHANTHY_CODE_OAUTH_TOKEN?.trim()) {
    return [
      {
        accessToken: env.PHANTHY_CODE_OAUTH_TOKEN.trim(),
        refreshToken: null,
        expiresAt: null,
        source: "environment",
      },
    ];
  }
  const candidates = [];
  if ((deps.platform || process.platform) === "darwin") {
    const account = keychainAccount(env, deps);
    for (const service of keychainServiceCandidates(env)) {
      try {
        const raw = await (deps.securityImpl || runSecurity)([
          "find-generic-password",
          "-a",
          account,
          "-w",
          "-s",
          service,
        ]);
        const cred = normalizeCredential(JSON.parse(raw));
        if (cred)
          candidates.push({
            ...cred,
            source: "keychain",
            keychainService: service,
          });
      } catch {
        // Ignore missing/unreadable keychain entries and try remaining candidates.
      }
    }
  }
  try {
    const raw = await (deps.readFileImpl || readFile)(
      credentialsFile(env),
      "utf8",
    );
    const cred = normalizeCredential(JSON.parse(raw));
    if (cred) candidates.push({ ...cred, source: "file" });
  } catch {
    // Ignore missing credential file.
  }
  // Prefer valid credentials first, then the most recently issued expiresAt.
  const now = (deps.now || Date.now)();
  candidates.sort((a, b) => {
    const av = isCredentialValid(a, now) ? 1 : 0;
    const bv = isCredentialValid(b, now) ? 1 : 0;
    if (av !== bv) return bv - av;
    return (b.expiresAt ?? 0) - (a.expiresAt ?? 0);
  });
  return candidates;
}

async function atomicWrite(path, contents) {
  await mkdir(join(path, ".."), { recursive: true });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, contents, { mode: 0o600 });
  if (process.platform !== "win32") await chmod(temporary, 0o600);
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      await rename(temporary, path);
      return;
    } catch (error) {
      if (
        process.platform === "win32" &&
        ["EPERM", "EACCES", "EBUSY", "EEXIST"].includes(error?.code)
      ) {
        await rm(path, { force: true });
      } else if (
        !["EPERM", "EACCES", "EBUSY"].includes(error?.code) ||
        attempt === 4
      ) {
        await rm(temporary, { force: true });
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 100 * (attempt + 1)));
    }
  }
}

async function writeCredential(credential, env = process.env, deps = {}) {
  const envelope =
    credential.rawEnvelope && typeof credential.rawEnvelope === "object"
      ? { ...credential.rawEnvelope }
      : {};
  const existingOauth =
    envelope.claudeAiOauth && typeof envelope.claudeAiOauth === "object"
      ? envelope.claudeAiOauth
      : {};
  envelope.claudeAiOauth = {
    ...existingOauth,
    accessToken: credential.accessToken,
    refreshToken: credential.refreshToken || "",
    expiresAt: credential.expiresAt ?? null,
    scopes: Array.isArray(existingOauth.scopes)
      ? existingOauth.scopes
      : SCOPES.split(" "),
  };
  const payload = JSON.stringify(envelope);

  if (
    (deps.platform || process.platform) === "darwin" &&
    credential.source === "keychain" &&
    credential.keychainService
  ) {
    const account = keychainAccount(env, deps);
    try {
      await (deps.securityImpl || runSecurity)([
        "add-generic-password",
        "-U",
        "-a",
        account,
        "-s",
        credential.keychainService,
        "-w",
        payload,
      ]);
      return;
    } catch {
      // Fall back to file mirror if keychain update is unavailable.
    }
  }
  await atomicWrite(credentialsFile(env), payload);
}

async function acquireRefreshLock(env = process.env) {
  const dir = credentialsDirectory(env);
  const lockPath = join(dir, ".phanthywork-refresh.lock");
  await mkdir(dir, { recursive: true });
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    try {
      await mkdir(lockPath);
      await writeFile(
        join(lockPath, "owner.json"),
        JSON.stringify({ pid: process.pid, createdAt: Date.now() }),
      );
      return async () => rm(lockPath, { recursive: true, force: true });
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      try {
        const details = await stat(lockPath);
        if (Date.now() - details.mtimeMs > LOCK_STALE_MS) {
          await rm(lockPath, { recursive: true, force: true });
          continue;
        }
      } catch {
        continue;
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  }
  throw new Error("phanthy_refresh_lock_timeout");
}

async function refreshAccessToken(refreshToken, fetchImpl = fetch) {
  const response = await fetchImpl(TOKEN_ENDPOINT, {
    method: "POST",
    redirect: "error",
    credentials: "omit",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
    },
    body: JSON.stringify({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: CLIENT_ID,
      scope: SCOPES,
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`phanthy_token_refresh_http_${response.status}`);
  }
  const body = await readBoundedJson(response);
  if (typeof body?.access_token !== "string" || !body.access_token.trim()) {
    throw new Error("phanthy_token_refresh_invalid");
  }
  const expiresIn = Number(body.expires_in);
  return {
    accessToken: body.access_token,
    refreshToken:
      typeof body.refresh_token === "string" && body.refresh_token.trim()
        ? body.refresh_token
        : refreshToken,
    expiresAt:
      Date.now() +
      (Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 1800) * 1000,
  };
}

export function createCloudTokenProvider(deps = {}) {
  const env = deps.env ?? process.env;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const readCandidates =
    deps.readCandidatesImpl ?? ((e) => readAllCandidates(e, deps));
  const persistCredential =
    deps.writeCredentialImpl ?? ((c, e) => writeCredential(c, e, deps));
  const acquireLock = deps.acquireLockImpl ?? acquireRefreshLock;
  const now = deps.now ?? Date.now;
  let cached = null;
  let inflight = null;

  async function resolve({ forceRefresh = false, rejectedToken = null } = {}) {
    if (
      !forceRefresh &&
      (isCredentialValid(cached, now()) ||
        (cached?.accessToken && !cached.refreshToken))
    ) {
      return cached.accessToken;
    }
    const candidates = await readCandidates(env);
    const first = candidates[0];
    if (
      !forceRefresh &&
      first &&
      (isCredentialValid(first, now()) ||
        (first.accessToken && !first.refreshToken))
    ) {
      cached = first;
      return first.accessToken;
    }

    const release = await acquireLock(env);
    try {
      const latest = await readCandidates(env);
      const valid = latest.find(
        (c) =>
          isCredentialValid(c, now()) &&
          (!forceRefresh || (rejectedToken && c.accessToken !== rejectedToken)),
      );
      if (valid) {
        cached = valid;
        return valid.accessToken;
      }
      const refreshable = latest.filter((c) => Boolean(c.refreshToken));
      if (!refreshable.length) {
        throw new Error("phanthy_credentials_unavailable");
      }
      let lastError;
      for (const candidate of refreshable) {
        try {
          const fresh = {
            ...candidate,
            ...(await refreshAccessToken(candidate.refreshToken, fetchImpl)),
          };
          await persistCredential(fresh, env);
          cached = fresh;
          return fresh.accessToken;
        } catch (error) {
          lastError = error;
        }
      }
      // Another official client may have just rotated the single-use refresh token.
      for (let attempt = 0; attempt < 3; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 250));
        const rotated = await readCandidates(env);
        const ready = rotated.find((c) => isCredentialValid(c, now()));
        if (ready) {
          cached = ready;
          return ready.accessToken;
        }
      }
      throw lastError || new Error("phanthy_token_refresh_failed");
    } finally {
      await release();
    }
  }

  return async function getValidToken(options = {}) {
    if (options.forceRefresh && inflight) await inflight.catch(() => {});
    if (!inflight) {
      inflight = resolve(options).finally(() => {
        inflight = null;
      });
    }
    return inflight;
  };
}

async function readBoundedJson(response, maxBytes = MAX_RESPONSE_BYTES) {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        throw new Error("phanthy_response_too_large");
      }
      chunks.push(value);
    }
    const text = new TextDecoder("utf-8", { fatal: true }).decode(
      Buffer.concat(chunks),
    );
    return JSON.parse(text);
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function finiteNumber(v) {
  if (typeof v === "string" && /^-?\d+(?:\.\d+)?$/.test(v.trim()))
    v = Number(v.trim());
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function nonEmptyString(v) {
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

function parseBalance(rewardsJson) {
  const wallet =
    rewardsJson?.wallet && typeof rewardsJson.wallet === "object"
      ? rewardsJson.wallet
      : null;
  if (!wallet) return null;
  const bySource = wallet.availableBySource ?? wallet.available_by_source;
  const sourceValues =
    bySource && typeof bySource === "object" && !Array.isArray(bySource)
      ? Object.values(bySource)
      : [];
  const summed =
    sourceValues.length > 0 && sourceValues.every((v) => finiteNumber(v) !== null)
      ? sourceValues.reduce((sum, v) => sum + finiteNumber(v), 0)
      : null;
  const availablePoints =
    summed ?? finiteNumber(wallet.availablePoints ?? wallet.available_points);
  if (availablePoints === null) return null;
  return {
    availablePoints,
    reservedPoints:
      finiteNumber(wallet.reservedPoints ?? wallet.reserved_points) ?? 0,
    totalPoints: finiteNumber(wallet.totalPoints ?? wallet.total_points),
    balancePoints: finiteNumber(wallet.balancePoints ?? wallet.balance_points),
  };
}

function parseUsageSummary(summaryJson) {
  if (!summaryJson || typeof summaryJson !== "object") {
    return { plan: null, usageByDayModel: [] };
  }
  const plan =
    summaryJson.plan && typeof summaryJson.plan === "object"
      ? {
          name: nonEmptyString(summaryJson.plan.name),
          expiresAt: nonEmptyString(summaryJson.plan.expires_at),
        }
      : null;
  const rows = Array.isArray(summaryJson.usage_by_day_and_model)
    ? summaryJson.usage_by_day_and_model
    : [];
  const usageByDayModel = rows
    .filter((item) => item && typeof item === "object")
    .map((item) => ({
      date: nonEmptyString(item.date) ?? "",
      model: nonEmptyString(item.model) ?? "",
      costPoints: finiteNumber(item.cost_points) ?? 0,
      requestCount: finiteNumber(item.request_count) ?? 0,
    }))
    .filter(
      (item) =>
        item.model.toLowerCase().replace(/_/g, "-") !== "baidu-search",
    );
  return { plan, usageByDayModel };
}

function parseCurrentPlan(usageJson) {
  const cp =
    usageJson?.current_plan && typeof usageJson.current_plan === "object"
      ? usageJson.current_plan
      : null;
  if (!cp) return null;
  return {
    windowKind: nonEmptyString(cp.window_kind),
    usedCredits: finiteNumber(cp.used_credits),
    remainingCredits: finiteNumber(cp.remaining_credits),
    totalCredits: finiteNumber(cp.total_credits),
    remainingPercentage: finiteNumber(cp.remaining_percentage),
    resetsAt: nonEmptyString(cp.resets_at),
  };
}

async function fetchJsonEndpoint(path, token, fetchImpl) {
  const response = await fetchImpl(`${API_ORIGIN}${path}`, {
    method: "GET",
    redirect: "error",
    credentials: "omit",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
    },
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    return { ok: false, status: response.status, json: null };
  }
  const json = await readBoundedJson(response);
  return { ok: true, status: response.status, json };
}

let sharedProvider = null;

/** Query PhanthyWork cloud credits directly using the local OAuth session. */
export async function fetchPhanthyCloudCredits(deps = {}) {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const getToken =
    deps.getToken ??
    (deps.env || deps.fetchImpl || deps.readCandidatesImpl
      ? createCloudTokenProvider(deps)
      : (sharedProvider ??= createCloudTokenProvider()));

  const runOnce = async (token) => {
    const [rewardsRes, usageRes, summaryRes] = await Promise.all([
      fetchJsonEndpoint("/api/work/rewards?limit=5", token, fetchImpl),
      fetchJsonEndpoint("/api/oauth/usage", token, fetchImpl).catch(() => ({
        ok: false,
        status: 0,
        json: null,
      })),
      fetchJsonEndpoint("/api/oauth/usage/summary", token, fetchImpl).catch(
        () => ({ ok: false, status: 0, json: null }),
      ),
    ]);
    return { rewardsRes, usageRes, summaryRes };
  };

  let token = await getToken();
  let result = await runOnce(token);
  if (result.rewardsRes.status === 401) {
    const refreshed = await getToken({
      forceRefresh: true,
      rejectedToken: token,
    });
    if (refreshed && refreshed !== token) {
      token = refreshed;
      result = await runOnce(token);
    }
  }
  if (!result.rewardsRes.ok) {
    throw new Error(`phanthy_rewards_http_${result.rewardsRes.status}`);
  }
  const balance = parseBalance(result.rewardsRes.json);
  if (!balance) {
    throw new Error("phanthy_rewards_missing_wallet");
  }
  const fetchedAt = new Date().toISOString();
  const { plan, usageByDayModel } = result.summaryRes.ok
    ? parseUsageSummary(result.summaryRes.json)
    : { plan: null, usageByDayModel: [] };
  const currentPlan = result.usageRes.ok
    ? parseCurrentPlan(result.usageRes.json)
    : null;

  return {
    available: true,
    balance,
    ...(plan ? { plan } : {}),
    ...(currentPlan ? { currentPlan } : {}),
    usageByDayModel,
    fetchedAt,
    balanceFetchedAt: fetchedAt,
  };
}
