import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { promisify } from "node:util";
import { resolveCliSpawn } from "../core/platform.ts";
import { normalizeUsage } from "../core/usage.ts";
import type { QuotaData, QuotaGroup, QuotaWindow } from "../core/quota.ts";
import { BackendError } from "./error.ts";

export type NormalizedUsage = NonNullable<ReturnType<typeof normalizeUsage>>;

const execFileAsync = promisify(execFile);

const MAX_STDERR_BYTES = 16 * 1024;
const MAX_LINE_BYTES = 4 * 1024 * 1024;
const DEFAULT_RPC_TIMEOUT_MS = 30_000;
const DEFAULT_INIT_TIMEOUT_MS = 30_000;
const DEFAULT_MODELS_TIMEOUT_MS = 20_000;
const DEFAULT_USAGE_TIMEOUT_MS = 20_000;

export const AGY_DENY_RULES = [
  "read_file(*)",
  "write_file(*)",
  "command(*)",
  "read_url(*)",
  "execute_url(*)",
  "download_url(*)",
  "mcp(*)",
] as const;

export type AgyModelEntry = {
  id: string;
  name: string;
  inputModalities: string[];
  source: "client_catalog";
  verification: "declared";
};

export type AgyPromptBlock =
  | { type: "text"; text: string }
  | { type: "image"; mimeType: string; data: string }
  | { type: "audio"; mimeType: string; data: string };

export type AgyAcpHooks = {
  onDelta?: (chunk: string) => void;
  onReasoning?: (chunk: string) => void;
  onUsage?: (usage: NormalizedUsage) => void;
  onStage?: (stage: string) => void;
  onInputStats?: (stats: Record<string, number>) => void;
};

export type AgyAcpTurnResult = {
  content: string;
  reasoning: string;
  stopReason: string;
  usage: NormalizedUsage | null;
};

export type AgySpawnFn = (
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; windowsHide: boolean },
) => ChildProcess;

type PendingRpc = {
  resolve: (value: any) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

function defaultSpawn(
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; windowsHide: boolean },
): ChildProcess {
  return spawn(command, args, {
    cwd: options.cwd,
    env: options.env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: options.windowsHide,
  });
}

function stripAnsi(text: string): string {
  return text
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\r/g, "\n");
}

function findOnPath(
  names: string[],
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  exists: (p: string) => boolean = existsSync,
): string | undefined {
  const pathVal = env.PATH || env.Path || "";
  const sep = platform === "win32" ? ";" : ":";
  for (const dir of pathVal.split(sep).filter(Boolean)) {
    for (const name of names) {
      const full = join(dir, name);
      if (exists(full)) return full;
    }
  }
  return undefined;
}

export function locateAgyBinary(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  exists: (p: string) => boolean = existsSync,
): string | undefined {
  const override = env.CORTEX_ANTIGRAVITY_BIN?.trim();
  if (override) {
    return exists(override) ? override : override;
  }
  if (platform === "win32") {
    const fromPath = findOnPath(
      ["agy.exe", "agy.cmd", "agy.bat", "agy"],
      env,
      platform,
      exists,
    );
    if (fromPath) return fromPath;
    const home = env.USERPROFILE || homedir();
    const localApp = env.LOCALAPPDATA || "";
    const appData = env.APPDATA || "";
    const candidates = [
      home && join(home, ".local", "bin", "agy.exe"),
      localApp && join(localApp, "Programs", "antigravity", "agy.exe"),
      localApp && join(localApp, "Programs", "Antigravity", "agy.exe"),
      appData && join(appData, "npm", "agy.cmd"),
    ].filter(Boolean) as string[];
    return candidates.find((c) => exists(c));
  }
  const fromPath = findOnPath(["agy"], env, platform, exists);
  if (fromPath) return fromPath;
  const home = env.HOME || homedir();
  const candidates = [
    home && join(home, ".local", "bin", "agy"),
    "/opt/homebrew/bin/agy",
    "/usr/local/bin/agy",
    "/usr/bin/agy",
  ].filter(Boolean) as string[];
  return candidates.find((c) => exists(c));
}

