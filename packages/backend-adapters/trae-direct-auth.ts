/**
 * Trae 直连后端（`trae-direct-client`）的凭据与自动续期。
 *
 * 与现有 `trae-client`（官方 CLI app-server）不同，本模块直接使用 Trae CN 客户端
 * 已登录的 `Cloud-IDE-JWT` 调云端 `llm_utils_chat`，因此需要：
 * 1. 读取 `storage.json` 的 `iCubeAuthInfo://icube.cloudide`（access token + refresh token）；
 * 2. 读取 `iCubeAuthInfo://icube-dc:<deviceId>` 的设备密钥（refresh 时签 DeviceProof）；
 * 3. token 临期或上游拒绝时用 refresh token 调 `ExchangeToken` 自动续期。
 *
 * 安全边界（与 `docs/backend-integration.md` 的显式例外一致）：
 * - 必须显式设置 `CORTEX_TRAE_DIRECT=1` 才会读取登录态；默认关闭。
 * - 只读客户端文件，不写回、不刷新客户端登录态、不修改客户端。
 * - 令牌/私钥只留在本进程内存，绝不写日志、不落盘、不进管理 API 或请求日志。
 * - 错误文案只包含类型化原因，不包含 token、refresh token 或私钥。
 */
import { randomBytes, sign as signBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { installedTraeStorageCodec } from "./trae-storage-codec.mjs";
import { readOwnedPrivateFile } from "./local-client-files.mjs";
import {
  findTraeDataDir,
  findTraeDesktopApp,
  resolveElectronResourcesDir,
} from "./platform-helpers.mjs";
import { BackendError } from "./error.ts";

const exec = promisify(execFile);

export const TRAE_DIRECT_ENV = "CORTEX_TRAE_DIRECT";
export const TRAE_DIRECT_IDE_VERSION_ENV = "CORTEX_TRAE_IDE_VERSION";
export const TRAE_DIRECT_IDE_VERSION_CODE_ENV = "CORTEX_TRAE_IDE_VERSION_CODE";

/** 是否已显式授权 Trae 直连读取本机登录态并调用云端接口。 */
export function traeDirectAuthorized(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return env[TRAE_DIRECT_ENV] === "1";
}

/** Trae 客户端内置的云 IDE App ID（非机密，与官方客户端请求一致）。 */
export const TRAE_DIRECT_APP_ID = "6eefa01c-1036-4c7e-9ca5-d891f63bfcd8";

const DEFAULT_ACCOUNT_BASE = "https://api.trae.cn";
const DEFAULT_AGENT_HOST = "https://trae-api-cn.mchost.guru";
const EXCHANGE_TOKEN_PATH = "/trae/api/v3/oauth/ExchangeToken";
const CLOUDIDE_KEY = "iCubeAuthInfo://icube.cloudide";
const ICUBE_DC_PREFIX = "iCubeAuthInfo://icube-dc:";
const TELEMETRY_MACHINE_ID = "telemetry.machineId";

/**
 * 出站主机白名单：即使 `product.json` 被改动，也不会把登录态发往未知主机。
 * 只包含 Trae CN 客户端自述的账号/对话主机（见 product.json bootConfig）。
 */
const ALLOWED_TRAE_HOSTS = new Set([
  "api.trae.cn",
  "api.trae.com.cn",
  "trae-api-cn.mchost.guru",
]);

/** 默认 `x-ide-version` / 版本码（与社区已验证的 llm_utils_chat 请求一致）。 */
export const TRAE_DIRECT_DEFAULT_IDE_VERSION = "0.1.50";
export const TRAE_DIRECT_DEFAULT_IDE_VERSION_CODE = "20260811";

export type TraeDirectLine = "trae" | "solo";

export type TraeDirectAppInfo = {
  appPath: string;
  dataDir: string;
  storagePath: string;
  packageType: string;
  /** `trae`（IDE / 合并客户端）或 `solo`（TraeWork）。 */
  line: TraeDirectLine;
  appVersion: string;
  accountBase: string;
  agentHost: string;
  ideVersion: string;
  ideVersionCode: string;
};

export type TraeDirectAuth = {
  app: TraeDirectAppInfo;
  /** 裸 JWT（不含 `Cloud-IDE-JWT ` 前缀）。 */
  jwt: string;
  refreshToken: string;
  uid: string;
  deviceId: string;
  devicePrivateKeyPem: string;
  devicePublicKeyPem: string;
  machineId: string;
  expiresAtMs: number | null;
};

export type TraeDirectAvailability = {
  installed: boolean;
  authorized: boolean;
  appPath: string | null;
  dataDir: string | null;
  storagePath: string | null;
};

function httpsHostAllowed(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== "https:") return null;
    if (!ALLOWED_TRAE_HOSTS.has(url.hostname.toLowerCase())) return null;
    return url.origin;
  } catch {
    return null;
  }
}

