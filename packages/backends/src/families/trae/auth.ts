import { createSign, randomBytes, webcrypto } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import vm from "node:vm";
import { getPlatformAdapter } from "@cortex/platform";
import { readOwnedPrivateFile } from "../../shared/local-files.ts";

export const TRAE_APP_ID = "6eefa01c-1036-4c7e-9ca5-d891f63bfcd8";
const CLIENT_IDS: Record<"trae" | "solo", string> = {
  trae: "ono9krqynydwx5",
  solo: "en1oxy7wnw8j9n",
};
const ALLOWED_HOSTS = new Set(["api.trae.cn", "api.trae.com.cn", "trae-api-cn.mchost.guru"]);

export interface TraeProductInfo {
  packageType: string;
  line: "trae" | "solo";
  solo: boolean;
  accountHost: string;
  agentHost: string;
  clientVersion: string;
  ideVersionCode: string;
  resourcesDir: string;
}

export interface TraeAuthSession {
  uid: string;
  jwt: string;
  refreshToken: string;
  expiresAtMs: number;
  deviceId: string;
  machineId: string;
  devicePrivateKeyPem: string | null;
  devicePublicKeyPem: string | null;
  product: TraeProductInfo;
  dataDir: string;
  username?: string;
  mobile?: string;
  email?: string;
  planTier?: string;
}

function maskTraeMobile(raw: string): string {
  const s = raw.trim();
  if (/^1\d{10}$/.test(s)) return `${s.slice(0, 3)}****${s.slice(-4)}`;
  return s;
}

interface ByteCryptoCodec {
  encode(plain: string): Promise<string> | string;
  decode(cipher: string): Promise<string> | string;
}

export function findTraeAppResourcesDir(): string | null {
  return getPlatformAdapter().apps.trae.findResourcesDir();
}

export function findTraeDataDir(): string | null {
  return getPlatformAdapter().apps.trae.findDataDir();
}

export function findTraeElectronBin(): string | null {
  return getPlatformAdapter().apps.trae.findElectronBin();
}

function sanitizeHostUrl(raw: unknown, fallback: string): string {
  if (typeof raw !== "string" || !raw.trim()) return fallback;
  try {
    const u = new URL(raw);
    if (u.protocol === "https:" && ALLOWED_HOSTS.has(u.hostname)) {
      return u.origin;
    }
  } catch {
    // fallback
  }
  return fallback;
}

export function readTraeProductInfo(resourcesDir: string): TraeProductInfo {
  const productPath = path.join(resourcesDir, "app", "product.json");
  const json = JSON.parse(readFileSync(productPath, "utf8")) as {
    packageType?: string;
    version?: string;
    ideVersion?: string;
    ideVersionCode?: string;
    versionCode?: string | number;
    bootConfig?: {
      account?: { trae?: { normal?: string } };
      agent?: { trae?: { normal?: string } };
    };
  };
  const packageType = String(json.packageType || "TRAE_CN");
  const solo = /^SOLO/i.test(packageType);
  return {
    packageType,
    line: solo ? "solo" : "trae",
    solo,
    accountHost: sanitizeHostUrl(json.bootConfig?.account?.trae?.normal, "https://api.trae.cn"),
    agentHost: sanitizeHostUrl(
      json.bootConfig?.agent?.trae?.normal,
      "https://trae-api-cn.mchost.guru",
    ),
    clientVersion: String(json.ideVersion || json.version || "3.4.38"),
    ideVersionCode: String(json.ideVersionCode || json.versionCode || "20261124"),
    resourcesDir,
  };
}

let cachedCodec: { mainJsPath: string; mtimeMs: number; codec: ByteCryptoCodec } | null = null;

