import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { buildIsolatedHelperEnv } from "../core/platform.ts";
import { desktopDataRoot } from "./desktop-layout.mjs";
import { BackendError } from "./error.ts";
import { readOwnedPrivateFile, samePrivatePath } from "./local-client-files.mjs";
// @ts-ignore - pure ESM helper module
import { readLobsterAIAccessToken } from "./lobsterai-inspect-helper.mjs";
import {
  listProcessListeningPorts,
  listUserProcesses,
  supportsProcessDiscovery,
  type OsProcessInfo,
} from "./os-process.ts";

const LOBSTERAI_DIRECT_API_URL =
  "https://lobsterai-server.youdao.com/api/proxy/v1/chat/completions";
const LOBSTERAI_CLIENT_CAPABILITIES =
  "virtual-models-v1,kimi-k3-agentic-v1,thinking-level-control-v1,upstream-error-details-v1,context-window-selection-v1";

export type LobsterAIAccessTokenResult = {
  ok: boolean;
  loginRequired?: boolean;
  accessToken?: string;
  accountContextHeaders?: Record<string, string>;
};

export type LobsterAIDiscovery = {
  executable: string;
  appVersion: string | null;
  tokenProxyPort: number;
};

type InternalLoopbackState = {
  version: number | null;
  appVersion: string | null;
  tokenProxyPort: number;
  proxyToken: string;
};

export type LobsterAIThinkingConfig = {
  defaultLevel: string | null;
  levels: string[];
};

export type LobsterAIModelCatalogEntry = {
  id: string;
  name: string;
  provider?: string | null;
  inputModalities?: string[];
  limits?: { context: number; output: number };
  capabilities?: {
    reasoning?: boolean;
    tools?: boolean | null;
    images?: boolean;
    virtual?: boolean;
  };
  requestCapabilities: string[];
  thinkingConfig: LobsterAIThinkingConfig | null;
  virtual: boolean;
};

export type LobsterAICreditsSnapshot = {
  loginRequired: boolean;
  credits: {
    totalCreditsRemaining: number;
    creditItems: {
      type: string;
      label: string;
      creditsRemaining: number;
      expiresAt: string | null;
    }[];
  } | null;
  checkedAt: string;
};

export type LobsterAIInspectResult = {
  loginRequired: boolean;
  models: LobsterAIModelCatalogEntry[];
  credits: LobsterAICreditsSnapshot["credits"];
  checkedAt: string;
};

export type LobsterAIDiscoveryDeps = {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  exists?: (p: string) => boolean;
  readPrivateFile?: (file: string, max?: number) => Promise<string>;
  readAccessToken?: (
    options?: Record<string, any>,
  ) => Promise<LobsterAIAccessTokenResult>;
  listProcesses?: () => Promise<OsProcessInfo[]>;
  listListeningPorts?: (pid: number) => Promise<number[]>;
  dataDir?: string;
};

const pathFor = (platform: NodeJS.Platform) =>
  platform === "win32" ? win32 : posix;

export function lobsterAIDataDir(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const p = pathFor(platform);
  return p.join(desktopDataRoot(platform, env), "LobsterAI");
}

function normalizeLobsterAIExecutable(
  candidate: string,
  platform: NodeJS.Platform,
): string {
  const p = pathFor(platform);
  const norm = p.normalize(candidate.trim());
  if (platform === "darwin") {
    if (norm.endsWith(".app")) {
      return p.join(norm, "Contents/MacOS/LobsterAI");
    }
    const appIdx = norm.indexOf(".app/");
    if (appIdx >= 0 && !norm.includes("Contents/MacOS/")) {
      return p.join(norm.slice(0, appIdx + 4), "Contents/MacOS/LobsterAI");
    }
    return norm;
  }
  if (platform === "win32") {
    if (/\.exe$/i.test(norm)) return norm;
    return p.join(norm, "LobsterAI.exe");
  }
  return norm;
}