function stripJwtPrefix(raw: string): string {
  return raw
    .trim()
    .replace(/^Cloud-IDE-JWT\s+/i, "")
    .replace(/^Bearer\s+/i, "")
    .trim();
}

export function parseJwtPayload(token: string): any | null {
  try {
    const payload = stripJwtPrefix(token).split(".")[1];
    if (!payload) return null;
    const normalized = payload.replace(/-/g, "+").replace(/_/g, "/");
    const padded =
      normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
    return JSON.parse(Buffer.from(padded, "base64").toString("utf8"));
  } catch {
    return null;
  }
}

export function parseJwtExpiry(token: string): number | null {
  const payload = parseJwtPayload(token);
  const exp = payload?.exp;
  const seconds =
    typeof exp === "number"
      ? exp
      : typeof exp === "string" && /^\d+$/.test(exp)
        ? Number(exp)
        : NaN;
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null;
}

function parseIsoMs(raw: unknown): number | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

function readIdeVersionOverride(
  env: NodeJS.ProcessEnv,
  key: string,
  fallback: string,
): string {
  const value = env[key]?.trim();
  return value ? value : fallback;
}

async function readProductJson(appPath: string, platform: NodeJS.Platform) {
  const resources = resolveElectronResourcesDir(appPath, platform);
  const text = await readFile(join(resources, "app", "product.json"), "utf8");
  return JSON.parse(text) as any;
}

async function readInstalledAppVersion(
  appPath: string,
  platform: NodeJS.Platform,
  fallback: string,
): Promise<string> {
  try {
    if (platform === "darwin") {
      const plist = join(appPath, "Contents", "Info.plist");
      const { stdout } = await exec(
        "/usr/bin/plutil",
        ["-extract", "CFBundleShortVersionString", "raw", "-o", "-", plist],
        { timeout: 3000, maxBuffer: 4096 },
      );
      const version = stdout.trim();
      if (/^\d+\.\d+/.test(version)) return version;
    } else if (platform === "win32") {
      const { stdout } = await exec(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "$v = (Get-Item -LiteralPath $env:CORTEX_TRAE_EXE).VersionInfo; if ($v.ProductVersion) { $v.ProductVersion } else { $v.FileVersion }",
        ],
        {
          timeout: 5000,
          windowsHide: true,
          maxBuffer: 4096,
          env: { ...process.env, CORTEX_TRAE_EXE: appPath },
        },
      );
      const match = stdout.match(/\d+\.\d+[^\s]*/);
      if (match) return match[0];
    }
  } catch {
    // 版本探测失败只回落安装包 version，不阻断功能。
  }
  return fallback;
}

/**
 * 解析已安装 Trae CN 客户端的应用信息（路径、区域、端点、版本头）。
 * 当前仅支持国内版（`TRAE_CN` / `SOLO_CN*`），国际版主机未登记、未验证。
 */
