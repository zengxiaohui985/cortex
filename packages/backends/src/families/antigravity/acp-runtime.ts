import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { promisify } from "node:util";
import {
  CortexError,
  type ChannelQuota,
  type CycleQuotaWindow,
  type ModelDescriptor,
  type UsageInfo,
} from "@cortex/contracts";
import { getPlatformAdapter } from "@cortex/platform";
import { autoMapCellsFromWords } from "@cortex/protocol";

const execFileAsync = promisify(execFile);

const MAX_STDERR_BYTES = 16 * 1024;
const MAX_LINE_BYTES = 4 * 1024 * 1024;
const DEFAULT_RPC_TIMEOUT_MS = 30_000;
const DEFAULT_INIT_TIMEOUT_MS = 30_000;
const DEFAULT_LOGIN_TIMEOUT_MS = 8_000;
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

export const EFFORT_SUFFIX_ORDER = ["low", "medium", "high", "xhigh"] as const;
const EFFORT_SUFFIX_SET = new Set<string>(EFFORT_SUFFIX_ORDER);

export interface DiscoveredAgyCli {
  cli: string;
  version: string;
}

export interface AgyLoginStatus {
  authenticated: boolean;
  email?: string;
  method?: string;
  accountLabel: string;
}

export interface AgyRawModelEntry {
  id: string;
  name: string;
}

export type AgyPromptBlock =
  | { type: "text"; text: string }
  | { type: "image"; mimeType: string; data: string };

export interface AgyAcpHooks {
  onDelta?: (chunk: string) => void;
  onReasoning?: (chunk: string) => void;
  onUsage?: (usage: UsageInfo) => void;
}

export interface AgyAcpTurnResult {
  content: string;
  reasoning: string;
  stopReason: string;
  usage: UsageInfo | null;
}

export interface AgyAcpSessionLike {
  readonly sessionId: string;
  readonly availableModels: AgyRawModelEntry[];
  readonly currentModelId: string;
  readonly tierName: string | null;
  readonly isAlive: boolean;
  setModel(modelId: string, timeoutMs?: number): Promise<void>;
  prompt(
    blocks: AgyPromptBlock[],
    options?: {
      modelId?: string;
      signal?: AbortSignal;
      timeoutMs?: number;
      hooks?: AgyAcpHooks;
    },
  ): Promise<AgyAcpTurnResult>;
  close(): Promise<void>;
}

export type AgySpawnFn = (
  command: string,
  args: string[],
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    windowsHide: boolean;
    windowsVerbatimArguments?: boolean;
  },
) => ChildProcess;

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const cliDiscoverCache = new Map<
  string,
  { value: DiscoveredAgyCli | null; expiresAt: number }
>();

export function clearAgyDiscoveryCache(): void {
  cliDiscoverCache.clear();
}

export function stripAnsi(text: string): string {
  return text
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\r/g, "\n");
}