export function findLobsterAIExecutable(
  options: Pick<LobsterAIDiscoveryDeps, "platform" | "env" | "exists"> = {},
): string | null {
  const platform = options.platform ?? process.platform;
  if (platform !== "darwin" && platform !== "win32") return null;
  const env = options.env ?? process.env;
  const exists = options.exists ?? existsSync;
  const p = pathFor(platform);

  const explicit = env.CORTEX_LOBSTERAI_APP?.trim();
  if (explicit) {
    const exe = normalizeLobsterAIExecutable(explicit, platform);
    return exists(exe) ? exe : null;
  }

  const candidates =
    platform === "darwin"
      ? [
          "/Applications/LobsterAI.app/Contents/MacOS/LobsterAI",
          p.join(
            env.HOME || homedir(),
            "Applications/LobsterAI.app/Contents/MacOS/LobsterAI",
          ),
        ]
      : [
          ...(env.LOCALAPPDATA
            ? [
                p.join(env.LOCALAPPDATA, "Programs", "LobsterAI", "LobsterAI.exe"),
                p.join(env.LOCALAPPDATA, "LobsterAI", "LobsterAI.exe"),
              ]
            : []),
          ...[env.ProgramFiles, env["ProgramFiles(x86)"]]
            .filter(Boolean)
            .map((base) => p.join(base as string, "LobsterAI", "LobsterAI.exe")),
        ];

  for (const candidate of candidates) {
    if (exists(candidate)) return candidate;
  }
  return null;
}

export async function readLobsterAILoopbackState(
  options: Pick<
    LobsterAIDiscoveryDeps,
    "platform" | "env" | "readPrivateFile" | "dataDir"
  > = {},
): Promise<InternalLoopbackState> {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const p = pathFor(platform);
  const dataDir = options.dataDir ?? lobsterAIDataDir(platform, env);
  const statePath = p.join(dataDir, "dsh-profile", "loopback-state.json");
  const readFn = options.readPrivateFile ?? readOwnedPrivateFile;

  let rawText: string;
  try {
    rawText = await readFn(statePath, 262144);
  } catch {
    throw new BackendError(
      "lobsterai_unavailable",
      "未找到可用的 LobsterAI 本地状态文件，请确认官方客户端已启动并登录。",
      "lobsterai_state_unavailable",
    );
  }

  let parsed: any;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new BackendError(
      "lobsterai_unavailable",
      "LobsterAI 本地状态文件格式无效。",
      "lobsterai_state_invalid",
    );
  }

  // Strictly whitelist ONLY version, appVersion, ports.tokenProxy, proxyToken.
  // NEVER read or store mcpBridgeSecret.
  const tokenProxyPort = parsed?.ports?.tokenProxy;
  const proxyToken =
    typeof parsed?.proxyToken === "string" ? parsed.proxyToken.trim() : "";
  const appVersion =
    typeof parsed?.appVersion === "string" && parsed.appVersion.trim()
      ? parsed.appVersion.trim().slice(0, 64)
      : null;
  const version =
    typeof parsed?.version === "number" && Number.isSafeInteger(parsed.version)
      ? parsed.version
      : null;

  if (
    !Number.isInteger(tokenProxyPort) ||
    tokenProxyPort < 1 ||
    tokenProxyPort > 65535 ||
    !proxyToken
  ) {
    throw new BackendError(
      "lobsterai_unavailable",
      "LobsterAI 本地 Token Proxy 未就绪，请确认客户端已启动。",
      "lobsterai_port_invalid",
    );
  }

  return {
    version,
    appVersion,
    tokenProxyPort,
    proxyToken,
  };
}

function isOfficialLobsterAIProcess(
  proc: OsProcessInfo,
  executable: string,
  platform: NodeJS.Platform,
): boolean {
  if (proc.executablePath && samePrivatePath(proc.executablePath, executable, platform)) {
    return true;
  }
  if (platform === "darwin") {
    const appIdx = executable.indexOf(".app/");
    if (appIdx > 0) {
      const bundlePrefix = executable.slice(0, appIdx + 5);
      if (
        proc.executablePath.startsWith(bundlePrefix) ||
        proc.commandLine.includes(bundlePrefix)
      ) {
        return true;
      }
    }
  }
  if (platform === "win32") {
    const installDir = win32.dirname(executable).toLowerCase();
    const exeNorm = proc.executablePath.toLowerCase();
    if (exeNorm && exeNorm.startsWith(installDir + "\\") && /lobsterai/i.test(exeNorm)) {
      return true;
    }
  }
  return false;
}

