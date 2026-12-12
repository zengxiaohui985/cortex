import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { VALID_EFFORTS } from "../core/config.ts";
import { resolveCliSpawn } from "../core/platform.ts";
import { BackendError } from "./error.ts";

export type DoubaoReasoningEffortOption = {
  reasoningEffort: string;
};

export type DoubaoModelCatalogEntry = {
  id: string;
  name: string;
  displayName: string;
  isDefault: boolean;
  isAuto: boolean;
  efforts: string[];
  reasoningEfforts: DoubaoReasoningEffortOption[];
  defaultEffort: string | null;
  inputModalities: string[];
  capabilities: {
    images: boolean;
    reasoning: boolean;
    tools: boolean;
  };
};

export type DoubaoInspectResult = {
  loginRequired: boolean;
  models: DoubaoModelCatalogEntry[];
  checkedAt: string;
};

export type DoubaoDiscoveryOptions = {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  exists?: (p: string) => boolean;
};

/**
 * Only models explicitly verified for isolated batch vision execution may
 * advertise image capability when CORTEX_DOUBAO_IMAGE=1 is enabled.
 */
export const DOUBAO_VERIFIED_IMAGE_MODELS = new Set<string>(["5101"]);

export function isDoubaoExecutionEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return env.CORTEX_DOUBAO_EXECUTION === "1";
}

export function isDoubaoImageEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return env.CORTEX_DOUBAO_IMAGE === "1";
}

const ALLOWED_CLI_ENV_KEYS = [
  "HOME",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "PATH",
  "Path",
  "PATHEXT",
  "SystemRoot",
  "SYSTEMROOT",
  "ComSpec",
  "COMSPEC",
  "WINDIR",
  "TEMP",
  "TMP",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "all_proxy",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
] as const;

const VALID_EFFORT_SET = new Set<string>(VALID_EFFORTS);

/**
 * Build a sanitized environment for official Doubao CLI child processes.
 * Strips Cortex gateway/admin keys and unrelated provider credentials while
 * preserving OS paths, user login directories, and proxy settings.
 */
export function buildDoubaoEnv(
  sourceEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ALLOWED_CLI_ENV_KEYS) {
    if (sourceEnv[key] !== undefined) {
      env[key] = sourceEnv[key];
    }
  }
  return env;
}

function findOnPath(
  names: string[],
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  exists: (p: string) => boolean,
): string | null {
  const pathVal = env.PATH || env.Path || "";
  const sep = platform === "win32" ? ";" : delimiter;
  for (const rawDir of pathVal.split(sep)) {
    const dir = platform === "win32" ? rawDir.replace(/^"|"$/g, "") : rawDir;
    if (!dir) continue;
    for (const name of names) {
      const candidate = join(dir, name);
      if (exists(candidate)) return candidate;
    }
  }
  return null;
}

export function findDoubaoBinary(
  options: DoubaoDiscoveryOptions = {},
): string | null {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const exists = options.exists ?? existsSync;

  const explicit = env.CORTEX_DOUBAO_CLI?.trim();
  if (explicit) {
    return exists(explicit) ? explicit : null;
  }

  if (platform === "win32") {
    const fromPath = findOnPath(
      ["doubao.cmd", "doubao.exe", "doubao"],
      env,
      platform,
      exists,
    );
    if (fromPath) return fromPath;
    const appData = env.APPDATA || "";
    const localApp = env.LOCALAPPDATA || "";
    const known = [
      appData && join(appData, "npm", "doubao.cmd"),
      appData && join(appData, "npm", "doubao.exe"),
      localApp && join(localApp, "Programs", "doubao", "doubao.exe"),
    ].filter(Boolean) as string[];
    for (const p of known) {
      if (exists(p)) return p;
    }
    return null;
  }

  const fromPath = findOnPath(["doubao"], env, platform, exists);
  if (fromPath) return fromPath;

  const home = env.HOME || homedir();
  const dirs =
    platform === "darwin"
      ? [
          "/opt/homebrew/bin",
          "/usr/local/bin",
          join(home, ".npm-global", "bin"),
          join(home, ".local", "bin"),
        ]
      : [
          "/usr/local/bin",
          join(home, ".npm-global", "bin"),
          join(home, ".local", "bin"),
        ];
  for (const dir of dirs) {
    const candidate = join(dir, "doubao");
    if (exists(candidate)) return candidate;
  }
  return null;
}

function cleanString(v: unknown, max = 180): string | null {
  if (typeof v !== "string") return null;
  const s = v.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  return s ? s.slice(0, max) : null;
}