function defaultSpawn(
  command: string,
  args: string[],
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    windowsHide: boolean;
    windowsVerbatimArguments?: boolean;
  },
): ChildProcess {
  return spawn(command, args, {
    cwd: options.cwd,
    env: options.env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: options.windowsHide,
    ...(options.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
  });
}

function resolveAgySpawn(
  bin: string,
  args: string[],
  platform?: NodeJS.Platform,
): { command: string; args: string[]; windowsVerbatimArguments?: boolean } {
  const inv = getPlatformAdapter(platform).cli.resolveCommandInvocation(bin, args);
  return {
    command: inv.command,
    args: inv.args,
    ...(inv.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
  };
}

export function locateAgyBinary(
  override?: string,
  env: NodeJS.ProcessEnv = process.env,
  platform?: NodeJS.Platform,
  exists: (p: string) => boolean = existsSync,
): string | undefined {
  return getPlatformAdapter(platform).apps.antigravity.locateBinary(override, env, exists);
}

export function buildAgyEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  const allow = [
    ...getPlatformAdapter().process.baseSystemEnvKeys,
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

export async function discoverAgyCli(
  override?: string,
  opts?: { forceRefresh?: boolean },
): Promise<DiscoveredAgyCli | null> {
  const cacheKey = override?.trim() || process.env.CORTEX_ANTIGRAVITY_BIN?.trim() || "__auto__";
  const now = Date.now();
  if (!opts?.forceRefresh) {
    const cached = cliDiscoverCache.get(cacheKey);
    if (cached && cached.value && cached.expiresAt > now) {
      return cached.value;
    }
  }

  const bin = locateAgyBinary(override);
  if (!bin) {
    cliDiscoverCache.delete(cacheKey);
    return null;
  }

  let version = "unknown";
  try {
    const target = resolveAgySpawn(bin, ["--version"]);
    const { stdout } = await execFileAsync(target.command, target.args, {
      timeout: 5_000,
      maxBuffer: 8192,
      windowsHide: true,
      ...(target.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      env: buildAgyEnv(),
    });
    const m = stripAnsi(stdout).match(/\d+\.\d+[^\s]*/);
    if (m) version = m[0];
  } catch {
    // Keep candidate if file exists; probe/auth will surface any runtime error.
  }

  const found: DiscoveredAgyCli = { cli: bin, version };
  cliDiscoverCache.set(cacheKey, { value: found, expiresAt: now + 5 * 60_000 });
  return found;
}

export function parseAgyLoginStatus(
  stdout: string,
  stderr: string,
  exitOk: boolean,
): AgyLoginStatus {
  if (!exitOk) {
    return {
      authenticated: false,
      accountLabel: "未登录，请在终端运行 agy login",
    };
  }
  const combined = stripAnsi(`${stdout}\n${stderr}`).trim();
  const match = /Signed in as\s+(\S+)(?:\s+\(([^)]+)\))?\.?/i.exec(combined);
  if (match) {
    const email = match[1].trim();
    const method = match[2]?.trim();
    return {
      authenticated: true,
      email,
      ...(method ? { method } : {}),
      accountLabel: method ? `${email} · ${method}` : email,
    };
  }
  return {
    authenticated: true,
    accountLabel: "本机 agy 已登录",
  };
}

export async function checkAgyLoginStatus(cliPath?: string): Promise<AgyLoginStatus> {
  const discovered = await discoverAgyCli(cliPath);
  if (!discovered) {
    return {
      authenticated: false,
      accountLabel: "未检测到 agy CLI",
    };
  }
  const target = resolveAgySpawn(discovered.cli, ["login", "--status"]);
  try {
    const { stdout, stderr } = await execFileAsync(target.command, target.args, {
      timeout: DEFAULT_LOGIN_TIMEOUT_MS,
      maxBuffer: 32 * 1024,
      windowsHide: true,
      ...(target.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      env: buildAgyEnv(),
    });
    return parseAgyLoginStatus(stdout ?? "", stderr ?? "", true);
  } catch (err: unknown) {
    const e = err as { stdout?: unknown; stderr?: unknown };
    return parseAgyLoginStatus(
      String(e?.stdout ?? ""),
      String(e?.stderr ?? ""),
      false,
    );
  }
}

function parseUsageResetDate(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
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
    const ms = Date.parse(`${y}-${mo}-${d}T${h}:${mi}:${s}${offset}`);
    if (Number.isFinite(ms)) return ms;
  }
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : undefined;
}

function formatResetTimeShanghai(ms: number): string {
  const parts = new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(new Date(ms));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "00";
  return `${get("month")}-${get("day")} ${get("hour")}:${get("minute")} 重置`;
}

function shortGroupName(raw: string): string {
  if (/gemini/i.test(raw)) return "Gemini";
  if (/claude/i.test(raw)) return "Claude/GPT";
  return raw.trim();
}

function shortWindowName(raw: string): { short: string; order: number } {
  if (/five\s*hour|5\s*h/i.test(raw)) return { short: "5h", order: 0 };
  if (/weekly/i.test(raw)) return { short: "周", order: 1 };
  return { short: raw.trim(), order: 2 };
}

export function parseAgyUsageOutput(raw: string): ChannelQuota {
  const clean = stripAnsi(raw);
  const parsed: Array<{
    groupOrder: number;
    group: string;
    winOrder: number;
    window: CycleQuotaWindow;
  }> = [];
  const groupIndex = new Map<string, number>();

  for (const line of clean.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || /^Quota:?$/i.test(trimmed) || /^Fetching\b/i.test(trimmed)) {
      continue;
    }
    let groupRaw = "";
    let windowRaw = "";
    let pctStr = "";
    let resetRaw = "";

    if (trimmed.includes("\t")) {
      const cols = trimmed.split("\t").map((s) => s.trim());
      if (cols.length < 3) continue;
      const pctMatch = cols[2].match(/^(\d+(?:\.\d+)?)%$/);
      if (!pctMatch) continue;
      groupRaw = cols[0];
      windowRaw = cols[1];
      pctStr = pctMatch[1];
      resetRaw = cols[3] ?? "";
    } else {
      const match = trimmed.match(
        /^(.+?)\s{2,}(.+?Limit Remaining)\s+(\d+(?:\.\d+)?)%(?:\s+(.*))?$/i,
      );
      if (!match) continue;
      groupRaw = match[1].trim();
      windowRaw = match[2].trim();
      pctStr = match[3];
      resetRaw = (match[4] ?? "").trim();
    }

    const remainingPct = Math.max(0, Math.min(100, Math.round(Number(pctStr))));
    const usedPct = Math.max(0, Math.min(100, 100 - remainingPct));
    const group = shortGroupName(groupRaw);
    if (!groupIndex.has(group)) {
      groupIndex.set(group, groupIndex.size);
    }
    const { short: winShort, order: winOrder } = shortWindowName(windowRaw);
    const resetAtMs = parseUsageResetDate(resetRaw);
    const resetText =
      resetAtMs !== undefined ? formatResetTimeShanghai(resetAtMs) : "";

    parsed.push({
      groupOrder: groupIndex.get(group)!,
      group,
      winOrder,
      window: {
        label: `${group} ${winShort}`,
        usedPct,
        resetText,
        ...(resetAtMs !== undefined ? { resetAtMs } : {}),
      },
    });
  }

  if (parsed.length === 0) {
    return { type: "usage_only", label: "额度暂不可用", detail: "agy usage 未返回周期额度数据" };
  }

  parsed.sort((a, b) => a.groupOrder - b.groupOrder || a.winOrder - b.winOrder);
  return {
    type: "cycle",
    windows: parsed.map((p) => p.window),
  };
}

export async function fetchAgyCliQuota(cliPath?: string): Promise<ChannelQuota> {
  const discovered = await discoverAgyCli(cliPath);
  if (!discovered) {
    return {
      type: "usage_only",
      label: "额度暂不可用",
      detail: "未检测到 agy CLI，请先安装并运行 agy login",
    };
  }
  const target = resolveAgySpawn(discovered.cli, ["usage"]);
  try {
    const { stdout, stderr } = await execFileAsync(target.command, target.args, {
      timeout: DEFAULT_USAGE_TIMEOUT_MS,
      maxBuffer: 256 * 1024,
      windowsHide: true,
      ...(target.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      env: buildAgyEnv(),
    });
    const combined = `${stdout ?? ""}\n${stderr ?? ""}`;
    if (/not logged in|login required|unauthenticated|sign in/i.test(combined)) {
      return {
        type: "usage_only",
        label: "未登录",
        detail: "请在终端运行 agy login 登录后查看额度",
      };
    }
    return parseAgyUsageOutput(stdout ?? "");
  } catch (err: unknown) {
    const e = err as { killed?: boolean; message?: string };
    return {
      type: "usage_only",
      label: "额度暂不可用",
      detail: e?.killed ? "agy usage 查询超时" : "agy usage 查询失败",
    };
  }
}

export function parseAgyModelsOutput(raw: string): AgyRawModelEntry[] {
  const clean = stripAnsi(raw);
  const models: AgyRawModelEntry[] = [];
  const seen = new Set<string>();
  for (const line of clean.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (
      /^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/.test(trimmed) ||
      /^Fetching\b/i.test(trimmed) ||
      /^Available\b/i.test(trimmed) ||
      /^Error\b/i.test(trimmed)
    ) {
      continue;
    }
    const tabParts = trimmed.split("\t").map((s) => s.trim());
    let id = "";
    let name = "";
    if (tabParts.length >= 2 && /^[a-z0-9][a-z0-9._-]{2,}$/i.test(tabParts[0])) {
      id = tabParts[0];
      name = tabParts[1];
    } else {
      const match = trimmed.match(/^([a-z0-9][a-z0-9._-]{2,})\s{2,}(.+)$/i);
      if (!match) continue;
      id = match[1].trim();
      name = match[2].trim();
    }
    if (!id || seen.has(id)) continue;
    seen.add(id);
    models.push({ id, name: name || id });
  }
  return models;
}

export function parseAgyAvailableModels(list: unknown): AgyRawModelEntry[] {
  if (!Array.isArray(list)) return [];
  const models: AgyRawModelEntry[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const rec = item as { modelId?: unknown; name?: unknown };
    const id = typeof rec.modelId === "string" ? rec.modelId.trim() : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const name = typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : id;
    models.push({ id, name });
  }
  return models;
}

export function groupAgyModelsToDescriptors(
  entries: readonly AgyRawModelEntry[],
  backendId: string = "antigravity",
): ModelDescriptor[] {
  const order: string[] = [];
  const grouped = new Map<string, Set<string>>();

  for (const entry of entries) {
    const id = entry.id.trim();
    if (!id) continue;
    const match = /^(.+)-(low|medium|high|xhigh)$/.exec(id);
    if (match && EFFORT_SUFFIX_SET.has(match[2])) {
      const base = match[1];
      const suffix = match[2];
      let set = grouped.get(base);
      if (!set) {
        set = new Set<string>();
        grouped.set(base, set);
        order.push(base);
      }
      set.add(suffix);
    } else if (!grouped.has(id)) {
      grouped.set(id, new Set<string>());
      order.push(id);
    }
  }

  return order.map((baseId) => {
    const suffixes = grouped.get(baseId)!;
    const sortedWords = EFFORT_SUFFIX_ORDER.filter((w) => suffixes.has(w));
    if (sortedWords.length > 0) {
      return {
        id: baseId,
        backendId,
        context: { contextTokens: null, maxOutputTokens: null, source: "unknown" },
        toolsHttp: false,
        effort: {
          mode: "modelSuffix",
          nativeWords: [...sortedWords],
          cells: autoMapCellsFromWords([...sortedWords], "modelSuffix"),
        },
        source: "catalog",
      };
    }
    return {
      id: baseId,
      backendId,
      context: { contextTokens: null, maxOutputTokens: null, source: "unknown" },
      toolsHttp: false,
      effort: {
        mode: "fixed",
        nativeWords: [],
        cells: autoMapCellsFromWords([], "fixed"),
      },
      source: "catalog",
    };
  });
}

export async function listAgyCliModels(cliPath?: string): Promise<AgyRawModelEntry[]> {
  const discovered = await discoverAgyCli(cliPath);
  if (!discovered) {
    throw new CortexError("channel_unavailable", "未检测到 Antigravity CLI (agy)，请先安装并运行 agy login", {
      httpStatus: 503,
      retryable: false,
    });
  }
  const target = resolveAgySpawn(discovered.cli, ["models"]);
  try {
    const { stdout, stderr } = await execFileAsync(target.command, target.args, {
      timeout: DEFAULT_MODELS_TIMEOUT_MS,
      maxBuffer: 256 * 1024,
      windowsHide: true,
      ...(target.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      env: buildAgyEnv(),
    });
    const combined = `${stdout ?? ""}\n${stderr ?? ""}`;
    if (/not logged in|login required|unauthenticated|sign in/i.test(combined)) {
      throw new CortexError(
        "channel_unavailable",
        "Antigravity CLI 尚未登录，请在终端运行 agy login",
        { httpStatus: 503, retryable: false },
      );
    }
    const parsed = parseAgyModelsOutput(stdout ?? "");
    if (parsed.length > 0) return parsed;
  } catch (err) {
    if (err instanceof CortexError) throw err;
  }

  // Fallback: probe via ACP session/new if `agy models` returned empty output
  const session = await AgyAcpSession.open({ cliPath: discovered.cli });
  try {
    if (session.availableModels.length === 0) {
      throw new CortexError(
        "upstream_error",
        "Antigravity CLI 未返回可用模型目录",
        { httpStatus: 502, retryable: false },
      );
    }
    return session.availableModels;
  } finally {
    await session.close();
  }
}

/**
 * Normalize Antigravity ACP turnUsage / result.usage into Cortex UsageInfo.
 * On agy CLI:
 *   inputTokens      = uncached input tokens (excludes cachedReadTokens)
 *   cachedReadTokens = cached read input tokens
 *   outputTokens     = total output tokens (includes thoughtTokens)
 *   totalTokens      = inputTokens + cachedReadTokens + outputTokens
 */
export function normalizeAgyUsage(raw: unknown): UsageInfo | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const uncachedInput =
    typeof r.inputTokens === "number" && Number.isFinite(r.inputTokens)
      ? Math.max(0, Math.round(r.inputTokens))
      : undefined;
  const cachedRead =
    typeof r.cachedReadTokens === "number" && Number.isFinite(r.cachedReadTokens)
      ? Math.max(0, Math.round(r.cachedReadTokens))
      : 0;
  const outputTokens =
    typeof r.outputTokens === "number" && Number.isFinite(r.outputTokens)
      ? Math.max(0, Math.round(r.outputTokens))
      : undefined;

  const promptTokens =
    uncachedInput !== undefined
      ? uncachedInput + cachedRead
      : cachedRead > 0
        ? cachedRead
        : undefined;
  const completionTokens = outputTokens;
  const totalTokens =
    typeof r.totalTokens === "number" && Number.isFinite(r.totalTokens)
      ? Math.max(0, Math.round(r.totalTokens))
      : promptTokens !== undefined && completionTokens !== undefined
        ? promptTokens + completionTokens
        : undefined;

  if (
    promptTokens === undefined &&
    completionTokens === undefined &&
    totalTokens === undefined
  ) {
    return null;
  }

  const pTok = promptTokens ?? 0;
  const cTok = completionTokens ?? 0;
  const tTok = totalTokens ?? pTok + cTok;
  if (pTok === 0 && cTok === 0 && tTok === 0) return null;

  return {
    promptTokens: pTok,
    completionTokens: cTok,
    totalTokens: tTok,
    ...(cachedRead > 0 ? { cachedTokens: cachedRead } : {}),
  };
}

/** Split a UTF-8 string into byte-bounded chunks, preserving surrogate pairs and preferring newline breaks. */
export function splitUtf8ByBytes(text: string, maxBytes: number): string[] {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return [text];
  const chunks: string[] = [];
  let start = 0;
  while (start < text.length) {
    let low = start + 1;
    let high = Math.min(text.length, start + maxBytes);
    if (Buffer.byteLength(text.slice(start, high), "utf8") <= maxBytes) {
      low = high;
    } else {
      while (low < high) {
        const mid = (low + high + 1) >> 1;
        if (Buffer.byteLength(text.slice(start, mid), "utf8") <= maxBytes) {
          low = mid;
        } else {
          high = mid - 1;
        }
      }
    }
    let end = low;
    if (
      end < text.length &&
      end > start + 1 &&
      text.charCodeAt(end - 1) >= 0xd800 &&
      text.charCodeAt(end - 1) <= 0xdbff
    ) {
      end -= 1;
    }
    if (end < text.length) {
      const minBreak = start + Math.floor((end - start) * 0.8);
      const nl = text.lastIndexOf("\n", end - 1);
      if (nl >= minBreak) end = nl + 1;
    }
    if (end <= start) end = Math.min(text.length, start + 1);
    chunks.push(text.slice(start, end));
    start = end;
  }
  return chunks;
}

async function cleanupAgyConversationFiles(
  homeDir: string,
  sessionId?: string,
  cliDirPath?: string,
): Promise<void> {
  if (cliDirPath) {
    await rm(cliDirPath, { recursive: true, force: true }).catch(() => {});
  }
  if (!sessionId || !/^[a-zA-Z0-9_-]{8,128}$/.test(sessionId)) return;
  const convDir = path.join(homeDir, ".gemini", "antigravity-cli", "conversations");
  try {
    const entries = await readdir(convDir);
    await Promise.allSettled(
      entries
        .filter((name) => name === sessionId || name.startsWith(`${sessionId}.`))
        .map((name) => rm(path.join(convDir, name), { recursive: true, force: true }).catch(() => {})),
    );
  } catch {
    // ignore if directory does not exist
  }
}

export class AgyAcpSession implements AgyAcpSessionLike {
  readonly sessionId: string;
  readonly availableModels: AgyRawModelEntry[];
  readonly tierName: string | null;
  currentModelId: string;

  private readonly proc: ChildProcess;
  private readonly cwd: string;
  private readonly cliDirPath: string;
  private readonly homeDir: string;
  private nextId = 1;
  private pending = new Map<number, PendingRpc>();
  private stdoutDecoder = new StringDecoder("utf8");
  private stdoutBuffer = "";
  private stderrTail = "";
  private closed = false;
  private closePromise: Promise<void> | null = null;
  private activeTurn: {
    content: string;
    reasoning: string;
    usage: UsageInfo | null;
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
    availableModels: AgyRawModelEntry[];
    currentModelId: string;
    tierName: string | null;
  }) {
    this.proc = params.proc;
    this.cwd = params.cwd;
    this.cliDirPath = params.cliDirPath;
    this.homeDir = params.homeDir;
    this.sessionId = params.sessionId;
    this.availableModels = params.availableModels;
    this.currentModelId = params.currentModelId;
    this.tierName = params.tierName;
  }

  get isAlive(): boolean {
    return (
      !this.closed &&
      this.proc.exitCode === null &&
      this.proc.signalCode === null &&
      !this.proc.killed
    );
  }

  static async open(options?: {
    cliPath?: string;
    modelId?: string;
    signal?: AbortSignal;
    spawnFn?: AgySpawnFn;
    initTimeoutMs?: number;
  }): Promise<AgyAcpSession> {
    options?.signal?.throwIfAborted();
    const discovered = await discoverAgyCli(options?.cliPath);
    options?.signal?.throwIfAborted();
    if (!discovered) {
      throw new CortexError(
        "channel_unavailable",
        "未检测到 Antigravity CLI (agy)，请先安装并运行 agy login",
        { httpStatus: 503, retryable: false },
      );
    }

    const homeDir = os.homedir();
    const cliSub = `cortex-acp-${process.pid}-${randomBytes(6).toString("hex")}`;
    const cliDirPath = path.join(homeDir, ".gemini", "antigravity-cli", cliSub);
    const cwd = await mkdtemp(path.join(os.tmpdir(), "cortex-agy-acp-"));

    try {
      await mkdir(cliDirPath, { recursive: true });
      await writeFile(
        path.join(cliDirPath, "settings.json"),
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
      const spawnTarget = resolveAgySpawn(discovered.cli, args);
      options?.signal?.throwIfAborted();
      const spawnFn = options?.spawnFn ?? defaultSpawn;
      const proc = spawnFn(spawnTarget.command, spawnTarget.args, {
        cwd,
        env: buildAgyEnv(),
        windowsHide: true,
        ...(spawnTarget.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      });

      const session = new AgyAcpSession({
        proc,
        cwd,
        cliDirPath,
        homeDir,
        sessionId: "",
        availableModels: [],
        currentModelId: "",
        tierName: null,
      });
      session.attachStreams();

      const initTimeout = options?.initTimeoutMs ?? DEFAULT_INIT_TIMEOUT_MS;
      const onAbort = () => {
        void session.close();
      };
      if (options?.signal?.aborted) {
        await session.close();
        options.signal.throwIfAborted();
      }
      options?.signal?.addEventListener("abort", onAbort, { once: true });

      try {
        await session.request(
          "initialize",
          {
            protocolVersion: 1,
            clientCapabilities: {
              fs: { readTextFile: false, writeTextFile: false },
              terminal: false,
            },
            clientInfo: { name: "cortex", version: "2.0.0" },
          },
          initTimeout,
        );

        const created = (await session.request(
          "session/new",
          { cwd, mcpServers: [] },
          initTimeout,
        )) as Record<string, unknown>;
        const sid = typeof created?.sessionId === "string" ? created.sessionId : "";
        if (!sid) {
          throw new CortexError(
            "upstream_error",
            "Antigravity ACP 未返回有效 sessionId",
            { httpStatus: 502, retryable: false },
          );
        }
        const modelsObj = (created?.models && typeof created.models === "object"
          ? created.models
          : {}) as Record<string, unknown>;
        const metaObj = (created?._meta && typeof created._meta === "object"
          ? created._meta
          : {}) as Record<string, unknown>;
        const agyMeta = (metaObj.antigravity && typeof metaObj.antigravity === "object"
          ? metaObj.antigravity
          : {}) as Record<string, unknown>;
        const tierObj = (agyMeta.tier && typeof agyMeta.tier === "object"
          ? agyMeta.tier
          : {}) as Record<string, unknown>;

        (session as { sessionId: string }).sessionId = sid;
        (session as { availableModels: AgyRawModelEntry[] }).availableModels =
          parseAgyAvailableModels(modelsObj.availableModels);
        session.currentModelId =
          typeof modelsObj.currentModelId === "string" ? modelsObj.currentModelId : "";
        (session as { tierName: string | null }).tierName =
          typeof tierObj.name === "string" && tierObj.name.trim()
            ? tierObj.name.trim()
            : null;

        if (options?.modelId && options.modelId !== session.currentModelId) {
          await session.setModel(options.modelId, initTimeout);
        }
        return session;
      } catch (err) {
        await session.close();
        throw err;
      } finally {
        options?.signal?.removeEventListener("abort", onAbort);
      }
    } catch (err) {
      await rm(cwd, { recursive: true, force: true }).catch(() => {});
      await rm(cliDirPath, { recursive: true, force: true }).catch(() => {});
      throw err;
    }
  }

  private attachStreams(): void {
    this.proc.stdin?.on("error", () => {});
    this.proc.stdout?.on("data", (chunk: Buffer) => {
      this.handleStdoutChunk(chunk);
    });
    this.proc.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      this.stderrTail = (this.stderrTail + text).slice(-MAX_STDERR_BYTES);
    });
    this.proc.once("error", (err) => {
      this.failAll(
        new CortexError(
          "channel_unavailable",
          `Antigravity CLI 启动失败: ${err.message}`,
          { httpStatus: 503, retryable: false },
        ),
      );
    });
    this.proc.once("close", (code, sig) => {
      const authError = /not logged in|login required|unauthenticated|oauth/i.test(
        this.stderrTail,
      );
      this.failAll(
        authError
          ? new CortexError(
              "channel_unavailable",
              "Antigravity CLI 尚未登录或凭证已失效，请在终端运行 agy login",
              { httpStatus: 503, retryable: false },
            )
          : new CortexError(
              "upstream_error",
              `Antigravity ACP 进程意外退出 (code=${code ?? "null"}, signal=${sig ?? "none"})`,
              { httpStatus: 502, retryable: true },
            ),
      );
    });
  }

  private handleStdoutChunk(chunk: Buffer): void {
    this.stdoutBuffer += this.stdoutDecoder.write(chunk);
    let idx: number;
    while ((idx = this.stdoutBuffer.indexOf("\n")) >= 0) {
      const line = this.stdoutBuffer.slice(0, idx).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(idx + 1);
      if (!line) continue;
      if (Buffer.byteLength(line, "utf8") > MAX_LINE_BYTES) {
        this.failAll(
          new CortexError("upstream_error", "Antigravity ACP 单帧响应超过大小限制", {
            httpStatus: 502,
            retryable: false,
          }),
        );
        return;
      }
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      this.handleMessage(msg);
    }
    if (Buffer.byteLength(this.stdoutBuffer, "utf8") > MAX_LINE_BYTES) {
      this.failAll(
        new CortexError("upstream_error", "Antigravity ACP 缓冲区超过单帧大小限制", {
          httpStatus: 502,
          retryable: false,
        }),
      );
    }
  }

  private writeFrame(payload: object): void {
    if (this.closed || !this.proc.stdin || this.proc.stdin.destroyed) {
      throw new CortexError("channel_unavailable", "Antigravity ACP 连接已关闭", {
        httpStatus: 503,
        retryable: true,
      });
    }
    this.proc.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  private request(
    method: string,
    params: object,
    timeoutMs: number = DEFAULT_RPC_TIMEOUT_MS,
  ): Promise<unknown> {
    if (!this.isAlive) {
      return Promise.reject(
        new CortexError("channel_unavailable", "Antigravity ACP 进程未运行", {
          httpStatus: 503,
          retryable: true,
        }),
      );
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new CortexError("timeout", `Antigravity ACP ${method} 超时`, {
            httpStatus: 504,
            retryable: true,
          }),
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

  private notify(method: string, params: object): void {
    try {
      this.writeFrame({ jsonrpc: "2.0", method, params });
    } catch {
      // best effort
    }
  }

  private handleMessage(msg: Record<string, unknown>): void {
    if (msg.id !== undefined && !msg.method) {
      const id = Number(msg.id);
      const waiter = this.pending.get(id);
      if (!waiter) return;
      this.pending.delete(id);
      clearTimeout(waiter.timer);
      if (msg.error && typeof msg.error === "object") {
        const errObj = msg.error as { message?: unknown };
        const errMsg =
          typeof errObj.message === "string" ? errObj.message : "Antigravity ACP 返回错误";
        const isAuth = /auth|login|unauthenticated|unauthorized/i.test(errMsg);
        const isRate = /rate|quota|exhausted|429/i.test(errMsg);
        waiter.reject(
          isAuth
            ? new CortexError("channel_unavailable", errMsg, {
                httpStatus: 503,
                retryable: false,
              })
            : isRate
              ? new CortexError("rate_limited", errMsg, {
                  httpStatus: 429,
                  retryable: true,
                })
              : new CortexError("upstream_error", errMsg, {
                  httpStatus: 502,
                  retryable: false,
                }),
        );
      } else {
        waiter.resolve(msg.result);
      }
      return;
    }

    if (msg.method && msg.id !== undefined) {
      this.handleReverseRequest(msg);
      return;
    }

    if (msg.method === "session/update") {
      this.handleSessionUpdate(msg.params);
    }
  }

  private handleReverseRequest(msg: Record<string, unknown>): void {
    const id = msg.id;
    const method = msg.method;
    if (method === "session/request_permission") {
      const params = (msg.params && typeof msg.params === "object"
        ? msg.params
        : {}) as { options?: unknown };
      const options = Array.isArray(params.options) ? params.options : [];
      const rejectOpt = options.find(
        (o) => o && typeof o === "object" && (o as { kind?: unknown }).kind === "reject_once",
      ) as { optionId?: unknown } | undefined;
      const outcome =
        typeof rejectOpt?.optionId === "string"
          ? { outcome: "selected", optionId: rejectOpt.optionId }
          : { outcome: "cancelled" };
      try {
        this.writeFrame({ jsonrpc: "2.0", id, result: { outcome } });
      } catch {
        // ignore write failure
      }
    } else {
      try {
        this.writeFrame({
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: "Method not supported by Cortex" },
        });
      } catch {
        // ignore write failure
      }
    }

    if (this.activeTurn && !this.activeTurn.aborted) {
      this.activeTurn.onAbortTurn(
        new CortexError(
          "upstream_error",
          "Antigravity ACP 尝试请求本地工具权限，已拒绝",
          { httpStatus: 502, retryable: false },
        ),
        true,
      );
    }
  }

  private handleSessionUpdate(rawParams: unknown): void {
    if (!rawParams || typeof rawParams !== "object") return;
    const params = rawParams as Record<string, unknown>;
    if (
      typeof params.sessionId === "string" &&
      this.sessionId &&
      params.sessionId !== this.sessionId
    ) {
      return;
    }
    const turn = this.activeTurn;
    if (!turn || turn.aborted) return;
    const update = (params.update && typeof params.update === "object"
      ? params.update
      : null) as Record<string, unknown> | null;
    if (!update) return;
    const kind = update.sessionUpdate;

    if (kind === "tool_call_update" && update.status === "completed") {
      turn.onAbortTurn(
        new CortexError(
          "upstream_error",
          "Antigravity ACP 尝试执行本地工具，已拒绝",
          { httpStatus: 502, retryable: false },
        ),
        true,
      );
      return;
    }

    if (kind === "agent_message_chunk") {
      const content = (update.content && typeof update.content === "object"
        ? update.content
        : null) as { type?: unknown; text?: unknown } | null;
      if (content?.type === "text" && typeof content.text === "string" && content.text) {
        turn.content += content.text;
        turn.hooks.onDelta?.(content.text);
      }
      return;
    }

    if (kind === "agent_thought_chunk") {
      const content = (update.content && typeof update.content === "object"
        ? update.content
        : null) as { type?: unknown; text?: unknown } | null;
      if (content?.type === "text" && typeof content.text === "string" && content.text) {
        turn.reasoning += content.text;
        turn.hooks.onReasoning?.(content.text);
      }
      return;
    }

    if (kind === "usage_update") {
      const meta = (update._meta && typeof update._meta === "object"
        ? update._meta
        : {}) as Record<string, unknown>;
      const agy = (meta.antigravity && typeof meta.antigravity === "object"
        ? meta.antigravity
        : {}) as Record<string, unknown>;
      const normalized = normalizeAgyUsage(agy.turnUsage);
      if (normalized) {
        turn.usage = normalized;
        turn.hooks.onUsage?.(normalized);
      }
    }
  }

  private failAll(err: Error): void {
    for (const [id, waiter] of this.pending) {
      clearTimeout(waiter.timer);
      waiter.reject(err);
      this.pending.delete(id);
    }
    if (this.activeTurn && !this.activeTurn.aborted) {
      this.activeTurn.onAbortTurn(err, false);
    }
  }

  async setModel(modelId: string, timeoutMs: number = DEFAULT_RPC_TIMEOUT_MS): Promise<void> {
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
    options?: {
      modelId?: string;
      signal?: AbortSignal;
      timeoutMs?: number;
      hooks?: AgyAcpHooks;
    },
  ): Promise<AgyAcpTurnResult> {
    options?.signal?.throwIfAborted();
    if (this.activeTurn) {
      throw new CortexError(
        "upstream_error",
        "Antigravity ACP 会话当前正忙，无法并发发送回合",
        { httpStatus: 409, retryable: true },
      );
    }
    if (options?.modelId && options.modelId !== this.currentModelId) {
      await this.setModel(options.modelId);
    }

    const hooks = options?.hooks ?? {};
    let rejectTurn!: (err: Error) => void;
    const abortPromise = new Promise<never>((_resolve, reject) => {
      rejectTurn = reject;
    });

    const turnState = {
      content: "",
      reasoning: "",
      usage: null as UsageInfo | null,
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
        new CortexError("cancelled", "Request cancelled", {
          httpStatus: 499,
          retryable: false,
        }),
        true,
      );
    };
    options?.signal?.addEventListener("abort", onSignalAbort, { once: true });

    try {
      const result = (await Promise.race([
        this.request(
          "session/prompt",
          { sessionId: this.sessionId, prompt: blocks },
          options?.timeoutMs ?? 600_000,
        ),
        abortPromise,
      ])) as Record<string, unknown>;

      const finalUsage = normalizeAgyUsage(result?.usage) ?? turnState.usage;
      if (finalUsage) {
        turnState.usage = finalUsage;
        hooks.onUsage?.(finalUsage);
      }

      const stopReason =
        typeof result?.stopReason === "string" ? result.stopReason : "end_turn";
      if (!turnState.content.trim() && stopReason === "cancelled") {
        throw new CortexError("cancelled", "Request cancelled", {
          httpStatus: 499,
          retryable: false,
        });
      }
      if (
        turnState.content.includes("failed to construct executor:") ||
        turnState.content.includes("plan model not specified")
      ) {
        throw new CortexError(
          "upstream_error",
          "Antigravity ACP 模型初始化失败，请检查模型 ID 或 CLI 登录状态",
          { httpStatus: 502, retryable: false },
        );
      }
      return {
        content: turnState.content,
        reasoning: turnState.reasoning,
        stopReason,
        usage: turnState.usage,
      };
    } catch (err) {
      if (err instanceof CortexError && err.code === "timeout" && !turnState.aborted) {
        turnState.aborted = true;
        this.notify("session/cancel", { sessionId: this.sessionId });
      }
      throw err;
    } finally {
      options?.signal?.removeEventListener("abort", onSignalAbort);
      if (this.activeTurn === turnState) {
        this.activeTurn = null;
      }
    }
  }

  close(): Promise<void> {
    if (!this.closePromise) {
      this.closePromise = this.closeOnce();
    }
    return this.closePromise;
  }

  private async closeOnce(): Promise<void> {
    if (this.closed) return;
    const sid = this.sessionId;
    if (sid && this.proc.exitCode === null && !this.proc.killed) {
      try {
        this.writeFrame({
          jsonrpc: "2.0",
          id: this.nextId++,
          method: "session/close",
          params: { sessionId: sid },
        });
      } catch {
        // best effort
      }
    }
    this.closed = true;
    this.failAll(
      new CortexError("cancelled", "Antigravity ACP session closed", {
        httpStatus: 499,
        retryable: false,
      }),
    );
    try {
      this.proc.stdin?.end();
    } catch {
      // ignore
    }
    if (this.proc.exitCode === null && this.proc.signalCode === null) {
      const pf = getPlatformAdapter();
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          try {
            if (this.proc.exitCode === null && this.proc.signalCode === null) {
              if (this.proc.pid) pf.process.killProcessTree(this.proc.pid, "SIGKILL");
              else this.proc.kill("SIGKILL");
            }
          } catch {
            // ignore
          }
          resolve();
        }, 500);
        timer.unref?.();
        this.proc.once("close", () => {
          clearTimeout(timer);
          resolve();
        });
        try {
          if (this.proc.pid) pf.process.killProcessTree(this.proc.pid, "SIGTERM");
          else this.proc.kill("SIGTERM");
        } catch {
          clearTimeout(timer);
          resolve();
        }
      });
    }
    await rm(this.cwd, { recursive: true, force: true }).catch(() => {});
    await cleanupAgyConversationFiles(this.homeDir, sid, this.cliDirPath);
  }
}