async function resolveVerifiedLoopback(
  options: LobsterAIDiscoveryDeps = {},
): Promise<{
  executable: string;
  appVersion: string | null;
  tokenProxyPort: number;
  proxyToken: string;
}> {
  const platform = options.platform ?? process.platform;
  if (platform !== "darwin" && platform !== "win32") {
    throw new BackendError(
      "lobsterai_unavailable",
      "LobsterAI 桌面端仅支持 macOS 和 Windows。",
      "lobsterai_unsupported_platform",
    );
  }

  const executable = findLobsterAIExecutable(options);
  if (!executable) {
    throw new BackendError(
      "lobsterai_unavailable",
      "未发现已安装的 LobsterAI 官方桌面客户端。",
      "lobsterai_not_installed",
    );
  }

  const state = await readLobsterAILoopbackState(options);

  if (!options.listProcesses && !supportsProcessDiscovery(platform)) {
    throw new BackendError(
      "lobsterai_unavailable",
      "当前平台不支持校验 LobsterAI 本地进程。",
      "lobsterai_process_check_unsupported",
    );
  }

  const processes = options.listProcesses
    ? await options.listProcesses()
    : await listUserProcesses({
        platform,
        win32NameLike: "%LobsterAI%",
      });

  const candidates = processes.filter((proc) =>
    isOfficialLobsterAIProcess(proc, executable, platform),
  );
  if (!candidates.length) {
    throw new BackendError(
      "lobsterai_unavailable",
      "LobsterAI 官方桌面客户端未运行，请先启动客户端。",
      "lobsterai_not_running",
    );
  }

  const listPorts =
    options.listListeningPorts ??
    ((pid: number) => listProcessListeningPorts(pid, { platform }));

  let verified = false;
  for (const proc of candidates) {
    const ports: number[] = await listPorts(proc.pid).catch(() => [] as number[]);
    if (ports.includes(state.tokenProxyPort)) {
      verified = true;
      break;
    }
  }

  if (!verified) {
    throw new BackendError(
      "lobsterai_unavailable",
      "LobsterAI 本地 Token Proxy 端口未由官方客户端监听。",
      "lobsterai_port_unverified",
    );
  }

  return {
    executable,
    appVersion: state.appVersion,
    tokenProxyPort: state.tokenProxyPort,
    proxyToken: state.proxyToken,
  };
}

/**
 * Public discovery DTO: NEVER exposes proxyToken.
 */
export async function discoverLobsterAI(
  options: LobsterAIDiscoveryDeps = {},
): Promise<LobsterAIDiscovery> {
  const verified = await resolveVerifiedLoopback(options);
  return {
    executable: verified.executable,
    appVersion: verified.appVersion,
    tokenProxyPort: verified.tokenProxyPort,
  };
}

export async function readLobsterAIDesktopVersion(
  options: LobsterAIDiscoveryDeps = {},
): Promise<string | null> {
  try {
    const state = await readLobsterAILoopbackState(options);
    if (state.appVersion) return state.appVersion;
  } catch {
    // Fall through to installed bundle metadata.
  }
  try {
    const platform = options.platform ?? process.platform;
    if (platform === "darwin") {
      const exe = findLobsterAIExecutable(options);
      if (exe) {
        const appIdx = exe.indexOf(".app/");
        if (appIdx > 0) {
          const plistPath = posix.join(exe.slice(0, appIdx + 4), "Contents/Info.plist");
          const plist = readFileSync(plistPath, "utf8");
          const m = plist.match(
            /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/,
          );
          if (m?.[1] && /^[\w.+-]{1,64}$/.test(m[1].trim())) {
            return m[1].trim();
          }
        }
      }
    }
  } catch {
    // Ignore metadata fallback errors.
  }
  return null;
}