export function buildAgyEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  const allow = [
    "PATH",
    "Path",
    "HOME",
    "USERPROFILE",
    "HOMEDRIVE",
    "HOMEPATH",
    "APPDATA",
    "LOCALAPPDATA",
    "TMPDIR",
    "TEMP",
    "TMP",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TERM",
    "SYSTEMROOT",
    "SystemRoot",
    "WINDIR",
    "COMSPEC",
    "ComSpec",
    "PATHEXT",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_CACHE_HOME",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "no_proxy",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "NODE_EXTRA_CA_CERTS",
    "GOOGLE_APPLICATION_CREDENTIALS",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
  ];
  for (const key of allow) {
    if (typeof baseEnv[key] === "string" && baseEnv[key] !== "") {
      env[key] = baseEnv[key];
    }
  }
  env.NO_COLOR = "1";
  return env;
}

export async function verifyAgyBinary(
  binaryPath?: string,
): Promise<string | null> {
  const bin = binaryPath ?? locateAgyBinary();
  if (!bin) return null;
  try {
    const target = resolveCliSpawn(bin, ["--version"]);
    const { stdout } = await execFileAsync(target.command, target.args, {
      timeout: 5000,
      windowsHide: true,
      maxBuffer: 8192,
      env: buildAgyEnv(),
    });
    return stripAnsi(stdout).match(/\d+\.\d+[^\s]*/)?.[0] ?? null;
  } catch {
    return null;
  }
}

export function parseAgyModelsOutput(raw: string): AgyModelEntry[] {
  const clean = stripAnsi(raw);
  const models: AgyModelEntry[] = [];
  const seen = new Set<string>();
  for (const line of clean.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (
      /^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/.test(trimmed) ||
      /^Fetching\b/i.test(trimmed) ||
      /^Available\b/i.test(trimmed) ||
      /^Error\b/i.test(trimmed)
    )
      continue;
    const tabParts = trimmed.split("\t").map((s) => s.trim());
    let id = "";
    let name = "";
    if (tabParts.length >= 2 && /^[a-z0-9][a-z0-9._-]{2,}$/.test(tabParts[0])) {
      id = tabParts[0];
      name = tabParts[1];
    } else {
      const match = trimmed.match(/^([a-z0-9][a-z0-9._-]{2,})\s{2,}(.+)$/);
      if (!match) continue;
      id = match[1].trim();
      name = match[2].trim();
    }
    if (!id || seen.has(id)) continue;
    seen.add(id);
    models.push({
      id,
      name: name || id,
      inputModalities: ["text", "image"],
      source: "client_catalog",
      verification: "declared",
    });
  }
  return models;
}

export function parseAgyAvailableModels(list: unknown): AgyModelEntry[] {
  if (!Array.isArray(list)) return [];
  const models: AgyModelEntry[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const id =
      typeof (item as any).modelId === "string"
        ? (item as any).modelId.trim()
        : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const name =
      typeof (item as any).name === "string" && (item as any).name.trim()
        ? (item as any).name.trim()
        : id;
    models.push({
      id,
      name,
      inputModalities: ["text", "image"],
      source: "client_catalog",
      verification: "declared",
    });
  }
  return models;
}

/**
 * Normalize Antigravity ACP turnUsage / result.usage into Cortex NormalizedUsage.
 * Verified on agy 1.5.30:
 *   inputTokens      = uncached input tokens (excludes cachedReadTokens)
 *   cachedReadTokens = cached read input tokens
 *   outputTokens     = total output tokens (includes thoughtTokens)
 *   thoughtTokens    = reasoning/thinking subset of outputTokens
 *   totalTokens      = inputTokens + cachedReadTokens + outputTokens
 */