export async function resolveTraeDirectApp(
  options: {
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    appPath?: string;
    dataDir?: string;
  } = {},
): Promise<TraeDirectAppInfo> {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const appPath = options.appPath ?? findTraeDesktopApp({ platform, env });
  const dataDir = options.dataDir ?? findTraeDataDir({ platform, env });
  const product = await readProductJson(appPath, platform);
  const packageType =
    typeof product?.packageType === "string" ? product.packageType : "";
  if (!packageType || !packageType.includes("_CN")) {
    throw new BackendError(
      "trae_unavailable",
      "Trae 直连当前仅支持国内版客户端（Trae CN / TRAE SOLO CN）。",
      "trae_direct_region_unsupported",
    );
  }
  const line: TraeDirectLine = /^SOLO/i.test(packageType) ? "solo" : "trae";
  const boot = product?.bootConfig ?? {};
  const accountBase =
    httpsHostAllowed(boot?.account?.trae?.normal) ?? DEFAULT_ACCOUNT_BASE;
  const agentHost =
    httpsHostAllowed(boot?.agent?.trae?.normal) ?? DEFAULT_AGENT_HOST;
  const productVersion =
    typeof product?.version === "string" ? product.version : "";
  const appVersion = await readInstalledAppVersion(
    appPath,
    platform,
    productVersion || "unknown",
  );
  return {
    appPath,
    dataDir,
    storagePath: join(dataDir, "User", "globalStorage", "storage.json"),
    packageType,
    line,
    appVersion,
    accountBase,
    agentHost,
    ideVersion: readIdeVersionOverride(
      env,
      TRAE_DIRECT_IDE_VERSION_ENV,
      TRAE_DIRECT_DEFAULT_IDE_VERSION,
    ),
    ideVersionCode: readIdeVersionOverride(
      env,
      TRAE_DIRECT_IDE_VERSION_CODE_ENV,
      TRAE_DIRECT_DEFAULT_IDE_VERSION_CODE,
    ),
  };
}

/** 轻量可用性检查（不读凭据、不联网），供管理台/就绪检查展示。 */
export async function traeDirectAvailability(
  options: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv } = {},
): Promise<TraeDirectAvailability> {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const authorized = traeDirectAuthorized(env);
  try {
    const appPath = findTraeDesktopApp({ platform, env });
    const dataDir = findTraeDataDir({ platform, env });
    const storagePath = join(dataDir, "User", "globalStorage", "storage.json");
    const info = await stat(storagePath).catch(() => null);
    return {
      installed: Boolean(info?.isFile()),
      authorized,
      appPath,
      dataDir,
      storagePath: info?.isFile() ? storagePath : null,
    };
  } catch {
    return {
      installed: false,
      authorized,
      appPath: null,
      dataDir: null,
      storagePath: null,
    };
  }
}

export type TraeStorageCodecLike = {
  decode(value: string): Promise<string>;
  encode(value: string): Promise<string>;
};

/**
 * 从 `storage.json` 文本解出登录态与设备密钥（纯解析，可注入 codec 便于测试）。
 * 返回值包含敏感字段，调用方只能留在内存中使用。
 */