export function resolveLobsterAIThinkingOptions(
  entry: Pick<LobsterAIModelCatalogEntry, "requestCapabilities" | "thinkingConfig"> | undefined,
  effort: unknown,
): { version: 1; thinking: { level: string } } | null {
  if (typeof effort !== "string" || !effort.trim()) return null;
  if (!entry) return null;
  if (
    !Array.isArray(entry.requestCapabilities) ||
    !entry.requestCapabilities.includes("lobsterai-options-v1") ||
    !entry.thinkingConfig
  ) {
    return null;
  }

  const normalized = effort.trim().toLowerCase();
  const mapped =
    normalized === "xhigh" || normalized === "ultra"
      ? "max"
      : normalized === "minimal"
        ? "low"
        : normalized;

  const supported = Array.isArray(entry.thinkingConfig.levels)
    ? entry.thinkingConfig.levels.map((l) => l.toLowerCase())
    : [];

  let level = mapped;
  if (supported.length > 0 && !supported.includes(level)) {
    if (level === "max" && supported.includes("high")) {
      level = "high";
    } else if (
      entry.thinkingConfig.defaultLevel &&
      supported.includes(entry.thinkingConfig.defaultLevel.toLowerCase())
    ) {
      level = entry.thinkingConfig.defaultLevel.toLowerCase();
    } else {
      return null;
    }
  }

  return {
    version: 1,
    thinking: { level },
  };
}

function mapCatalogModel(raw: any): LobsterAIModelCatalogEntry {
  const inputModalities =
    raw.supportsImage === true ? ["text", "image"] : ["text"];
  const limits =
    typeof raw.contextWindow === "number" && raw.contextWindow > 0
      ? {
          context: raw.contextWindow,
          output:
            typeof raw.maxOutputTokens === "number" && raw.maxOutputTokens > 0
              ? raw.maxOutputTokens
              : Math.min(65536, Math.max(4096, Math.floor(raw.contextWindow / 4))),
        }
      : undefined;
  return {
    id: raw.id,
    name: raw.name || raw.id,
    provider: raw.provider ?? null,
    inputModalities,
    limits,
    capabilities: {
      reasoning: Boolean(raw.thinkingConfig),
      tools: raw.supportsToolCalling,
      images: raw.supportsImage === true,
      virtual: raw.virtual === true,
    },
    requestCapabilities: Array.isArray(raw.requestCapabilities)
      ? raw.requestCapabilities
      : [],
    thinkingConfig: raw.thinkingConfig ?? null,
    virtual: raw.virtual === true,
  };
}

function runInspectHelper(
  input: { mode: "all" | "models" | "credits"; appVersion?: string | null; dataDir?: string; platform?: NodeJS.Platform },
  env: NodeJS.ProcessEnv = process.env,
): Promise<any> {
  return new Promise((resolve, reject) => {
    const helperPath = fileURLToPath(
      new URL("./lobsterai-inspect-helper.mjs", import.meta.url),
    );
    const child = execFile(
      process.execPath,
      [helperPath],
      {
        env: buildIsolatedHelperEnv({}, env),
        timeout: 25000,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
      },
      (error, stdout) => {
        try {
          const parsed = JSON.parse(stdout);
          if (!parsed?.ok) {
            reject(
              new BackendError(
                "lobsterai_catalog_unavailable",
                "LobsterAI 云端模型或积分查询失败。",
                parsed?.error || "lobsterai_inspect_failed",
              ),
            );
            return;
          }
          resolve(parsed);
        } catch {
          reject(
            new BackendError(
              "lobsterai_catalog_unavailable",
              "LobsterAI 云端查询辅助进程返回异常。",
              error?.message ? "lobsterai_helper_error" : "lobsterai_helper_invalid",
            ),
          );
        }
      },
    );
    child.stdin?.end(JSON.stringify(input));
  });
}

function deriveOwnerScopedSession(options: any): string {
  const raw =
    options?.sessionKey ||
    options?.conversationId ||
    options?.ownerId ||
    options?.requestId;
  if (typeof raw === "string" && raw.trim()) {
    const digest = createHash("sha256")
      .update(`cortex-lobsterai:${raw.trim()}`)
      .digest("hex")
      .slice(0, 32);
    return `cortex-${digest}`;
  }
  return `cortex-${randomUUID()}`;
}