export function normalizeAgyUsage(raw: any): NormalizedUsage | null {
  if (!raw || typeof raw !== "object") return null;
  const uncachedInput =
    typeof raw.inputTokens === "number" && Number.isFinite(raw.inputTokens)
      ? Math.max(0, Math.round(raw.inputTokens))
      : undefined;
  const cachedRead =
    typeof raw.cachedReadTokens === "number" &&
    Number.isFinite(raw.cachedReadTokens)
      ? Math.max(0, Math.round(raw.cachedReadTokens))
      : 0;
  const outputTokens =
    typeof raw.outputTokens === "number" && Number.isFinite(raw.outputTokens)
      ? Math.max(0, Math.round(raw.outputTokens))
      : undefined;
  const thoughtTokens =
    typeof raw.thoughtTokens === "number" && Number.isFinite(raw.thoughtTokens)
      ? Math.max(0, Math.round(raw.thoughtTokens))
      : undefined;
  const totalInput =
    uncachedInput !== undefined
      ? uncachedInput + cachedRead
      : cachedRead > 0
        ? cachedRead
        : undefined;
  const totalTokens =
    typeof raw.totalTokens === "number" && Number.isFinite(raw.totalTokens)
      ? Math.max(0, Math.round(raw.totalTokens))
      : totalInput !== undefined && outputTokens !== undefined
        ? totalInput + outputTokens
        : undefined;
  if (
    totalInput === undefined &&
    outputTokens === undefined &&
    totalTokens === undefined
  )
    return null;
  return normalizeUsage(
    {
      inputTokens: totalInput,
      outputTokens,
      cachedInputTokens: cachedRead > 0 ? cachedRead : undefined,
      reasoningOutputTokens:
        thoughtTokens !== undefined && thoughtTokens > 0
          ? thoughtTokens
          : undefined,
      totalTokens,
    },
    "antigravity-client",
  );
}

function parseUsageResetDate(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  // Format like "2026-12-20 06:42 CST" or ISO string
  const m = trimmed.match(
    /^(\d{4})-(\d{2})-(\d{2})\s+(\d{2}):(\d{2})(?::(\d{2}))?(?:\s+([A-Z]{2,5}))?$/,
  );
  if (m) {
    const [, y, mo, d, h, mi, s = "00", tz] = m;
    const offset =
      tz === "CST"
        ? "+08:00"
        : tz === "UTC" || tz === "GMT"
          ? "Z"
          : tz === "PST"
            ? "-08:00"
            : tz === "PDT"
              ? "-07:00"
              : tz === "EST"
                ? "-05:00"
                : tz === "EDT"
                  ? "-04:00"
                  : tz === "JST"
                    ? "+09:00"
                    : "";
    const iso = `${y}-${mo}-${d}T${h}:${mi}:${s}${offset}`;
    const ms = Date.parse(iso);
    if (Number.isFinite(ms)) return new Date(ms).toISOString();
  }
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

export function parseAgyUsageOutput(raw: string): QuotaData {
  const clean = stripAnsi(raw);
  const groupMap = new Map<string, QuotaWindow[]>();
  for (const line of clean.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || /^Quota:?$/i.test(trimmed) || /^Fetching\b/i.test(trimmed))
      continue;
    let groupName = "";
    let windowName = "";
    let pctStr = "";
    let resetRaw = "";
    if (trimmed.includes("\t")) {
      const cols = trimmed.split("\t").map((s) => s.trim());
      if (cols.length < 3) continue;
      const pctMatch = cols[2].match(/^(\d+(?:\.\d+)?)%$/);
      if (!pctMatch) continue;
      groupName = cols[0];
      windowName = cols[1];
      pctStr = pctMatch[1];
      resetRaw = cols[3] ?? "";
    } else {
      const match = trimmed.match(
        /^(.+?)\s{2,}(.+?Limit Remaining)\s+(\d+(?:\.\d+)?)%(?:\s+(.*))?$/i,
      );
      if (!match) continue;
      groupName = match[1].trim();
      windowName = match[2].trim();
      pctStr = match[3];
      resetRaw = (match[4] ?? "").trim();
    }
    const pct = Math.max(0, Math.min(100, Math.round(Number(pctStr))));
    const isWeekly = /weekly/i.test(windowName);
    const isFiveHour = /five\s*hour|5\s*h/i.test(windowName);
    const windowMinutes = isFiveHour ? 300 : isWeekly ? 10080 : null;
    const label = isFiveHour ? "5小时" : isWeekly ? "每周" : windowName;
    const windows = groupMap.get(groupName) ?? [];
    windows.push({
      id: `${groupName.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${isFiveHour ? "5h" : isWeekly ? "weekly" : windows.length}`,
      label,
      windowMinutes,
      remainingPercent: pct,
      remainingAmount: null,
      resetsAt: parseUsageResetDate(resetRaw),
      disabled: false,
    });
    groupMap.set(groupName, windows);
  }
  const groups: QuotaGroup[] = [];
  for (const [name, windows] of groupMap) {
    const id = name.toLowerCase().replace(/[^a-z0-9]+/g, "-");
    groups.push({
      id,
      name,
      plan: null,
      windows,
    });
  }
  return { groups };
}