export async function decodeTraeDirectStorage(
  storageText: string,
  codec: TraeStorageCodecLike,
  app: TraeDirectAppInfo,
): Promise<TraeDirectAuth> {
  const storage = JSON.parse(storageText);
  if (!storage || typeof storage !== "object" || Array.isArray(storage))
    throw new Error("storage_invalid");
  const loginRaw = storage[CLOUDIDE_KEY];
  if (typeof loginRaw !== "string" || !loginRaw)
    throw new BackendError(
      "trae_unavailable",
      "未找到 Trae CN 登录态，请先在 Trae CN 客户端完成登录。",
      "trae_direct_login_required",
    );
  const login = JSON.parse(await codec.decode(loginRaw));
  if (
    login?.account?.scope !== "marscode" ||
    typeof login?.token !== "string" ||
    !login.token.trim() ||
    /[\r\n]/.test(login.token)
  )
    throw new BackendError(
      "trae_unavailable",
      "Trae CN 登录态不可用或不是个人版账号，请重新登录后重试。",
      "trae_direct_login_required",
    );
  const jwt = stripJwtPrefix(login.token);
  const refreshToken =
    typeof login.refreshToken === "string" ? login.refreshToken.trim() : "";
  const payload = parseJwtPayload(jwt);
  const uid = String(
    login.userId ??
      payload?.data?.id ??
      payload?.auth_id ??
      payload?.sub ??
      "",
  ).trim();
  if (!uid)
    throw new BackendError(
      "trae_unavailable",
      "Trae CN 登录态缺少账号标识，请重新登录后重试。",
      "trae_direct_login_required",
    );
  const deviceKey = Object.keys(storage).find(
    (key) =>
      key.startsWith(ICUBE_DC_PREFIX) && typeof storage[key] === "string",
  );
  if (!deviceKey)
    throw new BackendError(
      "trae_unavailable",
      "未找到 Trae 设备密钥，请先启动并登录 Trae CN 客户端。",
      "trae_direct_device_missing",
    );
  const deviceId = deviceKey.slice(ICUBE_DC_PREFIX.length);
  const device = JSON.parse(await codec.decode(storage[deviceKey]));
  if (
    typeof device?.privateKeyPEM !== "string" ||
    typeof device?.publicKeyPEM !== "string"
  )
    throw new BackendError(
      "trae_unavailable",
      "Trae 设备密钥格式无法识别，客户端升级后可能需要重新验证。",
      "trae_direct_device_invalid",
    );
  const machineId =
    typeof storage[TELEMETRY_MACHINE_ID] === "string"
      ? storage[TELEMETRY_MACHINE_ID]
      : "";
  const expiresAtMs =
    parseJwtExpiry(jwt) ?? parseIsoMs(login.expiredAt) ?? null;
  return {
    app,
    jwt,
    refreshToken,
    uid,
    deviceId,
    devicePrivateKeyPem: device.privateKeyPEM,
    devicePublicKeyPem: device.publicKeyPEM,
    machineId,
    expiresAtMs,
  };
}

const codecCache = new Map<string, Promise<TraeStorageCodecLike>>();

function codecForApp(appPath: string): Promise<TraeStorageCodecLike> {
  let pending = codecCache.get(appPath);
  if (!pending) {
    pending = installedTraeStorageCodec(appPath) as Promise<TraeStorageCodecLike>;
    pending.catch(() => codecCache.delete(appPath));
    codecCache.set(appPath, pending);
  }
  return pending;
}

/**
 * 读取当前 Trae CN 客户端登录态（需要 `CORTEX_TRAE_DIRECT=1`）。
 * 生产路径：文件归属/软链校验 + 官方 byteCrypto 解码；不写回、不刷新客户端登录态。
 */
export async function readTraeDirectAuth(
  options: {
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    appPath?: string;
    dataDir?: string;
    readStorage?: (path: string) => Promise<string>;
    codec?: TraeStorageCodecLike;
  } = {},
): Promise<TraeDirectAuth> {
  const env = options.env ?? process.env;
  if (!traeDirectAuthorized(env))
    throw new BackendError(
      "trae_unavailable",
      "Trae 直连尚未授权：在 .env 设置 CORTEX_TRAE_DIRECT=1 并重启 Cortex 后可用。",
      "trae_direct_unauthorized",
    );
  const app = await resolveTraeDirectApp(options);
  let storageText: string;
  try {
    storageText = options.readStorage
      ? await options.readStorage(app.storagePath)
      : await readOwnedPrivateFile(app.storagePath, 8 * 1024 * 1024);
  } catch {
    throw new BackendError(
      "trae_unavailable",
      "无法读取 Trae CN 登录态文件，请确认客户端已登录且当前用户有读取权限。",
      "trae_direct_login_required",
    );
  }
  let codec: TraeStorageCodecLike;
  try {
    codec = options.codec ?? (await codecForApp(app.appPath));
  } catch {
    throw new BackendError(
      "trae_unavailable",
      "Trae 客户端存储编解码模块不可用（客户端升级后可能需要重新验证）。",
      "trae_direct_codec_unavailable",
    );
  }
  try {
    return await decodeTraeDirectStorage(storageText, codec, app);
  } catch (error) {
    if (error instanceof BackendError) throw error;
    throw new BackendError(
      "trae_unavailable",
      "Trae CN 登录态解析失败，请重新登录客户端后重试。",
      "trae_direct_login_required",
    );
  }
}