export class LobsterAIClient {
  private deps: LobsterAIDiscoveryDeps & {
    fetch?: typeof fetch;
    inspectHelper?: (input: {
      mode: "all" | "models" | "credits";
      appVersion?: string | null;
      dataDir?: string;
      platform?: NodeJS.Platform;
    }) => Promise<any>;
  };
  private cachedInspect: { value: LobsterAIInspectResult; until: number } | null =
    null;
  private pendingInspect: Promise<LobsterAIInspectResult> | null = null;
  private modelMap = new Map<string, LobsterAIModelCatalogEntry>();

  constructor(
    deps: LobsterAIDiscoveryDeps & {
      fetch?: typeof fetch;
      inspectHelper?: (input: {
        mode: "all" | "models" | "credits";
        appVersion?: string | null;
        dataDir?: string;
        platform?: NodeJS.Platform;
      }) => Promise<any>;
    } = {},
  ) {
    this.deps = deps;
  }

  invalidate() {
    this.cachedInspect = null;
    this.pendingInspect = null;
  }

  modelLimits(model: string): { context: number; output: number } | null {
    return this.modelMap.get(model)?.limits ?? null;
  }

  modelEntry(model: string): LobsterAIModelCatalogEntry | undefined {
    return this.modelMap.get(model);
  }

  resolveThinkingOptions(model: string, effort: unknown) {
    return resolveLobsterAIThinkingOptions(this.modelMap.get(model), effort);
  }

  async inspect(refresh = false): Promise<LobsterAIInspectResult> {
    if (!refresh && this.cachedInspect && this.cachedInspect.until > Date.now()) {
      return this.cachedInspect.value;
    }
    if (this.pendingInspect) return this.pendingInspect;

    const work = (async (): Promise<LobsterAIInspectResult> => {
      const platform = this.deps.platform ?? process.platform;
      if (platform !== "darwin" && platform !== "win32") {
        throw new BackendError(
          "lobsterai_unavailable",
          "LobsterAI 桌面端仅支持 macOS 和 Windows。",
          "lobsterai_unsupported_platform",
        );
      }
      const executable = findLobsterAIExecutable(this.deps);
      if (!executable) {
        throw new BackendError(
          "lobsterai_unavailable",
          "未发现已安装的 LobsterAI 官方桌面客户端。",
          "lobsterai_not_installed",
        );
      }
      const appVersion = await readLobsterAIDesktopVersion(this.deps);
      const helperFn =
        this.deps.inspectHelper ??
        ((inp) => runInspectHelper(inp, this.deps.env));
      const raw = await helperFn({
        mode: "all",
        appVersion,
        dataDir: this.deps.dataDir,
        platform: this.deps.platform,
      });

      const loginRequired = raw?.loginRequired === true;
      const models: LobsterAIModelCatalogEntry[] = Array.isArray(raw?.models)
        ? raw.models.map(mapCatalogModel)
        : [];
      for (const m of models) {
        this.modelMap.set(m.id, m);
      }

      const value: LobsterAIInspectResult = {
        loginRequired,
        models: loginRequired ? [] : models,
        credits: loginRequired ? null : (raw?.credits ?? null),
        checkedAt:
          typeof raw?.checkedAt === "string"
            ? raw.checkedAt
            : new Date().toISOString(),
      };
      this.cachedInspect = {
        value,
        until: Date.now() + (loginRequired ? 15_000 : 60_000),
      };
      return value;
    })();

    this.pendingInspect = work;
    try {
      return await work;
    } finally {
      this.pendingInspect = null;
    }
  }

  async models(refresh = false): Promise<LobsterAIModelCatalogEntry[]> {
    const res = await this.inspect(refresh);
    if (res.loginRequired) {
      throw new BackendError(
        "lobsterai_login_required",
        "请先在 LobsterAI 官方桌面客户端登录账号。",
        "lobsterai_login_required",
      );
    }
    return res.models;
  }