export async function readAntigravityCliQuota(
  binaryPath?: string,
): Promise<QuotaData> {
  const bin = binaryPath ?? locateAgyBinary();
  if (!bin)
    throw new BackendError(
      "client_not_found",
      "未找到 Antigravity CLI (agy)，请安装并运行 agy login 登录。",
    );
  const target = resolveCliSpawn(bin, ["usage"]);
  try {
    const { stdout } = await execFileAsync(target.command, target.args, {
      timeout: DEFAULT_USAGE_TIMEOUT_MS,
      windowsHide: true,
      maxBuffer: 256 * 1024,
      env: buildAgyEnv(),
    });
    return parseAgyUsageOutput(stdout);
  } catch (err: any) {
    throw new BackendError(
      "quota_unavailable",
      err?.killed ? "agy usage 查询超时" : "Antigravity CLI 额度查询失败",
    );
  }
}

export async function listAgyCliModels(
  binaryPath?: string,
): Promise<AgyModelEntry[]> {
  const bin = binaryPath ?? locateAgyBinary();
  if (!bin)
    throw new BackendError(
      "client_not_found",
      "未找到 Antigravity CLI (agy)，请安装并运行 agy login 登录。",
    );
  const target = resolveCliSpawn(bin, ["models"]);
  try {
    const { stdout, stderr } = await execFileAsync(target.command, target.args, {
      timeout: DEFAULT_MODELS_TIMEOUT_MS,
      windowsHide: true,
      maxBuffer: 256 * 1024,
      env: buildAgyEnv(),
    });
    const combined = `${stdout ?? ""}\n${stderr ?? ""}`;
    if (/not logged in|login required|unauthenticated|sign in/i.test(combined)) {
      throw new BackendError(
        "local_auth_unavailable",
        "Antigravity CLI 尚未登录，请先运行 agy login。",
      );
    }
    const parsed = parseAgyModelsOutput(stdout ?? "");
    if (parsed.length > 0) return parsed;
  } catch (err) {
    if (err instanceof BackendError) throw err;
  }

  // Fallback: probe via ACP session/new if `agy models` returned empty
  const session = await AgyAcpSession.open({ binaryPath: bin });
  try {
    const models = session.availableModels;
    if (!models.length) {
      throw new BackendError(
        "invalid_upstream_response",
        "Antigravity CLI 未返回可用模型目录。",
      );
    }
    return models;
  } finally {
    await session.close();
  }
}

async function cleanupAgyConversationFiles(
  homeDir: string,
  sessionId?: string,
  cliDirPath?: string,
) {
  if (cliDirPath) {
    await rm(cliDirPath, { recursive: true, force: true }).catch(() => {});
  }
  if (!sessionId || !/^[a-zA-Z0-9_-]{8,128}$/.test(sessionId)) return;
  const convDir = join(homeDir, ".gemini", "antigravity-cli", "conversations");
  try {
    const entries = await readdir(convDir);
    await Promise.allSettled(
      entries
        .filter((name) => name === sessionId || name.startsWith(`${sessionId}.`))
        .map((name) =>
          rm(join(convDir, name), { recursive: true, force: true }).catch(
            () => {},
          ),
        ),
    );
  } catch {
    // Ignore if conversations directory does not exist.
  }
}