/** 生成 DeviceProof（P1363 原始 r‖s 签名，base64）。只在 refresh 路径调用。 */
export function buildDeviceProof(input: {
  privateKeyPem: string;
  signPath: string;
  clientId: string;
  refreshToken: string;
  nowMs?: number;
  nonce?: string;
}): { Signature: string; Timestamp: number; Nonce: string } {
  const timestamp = Math.floor((input.nowMs ?? Date.now()) / 1000);
  const nonce = input.nonce ?? randomBytes(16).toString("hex");
  const message = `POST\n${input.signPath}\n${input.clientId}\n${input.refreshToken}\n${timestamp}\n${nonce}`;
  const signature = signBytes("sha256", Buffer.from(message, "utf8"), {
    key: input.privateKeyPem,
    dsaEncoding: "ieee-p1363",
  }).toString("base64");
  return { Signature: signature, Timestamp: timestamp, Nonce: nonce };
}

const CLIENT_IDS: Record<TraeDirectLine, string> = {
  trae: "ono9krqynydwx5",
  solo: "en1oxy7wnw8j9n",
};
const PLATFORM_CODES: Record<TraeDirectLine, string> = {
  trae: "IDE_PC",
  solo: "SOLO_PC",
};

function osName(platform: NodeJS.Platform): string {
  if (platform === "darwin") return "mac";
  if (platform === "win32") return "windows";
  return platform;
}

function findTokenValue(
  value: any,
  keys: readonly string[],
  depth = 0,
): string | null {
  if (depth > 8 || value == null) return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findTokenValue(item, keys, depth + 1);
      if (found) return found;
    }
    return null;
  }
  if (typeof value !== "object") return null;
  for (const key of keys) {
    const direct = value[key];
    if (typeof direct === "string" && direct.trim()) return direct.trim();
  }
  for (const [key, candidate] of Object.entries(value)) {
    if (
      keys.some((k) => k.toLowerCase() === key.toLowerCase()) &&
      typeof candidate === "string" &&
      candidate.trim()
    )
      return candidate.trim();
  }
  for (const candidate of Object.values(value)) {
    const found = findTokenValue(candidate, keys, depth + 1);
    if (found) return found;
  }
  return null;
}

const ACCESS_TOKEN_KEYS = ["AccessToken", "access_token", "token", "Jwt", "JWT"];
const REFRESH_TOKEN_KEYS = ["RefreshToken", "refresh_token"];

function refreshFailure(
  reason: string,
  message = "Trae 登录续期失败，请重新登录 Trae CN 客户端后重试。",
): BackendError {
  return new BackendError("trae_unavailable", message, reason);
}

/**
 * 用 refresh token 调官方 `ExchangeToken` 换新 JWT。
 * 按产品线依次尝试：本线带 DeviceProof → 本线无 proof → 另一线带 proof → 另一线无 proof。
 */