export function parseDoubaoModelList(
  stdout: string,
  options: { imageEnabled?: boolean } = {},
): DoubaoModelCatalogEntry[] {
  let parsed: any;
  try {
    parsed = JSON.parse(stdout.trim());
  } catch {
    throw new BackendError(
      "doubao_catalog_unavailable",
      "豆包 CLI 模型目录输出格式无效。",
      "catalog_incompatible",
    );
  }

  if (
    !parsed ||
    typeof parsed !== "object" ||
    parsed.is_error === true ||
    parsed.subtype !== "success" ||
    !Array.isArray(parsed.result?.models)
  ) {
    const errText = JSON.stringify(parsed).toLowerCase();
    if (errText.includes("login_required") || errText.includes("unauthorized")) {
      throw new BackendError(
        "doubao_login_required",
        "请先在终端运行 doubao login 扫码登录豆包 CLI。",
        "login_required",
      );
    }
    throw new BackendError(
      "doubao_catalog_unavailable",
      "豆包 CLI 未返回有效的模型目录。",
      "catalog_incompatible",
    );
  }

  const imageEnabled = options.imageEnabled ?? isDoubaoImageEnabled();
  const seen = new Set<string>();
  const out: DoubaoModelCatalogEntry[] = [];
  for (const raw of parsed.result.models) {
    if (!raw || typeof raw !== "object") continue;
    // Strictly require string ID; never coerce large numeric IDs.
    if (typeof raw.id !== "string") {
      throw new BackendError(
        "doubao_catalog_unavailable",
        "豆包 CLI 模型 ID 类型异常。",
        "catalog_incompatible",
      );
    }
    const id = cleanString(raw.id, 120);
    if (!id || seen.has(id)) {
      throw new BackendError(
        "doubao_catalog_unavailable",
        "豆包 CLI 模型目录存在空 ID 或重复 ID。",
        "catalog_incompatible",
      );
    }
    seen.add(id);

    const displayName = cleanString(raw.name, 180) ?? id;
    const efforts = Array.isArray(raw.efforts)
      ? raw.efforts
          .map((e: unknown) =>
            typeof e === "string" ? e.trim().toLowerCase() : "",
          )
          .filter((e: string) => VALID_EFFORT_SET.has(e))
      : [];
    const defaultEffortRaw =
      typeof raw.default_effort === "string"
        ? raw.default_effort.trim().toLowerCase()
        : null;
    const defaultEffort =
      defaultEffortRaw && efforts.includes(defaultEffortRaw)
        ? defaultEffortRaw
        : null;
    const isAuto = id === "9" || displayName.toLowerCase() === "auto";
    const supportsImage =
      imageEnabled && !isAuto && DOUBAO_VERIFIED_IMAGE_MODELS.has(id);

    out.push({
      id,
      name: displayName,
      displayName,
      isDefault: raw.is_default === true,
      isAuto,
      efforts,
      reasoningEfforts: efforts.map((e: string) => ({ reasoningEffort: e })),
      defaultEffort,
      inputModalities: supportsImage ? ["text", "image"] : ["text"],
      capabilities: {
        images: supportsImage,
        reasoning: efforts.length > 0,
        tools: false,
      },
    });
  }
  return out;
}

export type DoubaoExecFn = (
  binary: string,
  args: string[],
  options: { timeoutMs: number; env: NodeJS.ProcessEnv },
) => Promise<{ exitCode: number; stdout: string; stderr: string }>;

function defaultExecDoubao(
  binary: string,
  args: string[],
  options: { timeoutMs: number; env: NodeJS.ProcessEnv },
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const resolved = resolveCliSpawn(binary, args, { env: options.env });
    execFile(
      resolved.command,
      resolved.args,
      {
        env: options.env,
        timeout: options.timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
      },
      (error: any, stdout: string, stderr: string) => {
        if (error && error.killed) {
          reject(
            new BackendError(
              "upstream_timeout",
              "豆包 CLI 命令执行超时。",
              "doubao_cli_timeout",
            ),
          );
          return;
        }
        const exitCode =
          typeof error?.code === "number"
            ? error.code
            : error
              ? 1
              : 0;
        resolve({
          exitCode,
          stdout: String(stdout ?? ""),
          stderr: String(stderr ?? ""),
        });
      },
    );
  });
}

function isLoginFailure(exitCode: number, stdout: string, stderr: string): boolean {
  const combined = `${stdout}\n${stderr}`.toLowerCase();
  if (combined.includes("login_required") || combined.includes("not logged in")) {
    return true;
  }
  return exitCode === 4 && (combined.includes("login") || combined.includes("auth") || combined.trim() === "");
}

export class DoubaoClient {
  private deps: DoubaoDiscoveryOptions & { exec?: DoubaoExecFn };
  private cachedInspect: { value: DoubaoInspectResult; until: number } | null =
    null;
  private pendingInspect: Promise<DoubaoInspectResult> | null = null;
  private modelMap = new Map<string, DoubaoModelCatalogEntry>();
  private lastBinary: string | null = null;
  private _generation = 0;

  constructor(deps: DoubaoDiscoveryOptions & { exec?: DoubaoExecFn } = {}) {
    this.deps = deps;
  }

  get generation(): number {
    return this._generation;
  }

  invalidate() {
    this._generation++;
    this.cachedInspect = null;
    this.pendingInspect = null;
    this.modelMap.clear();
  }