export class AgyAcpSession {
  readonly sessionId: string;
  readonly availableModels: AgyModelEntry[];
  readonly pid: number | undefined;
  private currentModelId: string;
  private proc: ChildProcess;
  private cwd: string;
  private cliDirPath: string;
  private homeDir: string;
  private nextId = 1;
  private pending = new Map<number, PendingRpc>();
  private stdoutDecoder = new StringDecoder("utf8");
  private stdoutBuffer = "";
  private stderrTail = "";
  private closed = false;
  private activeTurn: {
    content: string;
    reasoning: string;
    usage: NormalizedUsage | null;
    aborted: boolean;
    hooks: AgyAcpHooks;
    onAbortTurn: (err: Error, sendCancel: boolean) => void;
  } | null = null;

  private constructor(params: {
    proc: ChildProcess;
    cwd: string;
    cliDirPath: string;
    homeDir: string;
    sessionId: string;
    availableModels: AgyModelEntry[];
    currentModelId: string;
  }) {
    this.proc = params.proc;
    this.cwd = params.cwd;
    this.cliDirPath = params.cliDirPath;
    this.homeDir = params.homeDir;
    this.sessionId = params.sessionId;
    this.availableModels = params.availableModels;
    this.currentModelId = params.currentModelId;
    this.pid = params.proc.pid;
  }

  get isAlive(): boolean {
    return (
      !this.closed &&
      this.proc.exitCode === null &&
      this.proc.signalCode === null &&
      !this.proc.killed
    );
  }

  static async open(options: {
    binaryPath?: string;
    modelId?: string;
    signal?: AbortSignal;
    spawnFn?: AgySpawnFn;
    initTimeoutMs?: number;
  } = {}): Promise<AgyAcpSession> {
    options.signal?.throwIfAborted();
    const bin = options.binaryPath ?? locateAgyBinary();
    if (!bin) {
      throw new BackendError(
        "client_not_found",
        "未找到 Antigravity CLI (agy)，请安装并运行 agy login 登录。",
      );
    }
    const homeDir = process.env.HOME || process.env.USERPROFILE || homedir();
    const cliSub = `cortex-acp-${process.pid}-${randomBytes(6).toString("hex")}`;
    const cliDirPath = join(homeDir, ".gemini", "antigravity-cli", cliSub);
    const cwd = await mkdtemp(join(tmpdir(), "cortex-agy-acp-"));

    try {
      await mkdir(cliDirPath, { recursive: true });
      await writeFile(
        join(cliDirPath, "settings.json"),
        JSON.stringify(
          {
            permissions: {
              preset: "Request Review",
              allow: [],
              ask: [],
              deny: [...AGY_DENY_RULES],
            },
          },
          null,
          2,
        ),
        "utf8",
      );

      const args = [
        "acp",
        "--cli_dir_name",
        cliSub,
        "--include-default-customizations=false",
        "--disable-telemetry",
      ];
      const spawnTarget = resolveCliSpawn(bin, args);
      const spawnFn = options.spawnFn ?? defaultSpawn;
      const proc = spawnFn(spawnTarget.command, spawnTarget.args, {
        cwd,
        env: buildAgyEnv(),
        windowsHide: true,
      });

      const session = new AgyAcpSession({
        proc,
        cwd,
        cliDirPath,
        homeDir,
        sessionId: "",
        availableModels: [],
        currentModelId: "",
      });
      session.attachStreams();

      const initTimeout = options.initTimeoutMs ?? DEFAULT_INIT_TIMEOUT_MS;
      const abort = () => {
        void session.close();
      };
      options.signal?.addEventListener("abort", abort, { once: true });
      try {
        await session.request(
          "initialize",
          {
            protocolVersion: 1,
            clientCapabilities: {
              fs: { readTextFile: false, writeTextFile: false },
              terminal: false,
            },
            clientInfo: { name: "cortex-gateway", version: "0.5.55" },
          },
          initTimeout,
        );
        const created = await session.request(
          "session/new",
          { cwd, mcpServers: [] },
          initTimeout,
        );
        const sid =
          typeof created?.sessionId === "string" ? created.sessionId : "";
        if (!sid) {
          throw new BackendError(
            "invalid_upstream_response",
            "Antigravity ACP 未返回有效 sessionId。",
          );
        }
        (session as any).sessionId = sid;
        (session as any).availableModels = parseAgyAvailableModels(
          created?.models?.availableModels,
        );
        session.currentModelId =
          typeof created?.models?.currentModelId === "string"
            ? created.models.currentModelId
            : "";

        if (options.modelId && options.modelId !== session.currentModelId) {
          await session.setModel(options.modelId, initTimeout);
        }
        return session;
      } catch (err) {
        await session.close();
        throw err;
      } finally {
        options.signal?.removeEventListener("abort", abort);
      }
    } catch (err) {
      await rm(cwd, { recursive: true, force: true }).catch(() => {});
      await rm(cliDirPath, { recursive: true, force: true }).catch(() => {});
      throw err;
    }
  }