export async function exchangeTraeDirectToken(input: {
  app: TraeDirectAppInfo;
  refreshToken: string;
  deviceId: string;
  machineId: string;
  devicePrivateKeyPem: string;
  devicePublicKeyPem: string;
  platform?: NodeJS.Platform;
  fetchImpl?: typeof fetch;
  nowMs?: number;
}): Promise<{ jwt: string; refreshToken?: string }> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const platform = input.platform ?? process.platform;
  const otherLine: TraeDirectLine =
    input.app.line === "solo" ? "trae" : "solo";
  const plans: { line: TraeDirectLine; proof: boolean }[] = [
    { line: input.app.line, proof: true },
    { line: input.app.line, proof: false },
    { line: otherLine, proof: true },
    { line: otherLine, proof: false },
  ];
  const url = `${input.app.accountBase}${EXCHANGE_TOKEN_PATH}`;
  let lastFailure = "trae_direct_refresh_failed";
  let loginExpired = false;
  for (const plan of plans) {
    const clientId = CLIENT_IDS[plan.line];
    const platformCode = PLATFORM_CODES[plan.line];
    const body: Record<string, any> = {
      ClientID: clientId,
      ClientSecret: "",
      RefreshToken: input.refreshToken,
      DeviceInfo: {
        DeviceID: input.deviceId,
        MachineID: input.machineId,
        PlatformCode: platformCode,
        DeviceType: "PC",
        DeviceName: "",
        DeviceModel: "",
        ClientVersion: input.app.appVersion,
        DevicePublicKey: input.devicePublicKeyPem,
        DeviceBrand: "",
        DeviceCPU: "",
        OSInfo: osName(platform),
        OSVersion: "",
      },
      IDEVersion: input.app.appVersion,
    };
    if (plan.proof) {
      try {
        body.DeviceProof = buildDeviceProof({
          privateKeyPem: input.devicePrivateKeyPem,
          signPath: EXCHANGE_TOKEN_PATH,
          clientId,
          refreshToken: input.refreshToken,
          nowMs: input.nowMs,
        });
      } catch {
        // 私钥解析失败：跳过带 proof 的变体，仍有不带 proof 的兜底。
        continue;
      }
    }
    let response: Response;
    try {
      response = await fetchImpl(url, {
        method: "POST",
        redirect: "error",
        headers: {
          "content-type": "application/json",
          accept: "*/*",
          "x-app-id": TRAE_DIRECT_APP_ID,
          "x-platform-code": platformCode,
          "x-device-id": input.deviceId,
          // 上游要求：refresh 交换必须带空 x-cloudide-token（带旧 token 会 20405）。
          "x-cloudide-token": "",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15000),
      });
    } catch {
      lastFailure = "trae_direct_refresh_network";
      continue;
    }
    let parsed: any = null;
    try {
      parsed = JSON.parse(await response.text());
    } catch {
      parsed = null;
    }
    const envelopeCode = String(
      parsed?.ResponseMetadata?.Error?.Code ?? "",
    ).trim();
    const standardCode = String(
      parsed?.ResponseMetadata?.Error?.StandardCode ?? "",
    ).trim();
    if (envelopeCode && envelopeCode !== "0") {
      // 20101/040012 = refresh_token 已失效（终态，重试其他变体无意义）。
      if (envelopeCode === "20101" || standardCode === "040012") {
        loginExpired = true;
        break;
      }
      lastFailure = "trae_direct_refresh_rejected";
      continue;
    }
    const numericCode = parsed?.code;
    if (typeof numericCode === "number" && numericCode !== 0) {
      if (numericCode === 20101) {
        loginExpired = true;
        break;
      }
      lastFailure = "trae_direct_refresh_rejected";
      continue;
    }
    if (!response.ok) {
      lastFailure =
        response.status === 401 || response.status === 403
          ? "trae_direct_refresh_rejected"
          : "trae_direct_refresh_failed";
      continue;
    }
    const access = findTokenValue(parsed, ACCESS_TOKEN_KEYS);
    if (!access) {
      lastFailure = "trae_direct_refresh_invalid_response";
      continue;
    }
    const refresh = findTokenValue(parsed, REFRESH_TOKEN_KEYS);
    return {
      jwt: stripJwtPrefix(access),
      ...(refresh && refresh !== input.refreshToken
        ? { refreshToken: refresh }
        : {}),
    };
  }
  if (loginExpired)
    throw refreshFailure(
      "trae_direct_login_required",
      "Trae CN 登录已过期（refresh token 失效），请重新登录客户端后重试。",
    );
  throw refreshFailure(lastFailure);
}

export type TraeDirectAuthManagerOptions = {
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** 测试注入：直接返回登录态（跳过文件读取与 stat 缓存）。 */
  readAuth?: () => Promise<TraeDirectAuth>;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
};