  async credits(refresh = false): Promise<LobsterAICreditsSnapshot> {
    const res = await this.inspect(refresh);
    return {
      loginRequired: res.loginRequired,
      credits: res.credits,
      checkedAt: res.checkedAt,
    };
  }

  async chat(
    body: Record<string, any>,
    signal: AbortSignal,
    options: any = {},
  ): Promise<Response> {
    const fetchImpl = this.deps.fetch ?? fetch;
    const sessionHeader = deriveOwnerScopedSession(options);

    const sendLoopback = async (endpoint: {
      tokenProxyPort: number;
      proxyToken: string;
    }) => {
      // Strictly connect ONLY to 127.0.0.1
      const url = `http://127.0.0.1:${endpoint.tokenProxyPort}/v1/chat/completions`;
      return fetchImpl(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${endpoint.proxyToken}`,
          "Content-Type": "application/json",
          Accept: "text/event-stream",
          "x-lobsterai-session": sessionHeader,
        },
        body: JSON.stringify(body),
        redirect: "error",
        credentials: "omit",
        signal,
      });
    };

    const sendDirect = async () => {
      const readTokenFn =
        this.deps.readAccessToken ?? readLobsterAIAccessToken;
      let tokenRes: LobsterAIAccessTokenResult;
      try {
        tokenRes = await readTokenFn({
          dataDir: this.deps.dataDir,
          platform: this.deps.platform,
          env: this.deps.env,
        });
      } catch {
        throw new BackendError(
          "lobsterai_unavailable",
          "无法安全读取 LobsterAI 本地登录凭证，请检查官方桌面客户端状态。",
          "lobsterai_token_unreadable",
        );
      }
      if (!tokenRes?.ok || !tokenRes.accessToken) {
        throw new BackendError(
          "lobsterai_login_required",
          "请先在 LobsterAI 官方桌面客户端登录账号。",
          "lobsterai_login_required",
        );
      }
      const appVersion =
        (await readLobsterAIDesktopVersion(this.deps)) ?? "0.0.0";
      return fetchImpl(LOBSTERAI_DIRECT_API_URL, {
        method: "POST",
        headers: {
          ...(tokenRes.accountContextHeaders ?? {}),
          Authorization: `Bearer ${tokenRes.accessToken}`,
          "Content-Type": "application/json",
          Accept: "text/event-stream",
          "X-LobsterAI-Client-Capabilities": LOBSTERAI_CLIENT_CAPABILITIES,
          "X-LobsterAI-Client-Version": appVersion,
          "x-lobsterai-session": sessionHeader,
        },
        body: JSON.stringify(body),
        redirect: "error",
        credentials: "omit",
        signal,
      });
    };

    let firstEndpoint: {
      executable: string;
      appVersion: string | null;
      tokenProxyPort: number;
      proxyToken: string;
    } | null = null;
    try {
      firstEndpoint = await resolveVerifiedLoopback(this.deps);
    } catch (err: any) {
      // Preserve installation and platform errors; fall back to read-only direct
      // cloud API only when LobsterAI is installed but not currently running.
      if (
        err instanceof BackendError &&
        (err.reason === "lobsterai_not_installed" ||
          err.reason === "lobsterai_unsupported_platform")
      ) {
        throw err;
      }
    }

    if (!firstEndpoint) {
      return sendDirect();
    }

    const firstResp = await sendLoopback(firstEndpoint);

    // On HTTP 401, re-read loopback-state.json once and retry once; no infinite retry.
    if (firstResp.status === 401) {
      await firstResp.body?.cancel?.();
      const refreshedEndpoint = await resolveVerifiedLoopback(this.deps);
      return sendLoopback(refreshedEndpoint);
    }

    return firstResp;
  }
}

export const lobsterAIClient = new LobsterAIClient();

export async function inspectLobsterAI(refresh = false) {
  const result = await lobsterAIClient.inspect(refresh);
  return {
    loginRequired: result.loginRequired,
    models: result.models,
  };
}

export async function lobsterAIModels(refresh = false) {
  return lobsterAIClient.models(refresh);
}