  resolveBinary(): string {
    const bin = findDoubaoBinary(this.deps);
    if (!bin) {
      throw new BackendError(
        "doubao_unavailable",
        "未找到豆包官方 CLI，请自行安装 @bytedance/doubao-cli 或在渠道管理中指定路径。",
        "client_not_found",
      );
    }
    if (this.lastBinary && this.lastBinary !== bin) {
      this.invalidate();
    }
    this.lastBinary = bin;
    return bin;
  }

  modelEntry(modelId: string): DoubaoModelCatalogEntry | undefined {
    return this.modelMap.get(modelId);
  }

  modelLimits(_modelId: string): { context: number; output: number } | null {
    // CLI does not expose authoritative context/output windows; leave unknown.
    return null;
  }

  async version(): Promise<string | null> {
    const bin = findDoubaoBinary(this.deps);
    if (!bin) return null;
    const execFn = this.deps.exec ?? defaultExecDoubao;
    try {
      const res = await execFn(bin, ["--version"], {
        timeoutMs: 5000,
        env: buildDoubaoEnv(this.deps.env),
      });
      if (res.exitCode !== 0) return null;
      return res.stdout.match(/\d+\.\d+[^\s]*/)?.[0] ?? null;
    } catch {
      return null;
    }
  }

  async inspect(refresh = false): Promise<DoubaoInspectResult> {
    const bin = this.resolveBinary();
    if (!refresh && this.cachedInspect && this.cachedInspect.until > Date.now()) {
      return this.cachedInspect.value;
    }
    if (this.pendingInspect) return this.pendingInspect;

    const work = (async (): Promise<DoubaoInspectResult> => {
      const execFn = this.deps.exec ?? defaultExecDoubao;
      const env = buildDoubaoEnv(this.deps.env);
      const checkedAt = new Date().toISOString();

      if (refresh) {
        const authRes = await execFn(bin, ["auth", "status", "--verify"], {
          timeoutMs: 10000,
          env,
        });
        if (authRes.exitCode !== 0) {
          if (isLoginFailure(authRes.exitCode, authRes.stdout, authRes.stderr)) {
            this._generation++;
            const value: DoubaoInspectResult = {
              loginRequired: true,
              models: [],
              checkedAt,
            };
            this.cachedInspect = { value, until: Date.now() + 15_000 };
            return value;
          }
          throw new BackendError(
            "doubao_unavailable",
            "豆包 CLI 登录状态校验失败，请检查网络或重新登录。",
            "doubao_auth_check_failed",
          );
        }
      }

      const listRes = await execFn(bin, ["model", "list", "--json"], {
        timeoutMs: 12000,
        env,
      });
      if (listRes.exitCode !== 0) {
        if (isLoginFailure(listRes.exitCode, listRes.stdout, listRes.stderr)) {
          this._generation++;
          const value: DoubaoInspectResult = {
            loginRequired: true,
            models: [],
            checkedAt,
          };
          this.cachedInspect = { value, until: Date.now() + 15_000 };
          return value;
        }
        throw new BackendError(
          "doubao_catalog_unavailable",
          "豆包 CLI 获取模型目录失败。",
          "doubao_catalog_unavailable",
        );
      }

      let models: DoubaoModelCatalogEntry[];
      try {
        models = parseDoubaoModelList(listRes.stdout, {
          imageEnabled: isDoubaoImageEnabled(this.deps.env ?? process.env),
        });
      } catch (err: any) {
        if (err?.code === "doubao_login_required") {
          this._generation++;
          const value: DoubaoInspectResult = {
            loginRequired: true,
            models: [],
            checkedAt,
          };
          this.cachedInspect = { value, until: Date.now() + 15_000 };
          return value;
        }
        throw err;
      }

      this.modelMap.clear();
      for (const m of models) {
        this.modelMap.set(m.id, m);
      }
      const value: DoubaoInspectResult = {
        loginRequired: false,
        models,
        checkedAt,
      };
      this.cachedInspect = { value, until: Date.now() + 60_000 };
      return value;
    })();

    this.pendingInspect = work;
    try {
      return await work;
    } finally {
      this.pendingInspect = null;
    }
  }

  async models(refresh = false): Promise<DoubaoModelCatalogEntry[]> {
    const res = await this.inspect(refresh);
    if (res.loginRequired) {
      throw new BackendError(
        "doubao_login_required",
        "请先在终端运行 doubao login 扫码登录豆包 CLI。",
        "login_required",
      );
    }
    return res.models;
  }
}

export const doubaoClient = new DoubaoClient();

export async function verifyDoubaoBinary(): Promise<string | null> {
  return doubaoClient.version();
}

export async function inspectDoubao(refresh = false) {
  const res = await doubaoClient.inspect(refresh);
  return {
    loginRequired: res.loginRequired,
    models: res.models,
  };
}

export async function doubaoModels(refresh = false) {
  return doubaoClient.models(refresh);
}