type CachedToken = {
  jwt: string;
  refreshToken: string;
  expiresAtMs: number;
  /** 读取时的 storage 原始 token / refresh token，用于感知客户端自身刷新或换号。 */
  storageJwt: string;
  storageRefresh: string;
  uid: string;
};

const REFRESH_SKEW_MS = 5 * 60_000;

/**
 * 单账号凭据管理器：按需读取 storage.json、临期自动续期、并发刷新合并。
 * 令牌与 refresh token 只存在内存；进程重启后从客户端登录态重新读取。
 */
export class TraeDirectAuthManager {
  private fetchImpl: typeof fetch;
  private now: () => number;
  private readAuth: () => Promise<TraeDirectAuth>;
  private authCache: {
    mtimeMs: number;
    size: number;
    auth: TraeDirectAuth;
  } | null = null;
  private token: CachedToken | null = null;
  private refreshing: Promise<string> | null = null;

  constructor(options: TraeDirectAuthManagerOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? Date.now;
    if (options.readAuth) {
      this.readAuth = options.readAuth;
    } else {
      const platform = options.platform;
      const env = options.env;
      this.readAuth = async () => {
        const app = await resolveTraeDirectApp({ platform, env });
        const info = await stat(app.storagePath);
        if (
          this.authCache &&
          this.authCache.mtimeMs === info.mtimeMs &&
          this.authCache.size === info.size
        )
          return this.authCache.auth;
        const auth = await readTraeDirectAuth({ platform, env });
        this.authCache = {
          mtimeMs: info.mtimeMs,
          size: info.size,
          auth,
        };
        return auth;
      };
    }
  }

  async currentAuth(): Promise<TraeDirectAuth> {
    return this.readAuth();
  }

  /** 取可用 JWT；`force` 用于上游 401/会话过期后的强制续期一次。 */
  async getToken(
    options: { force?: boolean } = {},
  ): Promise<{ auth: TraeDirectAuth; jwt: string }> {
    const auth = await this.readAuth();
    const now = this.now();
    let token = this.token;
    if (
      !token ||
      token.storageJwt !== auth.jwt ||
      token.storageRefresh !== auth.refreshToken ||
      token.uid !== auth.uid
    ) {
      // 客户端自己刷新了 token 或换了账号：以 storage 为准重新起步。
      token = {
        jwt: auth.jwt,
        refreshToken: auth.refreshToken,
        expiresAtMs: auth.expiresAtMs ?? now + 10 * 60_000,
        storageJwt: auth.jwt,
        storageRefresh: auth.refreshToken,
        uid: auth.uid,
      };
      this.token = token;
    }
    const stillValid = token.expiresAtMs > now + REFRESH_SKEW_MS;
    if (!options.force && stillValid) return { auth, jwt: token.jwt };
    if (!token.refreshToken)
      throw new BackendError(
        "trae_unavailable",
        "Trae CN 登录态缺少 refresh token，请重新登录客户端后重试。",
        "trae_direct_login_required",
      );
    if (!this.refreshing) {
      const base = token;
      this.refreshing = (async () => {
        const refreshed = await exchangeTraeDirectToken({
          app: auth.app,
          refreshToken: base.refreshToken,
          deviceId: auth.deviceId,
          machineId: auth.machineId,
          devicePrivateKeyPem: auth.devicePrivateKeyPem,
          devicePublicKeyPem: auth.devicePublicKeyPem,
          platform: process.platform,
          fetchImpl: this.fetchImpl,
          nowMs: this.now(),
        });
        const next: CachedToken = {
          jwt: refreshed.jwt,
          refreshToken: refreshed.refreshToken ?? base.refreshToken,
          expiresAtMs:
            parseJwtExpiry(refreshed.jwt) ?? this.now() + 10 * 60_000,
          storageJwt: base.storageJwt,
          storageRefresh: base.storageRefresh,
          uid: base.uid,
        };
        this.token = next;
        return next.jwt;
      })().finally(() => {
        this.refreshing = null;
      });
    }
    const jwt = await this.refreshing;
    return { auth, jwt };
  }
}