  private attachStreams() {
    this.proc.stdout?.on("data", (chunk: Buffer) => {
      this.handleStdoutChunk(chunk);
    });
    this.proc.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      if (this.stderrTail.length < MAX_STDERR_BYTES) {
        this.stderrTail = (this.stderrTail + text).slice(-MAX_STDERR_BYTES);
      }
    });
    this.proc.once("error", (err) => {
      this.failAll(
        new BackendError(
          "local_rpc_unavailable",
          `Antigravity CLI 启动失败: ${err.message}`,
        ),
      );
    });
    this.proc.once("close", (code, sig) => {
      const authError =
        /not logged in|login required|unauthenticated|oauth/i.test(
          this.stderrTail,
        );
      this.failAll(
        authError
          ? new BackendError(
              "local_auth_unavailable",
              "Antigravity CLI 尚未登录或凭证已失效，请运行 agy login。",
            )
          : new BackendError(
              "local_rpc_failed",
              `Antigravity ACP 进程意外退出 (code=${code ?? "null"}, signal=${sig ?? "none"})`,
            ),
      );
    });
  }

  private handleStdoutChunk(chunk: Buffer) {
    this.stdoutBuffer += this.stdoutDecoder.write(chunk);
    let idx: number;
    while ((idx = this.stdoutBuffer.indexOf("\n")) >= 0) {
      const line = this.stdoutBuffer.slice(0, idx).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(idx + 1);
      if (!line) continue;
      if (Buffer.byteLength(line, "utf8") > MAX_LINE_BYTES) {
        this.failAll(
          new BackendError(
            "upstream_too_large",
            "Antigravity ACP 单帧响应超过大小限制。",
          ),
        );
        return;
      }
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      this.handleMessage(msg);
    }
    if (Buffer.byteLength(this.stdoutBuffer, "utf8") > MAX_LINE_BYTES) {
      this.failAll(
        new BackendError(
          "upstream_too_large",
          "Antigravity ACP 缓冲区超过单帧大小限制。",
        ),
      );
    }
  }

  private writeFrame(payload: object) {
    if (this.closed || !this.proc.stdin || this.proc.stdin.destroyed) {
      throw new BackendError(
        "local_rpc_unavailable",
        "Antigravity ACP 连接已关闭。",
      );
    }
    this.proc.stdin.write(JSON.stringify(payload) + "\n");
  }

  private request(
    method: string,
    params: object,
    timeoutMs = DEFAULT_RPC_TIMEOUT_MS,
  ): Promise<any> {
    if (!this.isAlive) {
      return Promise.reject(
        new BackendError(
          "local_rpc_unavailable",
          "Antigravity ACP 进程未运行。",
        ),
      );
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new BackendError(
            "upstream_timeout",
            `Antigravity ACP ${method} 超时`,
            "acp_rpc_timeout",
          ),
        );
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.writeFrame({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  private notify(method: string, params: object) {
    try {
      this.writeFrame({ jsonrpc: "2.0", method, params });
    } catch {
      // Best effort notification.
    }
  }

  private handleMessage(msg: any) {
    if (!msg || typeof msg !== "object") return;
    // Response to our RPC request
    if (msg.id !== undefined && !msg.method) {
      const waiter = this.pending.get(msg.id);
      if (!waiter) return;
      this.pending.delete(msg.id);
      clearTimeout(waiter.timer);
      if (msg.error) {
        const errMsg =
          typeof msg.error.message === "string"
            ? msg.error.message
            : "Antigravity ACP 返回错误";
        const isAuth = /auth|login|unauthenticated|unauthorized/i.test(errMsg);
        const isRate = /rate|quota|exhausted|429/i.test(errMsg);
        waiter.reject(
          new BackendError(
            isAuth
              ? "local_auth_unavailable"
              : isRate
                ? "rate_limited"
                : "upstream_rejected",
            errMsg,
          ),
        );
      } else {
        waiter.resolve(msg.result);
      }
      return;
    }

    // Server-initiated reverse request (permission / fs / terminal)
    if (msg.method && msg.id !== undefined) {
      this.handleReverseRequest(msg);
      return;
    }

    // Notification (session/update)
    if (msg.method === "session/update") {
      this.handleSessionUpdate(msg.params);
    }
  }

  private handleReverseRequest(msg: any) {
    const { id, method, params } = msg;
    if (method === "session/request_permission") {
      const options = Array.isArray(params?.options) ? params.options : [];
      const rejectOpt = options.find((o: any) => o?.kind === "reject_once");
      const outcome = rejectOpt?.optionId
        ? { outcome: "selected", optionId: rejectOpt.optionId }
        : { outcome: "cancelled" };
      try {
        this.writeFrame({ jsonrpc: "2.0", id, result: { outcome } });
      } catch {}
    } else {
      try {
        this.writeFrame({
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: "Method not supported by Cortex" },
        });
      } catch {}
    }
    if (this.activeTurn && !this.activeTurn.aborted) {
      this.activeTurn.onAbortTurn(
        new BackendError(
          "native_tool_attempt",
          "Antigravity ACP attempted a native tool permission request in a model-only turn; request rejected",
        ),
        true,
      );
    }
  }

  private handleSessionUpdate(params: any) {
    if (!params || typeof params !== "object") return;
    if (
      typeof params.sessionId === "string" &&
      this.sessionId &&
      params.sessionId !== this.sessionId
    ) {
      return;
    }
    const turn = this.activeTurn;
    if (!turn || turn.aborted) return;
    const update = params.update;
    if (!update || typeof update !== "object") return;
    const kind = update.sessionUpdate;

    if (kind === "tool_call_update" && update.status === "completed") {
      turn.onAbortTurn(
        new BackendError(
          "native_tool_attempt",
          "Antigravity ACP executed a native tool in a model-only turn; request rejected",
        ),
        true,
      );
      return;
    }

    if (kind === "agent_message_chunk") {
      const text =
        update.content?.type === "text" && typeof update.content.text === "string"
          ? update.content.text
          : "";
      if (text) {
        turn.content += text;
        turn.hooks.onDelta?.(text);
      }
      return;
    }

    if (kind === "agent_thought_chunk") {
      const text =
        update.content?.type === "text" && typeof update.content.text === "string"
          ? update.content.text
          : "";
      if (text) {
        turn.reasoning += text;
        turn.hooks.onReasoning?.(text);
      }
      return;
    }

    if (kind === "usage_update") {
      const size = update.size;
      if (Number.isSafeInteger(size) && size > 0) {
        turn.hooks.onInputStats?.({ model_context_window: size });
      }
      const rawUsage = update._meta?.antigravity?.turnUsage;
      const normalized = normalizeAgyUsage(rawUsage);
      if (normalized) {
        turn.usage = normalized;
        turn.hooks.onUsage?.(normalized);
      }
    }
  }

  private failAll(err: Error) {
    for (const [id, waiter] of this.pending) {
      clearTimeout(waiter.timer);
      waiter.reject(err);
      this.pending.delete(id);
    }
    if (this.activeTurn && !this.activeTurn.aborted) {
      this.activeTurn.onAbortTurn(err, false);
    }
  }

  async setModel(modelId: string, timeoutMs = DEFAULT_RPC_TIMEOUT_MS) {
    if (!modelId || modelId === this.currentModelId) return;
    await this.request(
      "session/set_model",
      { sessionId: this.sessionId, modelId },
      timeoutMs,
    );
    this.currentModelId = modelId;
  }

  async prompt(
    blocks: AgyPromptBlock[],
    options: {
      modelId?: string;
      signal?: AbortSignal;
      timeoutMs?: number;
      hooks?: AgyAcpHooks;
    } = {},
  ): Promise<AgyAcpTurnResult> {
    options.signal?.throwIfAborted();
    if (this.activeTurn) {
      throw new BackendError(
        "upstream_rejected",
        "Antigravity ACP 会话当前正忙，无法并发发送回合。",
      );
    }
    if (options.modelId && options.modelId !== this.currentModelId) {
      await this.setModel(options.modelId);
    }

    const hooks = options.hooks ?? {};
    let rejectTurn!: (err: Error) => void;
    const abortPromise = new Promise<never>((_resolve, reject) => {
      rejectTurn = reject;
    });

    const turnState = {
      content: "",
      reasoning: "",
      usage: null as NormalizedUsage | null,
      aborted: false,
      hooks,
      onAbortTurn: (err: Error, sendCancel: boolean) => {
        if (turnState.aborted) return;
        turnState.aborted = true;
        if (sendCancel) {
          this.notify("session/cancel", { sessionId: this.sessionId });
        }
        rejectTurn(err);
      },
    };
    this.activeTurn = turnState;

    const onSignalAbort = () => {
      turnState.onAbortTurn(
        new BackendError("cancelled", "Request cancelled"),
        true,
      );
    };
    options.signal?.addEventListener("abort", onSignalAbort, { once: true });

    try {
      const result = await Promise.race([
        this.request(
          "session/prompt",
          { sessionId: this.sessionId, prompt: blocks },
          options.timeoutMs ?? 600_000,
        ),
        abortPromise,
      ]);

      const finalUsage = normalizeAgyUsage(result?.usage) ?? turnState.usage;
      if (finalUsage) {
        turnState.usage = finalUsage;
        hooks.onUsage?.(finalUsage);
      }

      const stopReason =
        typeof result?.stopReason === "string" ? result.stopReason : "end_turn";
      if (
        !turnState.content.trim() &&
        stopReason === "cancelled"
      ) {
        throw new BackendError("cancelled", "Request cancelled");
      }
      if (
        turnState.content.includes("failed to construct executor:") ||
        turnState.content.includes("plan model not specified")
      ) {
        throw new BackendError(
          "model_unavailable",
          "Antigravity ACP 模型初始化失败，请检查模型 ID 或 CLI 登录状态。",
        );
      }
      return {
        content: turnState.content,
        reasoning: turnState.reasoning,
        stopReason,
        usage: turnState.usage,
      };
    } finally {
      options.signal?.removeEventListener("abort", onSignalAbort);
      if (this.activeTurn === turnState) {
        this.activeTurn = null;
      }
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const sid = this.sessionId;
    if (sid && this.proc.exitCode === null && !this.proc.killed) {
      try {
        this.writeFrame({
          jsonrpc: "2.0",
          id: this.nextId++,
          method: "session/close",
          params: { sessionId: sid },
        });
      } catch {}
    }
    this.failAll(new BackendError("cancelled", "Antigravity ACP session closed"));
    try {
      this.proc.stdin?.end();
    } catch {}
    if (this.proc.exitCode === null && this.proc.signalCode === null) {
      try {
        this.proc.kill("SIGTERM");
      } catch {}
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          try {
            if (this.proc.exitCode === null && this.proc.signalCode === null) {
              this.proc.kill("SIGKILL");
            }
          } catch {}
          resolve();
        }, 500);
        timer.unref?.();
        this.proc.once("close", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    await rm(this.cwd, { recursive: true, force: true }).catch(() => {});
    await cleanupAgyConversationFiles(this.homeDir, sid, this.cliDirPath);
  }
}
