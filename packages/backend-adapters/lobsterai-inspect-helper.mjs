import { existsSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { desktopDataRoot } from "./desktop-layout.mjs";
import { assertPrivateOwner, samePrivatePath } from "./local-client-files.mjs";

const LOBSTERAI_API_ORIGIN = "https://lobsterai-server.youdao.com";
const CLIENT_CAPABILITIES =
  "virtual-models-v1,kimi-k3-agentic-v1,thinking-level-control-v1,upstream-error-details-v1,context-window-selection-v1";
const VIRTUAL_MODEL_IDS = new Set(["yd-fast", "yd-ultra"]);

function isRecord(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function positiveInt(v) {
  return typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : null;
}

function nonNegativeNumber(v) {
  if (typeof v === "string" && /^\d+(?:\.\d+)?$/.test(v.trim())) {
    v = Number(v.trim());
  }
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
}

function cleanString(v, max = 180) {
  if (typeof v !== "string") return null;
  const trimmed = v.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

export async function readLobsterAIAccessToken(options = {}) {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const dataDir =
    options.dataDir || join(desktopDataRoot(platform, env), "LobsterAI");
  const dbPath = join(dataDir, "lobsterai.sqlite");
  if (!existsSync(dbPath)) {
    return { ok: false, loginRequired: true };
  }
  const real = await realpath(dbPath);
  if (!samePrivatePath(real, dbPath, platform)) {
    throw new Error("lobsterai_untrusted_db_path");
  }
  const info = await stat(dbPath);
  await assertPrivateOwner(dbPath, info, {
    platform,
    getuid: options.getuid,
    windowsOwner: options.windowsOwner,
  });

  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = db
      .prepare("SELECT value FROM kv WHERE key = 'auth_tokens'")
      .get();
    if (!row || typeof row.value !== "string" || !row.value.trim()) {
      return { ok: false, loginRequired: true };
    }
    const parsed = JSON.parse(row.value);
    const accessToken =
      typeof parsed?.accessToken === "string"
        ? parsed.accessToken.trim()
        : typeof parsed?.access_token === "string"
          ? parsed.access_token.trim()
          : "";
    if (!accessToken) {
      return { ok: false, loginRequired: true };
    }
    const accountContextHeaders = {};
    try {
      const enterpriseRow = db
        .prepare("SELECT value FROM kv WHERE key = 'enterprise_account_context'")
        .get();
      if (
        enterpriseRow &&
        typeof enterpriseRow.value === "string" &&
        enterpriseRow.value.trim()
      ) {
        const enterprise = JSON.parse(enterpriseRow.value);
        const mode = cleanString(enterprise?.accountMode, 40);
        if (mode) {
          accountContextHeaders["X-LobsterAI-Account-Mode"] = mode;
        }
        if (
          typeof enterprise?.enterpriseId === "number" &&
          Number.isSafeInteger(enterprise.enterpriseId)
        ) {
          accountContextHeaders["X-LobsterAI-Enterprise-Id"] = String(
            enterprise.enterpriseId,
          );
        } else {
          const eid = cleanString(enterprise?.enterpriseId, 64);
          if (eid) accountContextHeaders["X-LobsterAI-Enterprise-Id"] = eid;
        }
      }
    } catch {
      // Optional enterprise context: ignore parse or missing-key errors.
    }
    return {
      ok: true,
      loginRequired: false,
      accessToken,
      accountContextHeaders,
    };
  } finally {
    db.close();
  }
}

export function sanitizeModelEntry(raw) {
  if (!isRecord(raw)) return null;
  const id = cleanString(raw.modelId ?? raw.id, 180);
  if (!id) return null;
  const name = cleanString(raw.modelName ?? raw.name, 180) ?? id;
  const provider = cleanString(raw.provider ?? raw.vendor, 80);
  const contextWindow =
    positiveInt(raw.contextWindow) ??
    positiveInt(raw.maxContextTokens) ??
    positiveInt(raw.contextLength);
  const maxOutputTokens =
    positiveInt(raw.maxOutputTokens) ?? positiveInt(raw.maxTokens);
  const supportsImage =
    typeof raw.supportsImage === "boolean"
      ? raw.supportsImage
      : typeof raw.supportsVision === "boolean"
        ? raw.supportsVision
        : null;
  // Preserve null as unknown; never coerce null -> false.
  const supportsToolCalling =
    typeof raw.supportsToolCalling === "boolean"
      ? raw.supportsToolCalling
      : raw.supportsToolCalling === null
        ? null
        : null;
  const requestCapabilities = Array.isArray(raw.requestCapabilities)
    ? raw.requestCapabilities
        .map((c) => cleanString(c, 80))
        .filter(Boolean)
    : [];
  let thinkingConfig = null;
  if (isRecord(raw.thinkingConfig)) {
    const levels = Array.isArray(raw.thinkingConfig.levels)
      ? raw.thinkingConfig.levels.map((l) => cleanString(l, 40)).filter(Boolean)
      : Array.isArray(raw.thinkingConfig.supportedLevels)
        ? raw.thinkingConfig.supportedLevels
            .map((l) => cleanString(l, 40))
            .filter(Boolean)
        : Array.isArray(raw.thinkingConfig.options)
          ? raw.thinkingConfig.options
              .map((o) =>
                typeof o === "string"
                  ? cleanString(o, 40)
                  : cleanString(o?.level ?? o?.value, 40),
              )
              .filter(Boolean)
          : [];
    thinkingConfig = {
      defaultLevel: cleanString(raw.thinkingConfig.defaultLevel, 40),
      levels,
    };
  }
  const virtual =
    VIRTUAL_MODEL_IDS.has(id) ||
    raw.isVirtual === true ||
    raw.virtual === true ||
    raw.preset === true;

  return {
    id,
    name,
    provider,
    contextWindow,
    maxOutputTokens,
    supportsImage,
    supportsToolCalling,
    requestCapabilities,
    thinkingConfig,
    virtual,
  };
}

export function sanitizeCreditsPayload(raw) {
  if (!isRecord(raw)) return null;
  const totalCreditsRemaining = nonNegativeNumber(raw.totalCreditsRemaining);
  if (totalCreditsRemaining === null) return null;
  const creditItems = Array.isArray(raw.creditItems)
    ? raw.creditItems
        .filter((item) => isRecord(item))
        .slice(0, 64)
        .map((item) => {
          const creditsRemaining = nonNegativeNumber(item.creditsRemaining);
          if (creditsRemaining === null) return null;
          return {
            type: cleanString(item.type, 64) ?? "credits",
            label: cleanString(item.label, 120) ?? "积分",
            creditsRemaining,
            // Preserve raw expiresAt string verbatim without assuming UTC.
            expiresAt:
              typeof item.expiresAt === "string" && item.expiresAt.trim()
                ? item.expiresAt.trim().slice(0, 80)
                : null,
          };
        })
        .filter(Boolean)
    : [];
  return {
    totalCreditsRemaining,
    creditItems,
  };
}

async function fetchJson(url, headers, fetchImpl = fetch) {
  const parsed = new URL(url);
  if (parsed.origin !== LOBSTERAI_API_ORIGIN) {
    throw new Error("lobsterai_disallowed_origin");
  }
  const response = await fetchImpl(url, {
    method: "GET",
    headers,
    redirect: "error",
    credentials: "omit",
    cache: "no-store",
    signal: AbortSignal.timeout(15000),
  });
  if (response.status === 401) {
    await response.body?.cancel?.();
    return { status: 401, payload: null };
  }
  if (!response.ok) {
    await response.body?.cancel?.();
    return { status: response.status, payload: null };
  }
  const payload = await response.json();
  return { status: response.status, payload };
}

export async function runLobsterAIInspect(input = {}, deps = {}) {
  const mode = input.mode ?? "all";
  const fetchImpl = deps.fetch ?? fetch;
  const checkedAt = new Date().toISOString();
  const appVersion = cleanString(input.appVersion, 64) ?? "0.0.0";

  let tokenResult;
  if (typeof deps.readToken === "function") {
    tokenResult = await deps.readToken(input);
  } else {
    tokenResult = await readLobsterAIAccessToken({
      dataDir: input.dataDir,
      platform: input.platform,
      env: deps.env,
      getuid: deps.getuid,
      windowsOwner: deps.windowsOwner,
    });
  }

  if (!tokenResult?.ok || !tokenResult.accessToken) {
    return {
      ok: true,
      loginRequired: true,
      models: [],
      credits: null,
      checkedAt,
    };
  }

  const baseHeaders = {
    Authorization: `Bearer ${tokenResult.accessToken}`,
    Accept: "application/json",
    "Cache-Control": "no-store",
    "X-LobsterAI-Client-Version": appVersion,
  };

  let models = [];
  let credits = null;
  let loginRequired = false;

  if (mode === "all" || mode === "models") {
    const res = await fetchJson(
      `${LOBSTERAI_API_ORIGIN}/api/models/available`,
      {
        ...baseHeaders,
        "X-LobsterAI-Client-Capabilities": CLIENT_CAPABILITIES,
      },
      fetchImpl,
    );
    if (res.status === 401 || res.payload?.code === 51102) {
      loginRequired = true;
    } else if (
      res.status >= 200 &&
      res.status < 300 &&
      res.payload?.code === 0 &&
      Array.isArray(res.payload.data)
    ) {
      models = res.payload.data.map(sanitizeModelEntry).filter(Boolean);
    }
  }

  if (!loginRequired && (mode === "all" || mode === "credits")) {
    const res = await fetchJson(
      `${LOBSTERAI_API_ORIGIN}/api/user/profile-summary`,
      baseHeaders,
      fetchImpl,
    );
    if (res.status === 401 || res.payload?.code === 51102) {
      loginRequired = true;
    } else if (
      res.status >= 200 &&
      res.status < 300 &&
      res.payload?.code === 0 &&
      isRecord(res.payload.data)
    ) {
      credits = sanitizeCreditsPayload(res.payload.data);
    }
  }

  return {
    ok: true,
    loginRequired,
    models: loginRequired ? [] : models,
    credits: loginRequired ? null : credits,
    checkedAt,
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
    .then((input) => runLobsterAIInspect(input))
    .then((result) => {
      process.stdout.write(JSON.stringify(result));
    })
    .catch((err) => {
      process.stdout.write(
        JSON.stringify({
          ok: false,
          error: err?.message ? String(err.message).slice(0, 120) : "inspect_failed",
        }),
      );
      process.exitCode = 1;
    });
}