export async function loadTraeByteCryptoCodec(resourcesDir: string): Promise<ByteCryptoCodec> {
  const mainJsPath = path.join(resourcesDir, "app", "out", "main.js");
  const st = statSync(mainJsPath);
  if (cachedCodec && cachedCodec.mainJsPath === mainJsPath && cachedCodec.mtimeMs === st.mtimeMs) {
    return cachedCodec.codec;
  }
  const src = await fs.readFile(mainJsPath, "utf8");
  const marker = src.indexOf('"out-build/vs/base/common/byteCrypto.js"');
  if (marker === -1) {
    throw new Error("未在 Trae main.js 中找到 byteCrypto.js 模块");
  }
  // Module paths survive minification; local variable/function names do not.
  const start = src.lastIndexOf(");async function ", marker) + 2;
  const end = src.indexOf("}})", marker) + 3;
  const binding = src
    .slice(Math.max(0, marker - 100), marker)
    .match(/([\w$]+)=([\w$]+)\(\{$/);
  if (start < 2 || marker < start || end < marker || end - start > 20_000 || !binding) {
    throw new Error("Trae byteCrypto.js 切片格式变更，需重新校验");
  }
  const code = src.slice(start, end);
  if (/\b(?:process|require|fetch|import|eval)\b/.test(code)) {
    throw new Error("byteCrypto.js 切片未通过静态安全校验");
  }
  const [, initName, binderName] = binding;
  const body = src.slice(marker, end);
  const fnNames = [...body.matchAll(/([\w$]+)=async\s+/g)].map((m) => m[1]);
  const encodeName = fnNames[0];
  const decodeName = fnNames[1];
  if (!encodeName || !decodeName) {
    throw new Error("Trae byteCrypto.js 编解码函数定位失败");
  }
  const context = vm.createContext({
    crypto: webcrypto,
    TextEncoder,
    TextDecoder,
    atob: globalThis.atob,
    btoa: globalThis.btoa,
    [binderName]: (modules: Record<string, () => unknown>) => () => Object.values(modules)[0](),
  });
  const codec = new vm.Script(
    `${code};${initName}();({encode:${encodeName},decode:${decodeName}});`,
  ).runInContext(context, { timeout: 1_000 }) as Partial<ByteCryptoCodec>;
  if (typeof codec?.encode !== "function" || typeof codec?.decode !== "function") {
    throw new Error("Trae byteCrypto.js 编解码器不可用");
  }
  const probe = "storage codec compatibility check";
  if ((await codec.decode(await codec.encode(probe))) !== probe) {
    throw new Error("Trae byteCrypto.js 编解码器自检失败");
  }
  cachedCodec = { mainJsPath, mtimeMs: st.mtimeMs, codec: codec as ByteCryptoCodec };
  return codec as ByteCryptoCodec;
}

function stripJwtPrefix(raw: string): string {
  return raw.replace(/^(?:Cloud-IDE-JWT|Bearer)\s+/i, "").trim();
}

function parseJwtPayload(jwt: string): Record<string, unknown> {
  const parts = jwt.split(".");
  if (parts.length < 2) return {};
  try {
    return JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as Record<
      string,
      unknown
    >;
  } catch {
    return {};
  }
}

export async function resolveTraeDeviceId(
  dataDir: string,
  storage: Record<string, unknown>,
): Promise<string> {
  const direct = storage["device_id"];
  if (typeof direct === "string" && direct.trim() && direct.trim() !== "0" && !/[\r\n]/.test(direct)) {
    return direct.trim();
  }
  const logsRoot = path.join(dataDir, "logs");
  if (!existsSync(logsRoot)) return "";
  let dirs: string[];
  try {
    dirs = readdirSync(logsRoot)
      .filter((d) => /^\d{8}T\d{6}$/.test(d))
      .sort()
      .reverse();
  } catch {
    return "";
  }
  const re = /\[ICDRS\] \(init\) initialization done, did: ([A-Za-z0-9_-]{1,200}), ldid: [^,\s]+, rdid: [^\s]+/g;
  for (const d of dirs.slice(0, 5)) {
    const mainLog = path.join(logsRoot, d, "main.log");
    if (!existsSync(mainLog)) continue;
    try {
      const fh = await fs.open(mainLog, "r");
      try {
        const st = await fh.stat();
        const chunk = 256 * 1024;
        const headBuf = Buffer.alloc(Math.min(chunk, st.size));
        await fh.read(headBuf, 0, headBuf.length, 0);
        let text = headBuf.toString("utf8");
        if (st.size > chunk) {
          const tailLen = Math.min(chunk, st.size - chunk);
          const tailBuf = Buffer.alloc(tailLen);
          await fh.read(tailBuf, 0, tailLen, st.size - tailLen);
          text += "\n" + tailBuf.toString("utf8");
        }
        let lastDid = "";
        let m: RegExpExecArray | null;
        re.lastIndex = 0;
        while ((m = re.exec(text)) !== null) {
          lastDid = m[1];
        }
        if (lastDid && lastDid !== "0") return lastDid;
      } finally {
        await fh.close();
      }
    } catch {
      // skip unreadable log
    }
  }
  return "";
}

function findDeepKey(obj: unknown, keys: string[]): string | null {
  if (!obj || typeof obj !== "object") return null;
  const rec = obj as Record<string, unknown>;
  for (const k of keys) {
    if (typeof rec[k] === "string" && (rec[k] as string).trim()) {
      return (rec[k] as string).trim();
    }
  }
  for (const v of Object.values(rec)) {
    if (v && typeof v === "object") {
      const found = findDeepKey(v, keys);
      if (found) return found;
    }
  }
  return null;
}

export class TraeAuthManager {
  private readonly dataDirOverride?: string;
  private readonly resourcesDirOverride?: string;
  private readonly fetchImpl: typeof fetch;
  private cached: { mtimeMs: number; size: number; session: TraeAuthSession } | null = null;
  private inflightRefresh: Promise<TraeAuthSession> | null = null;

  constructor(opts?: {
    dataDir?: string;
    resourcesDir?: string;
    fetchImpl?: typeof fetch;
  }) {
    this.dataDirOverride = opts?.dataDir;
    this.resourcesDirOverride = opts?.resourcesDir;
    this.fetchImpl = opts?.fetchImpl ?? fetch;
  }

  getDataDir(): string | null {
    return this.dataDirOverride ?? findTraeDataDir();
  }

  async readSession(): Promise<TraeAuthSession | null> {
    const dataDir = this.getDataDir();
    const resourcesDir = this.resourcesDirOverride ?? findTraeAppResourcesDir();
    if (!dataDir || !resourcesDir) return null;
    const storagePath = path.join(dataDir, "User", "globalStorage", "storage.json");
    if (!existsSync(storagePath)) return null;

    const st = statSync(storagePath);
    if (this.cached && this.cached.mtimeMs === st.mtimeMs && this.cached.size === st.size) {
      return this.cached.session;
    }

    const raw = await readOwnedPrivateFile(storagePath, 8 * 1024 * 1024);
    const storage = JSON.parse(raw) as Record<string, unknown>;
    const product = readTraeProductInfo(resourcesDir);

    const encAuth = storage["iCubeAuthInfo://icube.cloudide"];
    if (typeof encAuth !== "string" || !encAuth) return null;

    let authJson: Record<string, unknown>;
    if (encAuth.trim().startsWith("{")) {
      authJson = JSON.parse(encAuth) as Record<string, unknown>;
    } else {
      const codec = await loadTraeByteCryptoCodec(resourcesDir);
      const decoded = await codec.decode(encAuth);
      authJson = JSON.parse(decoded) as Record<string, unknown>;
    }

    const account = authJson.account as { scope?: string } | undefined;
    if (account?.scope && account.scope !== "marscode") {
      return null;
    }
    const jwt = stripJwtPrefix(String(authJson.token || ""));
    if (!jwt) return null;
    const payload = parseJwtPayload(jwt);
    const expSec = typeof payload.exp === "number" ? payload.exp : 0;
    const expiredAtMs =
      expSec > 0
        ? expSec * 1000
        : typeof authJson.expiredAt === "string"
          ? Date.parse(authJson.expiredAt) || 0
          : 0;
    const payloadData = (payload.data && typeof payload.data === "object"
      ? payload.data
      : {}) as Record<string, unknown>;
    const uid = String(
      authJson.userId || payloadData.id || payload.auth_id || payload.sub || "",
    ).trim();
    const deviceId = await resolveTraeDeviceId(dataDir, storage);
    const machineId = String(storage["telemetry.machineId"] || "");

    let devicePrivateKeyPem: string | null = null;
    let devicePublicKeyPem: string | null = null;
    if (deviceId) {
      const encDc = storage[`iCubeAuthInfo://icube-dc:${deviceId}`];
      if (typeof encDc === "string" && encDc) {
        try {
          const decodedDc = encDc.trim().startsWith("{")
            ? encDc
            : await (await loadTraeByteCryptoCodec(resourcesDir)).decode(encDc);
          const dcJson = JSON.parse(decodedDc) as {
            privateKeyPEM?: string;
            publicKeyPEM?: string;
          };
          devicePrivateKeyPem = dcJson.privateKeyPEM ?? null;
          devicePublicKeyPem = dcJson.publicKeyPEM ?? null;
        } catch {
          // optional
        }
      }
    }

    const accountObj = (authJson.account && typeof authJson.account === "object"
      ? authJson.account
      : {}) as Record<string, unknown>;
    const usernameRaw = accountObj.username ?? accountObj.nickname;
    const username =
      typeof usernameRaw === "string" && usernameRaw.trim() ? usernameRaw.trim() : undefined;
    const mobileRaw = accountObj.nonPlainTextMobile ?? accountObj.mobile;
    const mobile =
      typeof mobileRaw === "string" && mobileRaw.trim() ? maskTraeMobile(mobileRaw) : undefined;
    const emailRaw = accountObj.email;
    const email =
      typeof emailRaw === "string" && emailRaw.trim() ? emailRaw.trim() : undefined;

    let planTier: string | undefined;
    const srvDataRaw = storage["iCubeServerData://icube.cloudide"];
    if (srvDataRaw) {
      try {
        const srvObj = (typeof srvDataRaw === "string" ? JSON.parse(srvDataRaw) : srvDataRaw) as {
          entitlementInfo?: { identityStr?: string };
        };
        const tier = srvObj.entitlementInfo?.identityStr;
        if (typeof tier === "string" && tier.trim()) planTier = tier.trim();
      } catch {
        // optional
      }
    }

    const session: TraeAuthSession = {
      uid,
      jwt,
      refreshToken: String(authJson.refreshToken || ""),
      expiresAtMs: expiredAtMs,
      deviceId,
      machineId,
      devicePrivateKeyPem,
      devicePublicKeyPem,
      product,
      dataDir,
      ...(username ? { username } : {}),
      ...(mobile ? { mobile } : {}),
      ...(email ? { email } : {}),
      ...(planTier ? { planTier } : {}),
    };
    this.cached = { mtimeMs: st.mtimeMs, size: st.size, session };
    return session;
  }

  async getValidSession(opts?: { forceRefresh?: boolean }): Promise<TraeAuthSession | null> {
    const sess = await this.readSession();
    if (!sess) return null;
    const nearExpiry = sess.expiresAtMs > 0 && sess.expiresAtMs <= Date.now() + 5 * 60_000;
    if ((opts?.forceRefresh || nearExpiry) && sess.refreshToken) {
      try {
        return await this.refresh(sess);
      } catch {
        return opts?.forceRefresh ? null : sess;
      }
    }
    return sess;
  }

  private async refresh(base: TraeAuthSession): Promise<TraeAuthSession> {
    if (this.inflightRefresh) return this.inflightRefresh;
    this.inflightRefresh = this.exchangeToken(base).finally(() => {
      this.inflightRefresh = null;
    });
    return this.inflightRefresh;
  }

  private async exchangeToken(base: TraeAuthSession): Promise<TraeAuthSession> {
    const otherLine: "trae" | "solo" = base.product.line === "solo" ? "trae" : "solo";
    const attempts: Array<{ line: "trae" | "solo"; useProof: boolean }> = [
      { line: base.product.line, useProof: Boolean(base.devicePrivateKeyPem) },
      { line: base.product.line, useProof: false },
      { line: otherLine, useProof: Boolean(base.devicePrivateKeyPem) },
      { line: otherLine, useProof: false },
    ];

    for (const att of attempts) {
      const clientId = CLIENT_IDS[att.line];
      const platformCode = att.line === "solo" ? "SOLO_PC" : "IDE_PC";
      const body: Record<string, unknown> = {
        ClientID: clientId,
        ClientSecret: "",
        RefreshToken: base.refreshToken,
        DeviceInfo: {
          DeviceID: base.deviceId,
          MachineID: base.machineId,
          PlatformCode: platformCode,
          DeviceType: "PC",
          ClientVersion: base.product.clientVersion,
          DevicePublicKey: base.devicePublicKeyPem ?? "",
          OSInfo: getPlatformAdapter().traeOsInfo,
        },
        IDEVersion: base.product.clientVersion,
      };
      if (att.useProof && base.devicePrivateKeyPem) {
        const ts = Math.floor(Date.now() / 1000);
        const nonce = randomBytes(16).toString("hex");
        const msg = `POST\n/trae/api/v3/oauth/ExchangeToken\n${clientId}\n${base.refreshToken}\n${ts}\n${nonce}`;
        const sig = createSign("sha256")
          .update(msg)
          .sign({ key: base.devicePrivateKeyPem, dsaEncoding: "ieee-p1363" })
          .toString("base64");
        body.DeviceProof = { Signature: sig, Timestamp: ts, Nonce: nonce };
      }

      const res = await this.fetchImpl(`${base.product.accountHost}/trae/api/v3/oauth/ExchangeToken`, {
        method: "POST",
        redirect: "error",
        headers: {
          "content-type": "application/json",
          accept: "*/*",
          "x-app-id": TRAE_APP_ID,
          "x-platform-code": platformCode,
          "x-device-id": base.deviceId,
          // MUST be empty string; sending stale JWT causes error 20405
          "x-cloudide-token": "",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      });
      const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      const code = Number(json.code ?? json.Code ?? 0);
      if (code === 20101 || json.StandardCode === "040012") {
        throw new Error("TRAE refreshToken 已过期，请在桌面端重新登录");
      }
      if (!res.ok) continue;
      const newToken = findDeepKey(json, ["AccessToken", "access_token", "token", "Jwt", "JWT"]);
      if (!newToken) continue;
      const newRefresh =
        findDeepKey(json, ["RefreshToken", "refresh_token"]) ?? base.refreshToken;
      const cleaned = stripJwtPrefix(newToken);
      const payload = parseJwtPayload(cleaned);
      const updated: TraeAuthSession = {
        ...base,
        jwt: cleaned,
        refreshToken: newRefresh,
        expiresAtMs: typeof payload.exp === "number" ? payload.exp * 1000 : Date.now() + 3_600_000,
      };
      if (this.cached) {
        this.cached = { ...this.cached, session: updated };
      }
      return updated;
    }
    throw new Error("TRAE Token 刷新失败");
  }
}
