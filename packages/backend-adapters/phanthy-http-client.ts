/**
 * PhanthyWork desktop HTTP gateway client.
 *
 * Cortex talks to the official PhanthyWork desktop sidecar over its loopback
 * HTTP gateway (the same /v1 endpoint the official kernels use). Request
 * headers follow the official desktop sidecar style and never carry the word
 * "cortex".
 */
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { chmod, mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import * as nodeOs from "node:os";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import { isIP } from "node:net";
import { createHash, randomUUID } from "node:crypto";
import { BackendError } from "./error.ts";
import { codeoPaths } from "../core/phanthy-codeo.ts";

const execFileAsync = promisify(execFile);

export const LOGICAL_BASE_URL = "http://127.0.0.1:1/v1";
export const MODEL_CATALOG_ENDPOINT =
  "https://code.phanthy.com/api/phanthy_code/models";
const TOKEN_ENDPOINT = "https://code.phanthy.com/oauth/token";
const CLIENT_ID = "phanthy-code-cli";
const SCOPES =
  "org:create_api_key user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload";
const KEYCHAIN_SERVICE = "phanthy code-credentials";
const CREDENTIAL_SKEW_MS = 120_000;
const REFRESH_LOCK_STALE_MS = 30_000;
const DEFAULT_OUTPUT_TOKENS = 16_384;
const FALLBACK_CLIENT_VERSION = "0.2.21";
const VERIFIED_REASONING_MODELS = new Set(["deepseek-v4.1-flash"]);
const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

const COMMAND_OPTIONS = {
  timeout: 5000,
  maxBuffer: 1024 * 1024,
  windowsHide: true,
};
const WINDOWS_COMMAND_OPTIONS = { ...COMMAND_OPTIONS, timeout: 15_000 };

function validVersion(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 128 &&
    !/[\x00-\x20\x7f]/.test(value) &&
    SEMVER.test(value)
  );
}

function gatewayError(
  message: string,
  reason = "phanthy_desktop_unavailable",
): BackendError {
  const hint =
    reason === "phanthy_desktop_not_running"
      ? "请打开并登录 PhanthyWork 桌面客户端，然后重试。"
      : reason === "phanthy_gateway_not_started"
        ? "请先在桌面端发起一次任意内核会话，然后重试。"
        : "请打开并登录 PhanthyWork 桌面客户端，必要时先在桌面端发起一次任意内核会话，然后重试。";
  return new BackendError(
    "phanthy_unavailable",
    `PhanthyWork 本地模型网关不可用：${message}。${hint}`,
    reason,
  );
}

export function validateGatewayUrl(value: string): string {
  const url = new URL(value);
  if (
    url.protocol !== "http:" ||
    url.hostname !== "127.0.0.1" ||
    !url.port ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !["/v1", "/v1/"].includes(url.pathname)
  ) {
    throw new Error(
      "PHANTHY_GATEWAY_URL 必须是本机回环地址，例如 http://127.0.0.1:55534/v1",
    );
  }
  return url.href.replace(/\/$/, "");
}

/* -------------------------------------------------------------------------- */
/* Desktop gateway discovery                                                   */
/* -------------------------------------------------------------------------- */

export function parseDesktopControlPorts(text: string): Map<number, number> {
  const ports = new Map<number, number>();
  for (const line of text.split(/\r?\n/)) {
    try {
      const { event } = JSON.parse(line);
      if (
        event?.type === "server_ready" &&
        Number.isInteger(event.sidecarPid) &&
        Number.isInteger(event.port)
      ) {
        ports.set(event.sidecarPid, event.port);
      }
    } catch {}
  }
  return ports;
}

async function readDesktopControlPorts(
  env: NodeJS.ProcessEnv,
  pids: (string | number)[],
): Promise<Map<number, number>> {
  const root =
    env.PHANTHY_CONFIG_DIR ||
    env.CLAUDE_CONFIG_DIR ||
    join(homedir(), ".phanthy-code");
  let file: Awaited<ReturnType<typeof open>> | undefined;
  try {
    file = await open(
      join(root, "desktop", "diagnostics", "desktop-sidecar-events.jsonl"),
      "r",
    );
    const { size } = await file.stat();
    const ports = new Map<number, number>();
    let position = size;
    let carry = "";
    // Search backwards for the active PIDs, not just the last log line. Bound
    // disk work; if an old event is unavailable selection must fail safely.
    const floor = Math.max(0, size - 8 * 1024 * 1024);
    while (
      position > floor &&
      !pids.every((pid) => ports.has(Number(pid)))
    ) {
      const length = Math.min(position - floor, 256 * 1024);
      position -= length;
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await file.read(buffer, 0, length, position);
      const lines = (
        buffer.subarray(0, bytesRead).toString("utf8") + carry
      ).split("\n");
      carry = position > 0 ? lines.shift() || "" : "";
      for (const [pid, port] of parseDesktopControlPorts(lines.join("\n"))) {
        if (!ports.has(pid)) ports.set(pid, port);
      }
    }
    return ports;
  } catch {
    return new Map();
  } finally {
    await file?.close();
  }
}

type Listener = {
  pid: number;
  path?: string;
  address: string;
  port: number;
};

export type DesktopGateway = {
  baseURL: string;
  source: string;
  pid?: number;
  controlPort?: number;
};

function gatewayCandidates(
  listeners: Listener[],
  platform: NodeJS.Platform,
  controlPorts: Map<number, number>,
): DesktopGateway[] {
  const candidates = new Map<string, DesktopGateway>();
  for (const listener of listeners) {
    const pid = Number(listener.pid);
    const path = String(listener.path || "");
    const official =
      platform === "darwin"
        ? /\/PhanthyWork\.app\/Contents\/MacOS\/claude-sidecar$/.test(path)
        : /[\\/]claude-sidecar\.exe$/i.test(path) &&
          (controlPorts.has(pid) ||
            /(?:^|[\\/])[^\\/]*phanthy[^\\/]*[\\/]/i.test(path));
    const port = Number(listener.port);
    // The desktop control server can also bind loopback on some installations.
    // Exclude its PID+port recorded by the desktop's server_ready diagnostic event.
    if (controlPorts.get(pid) === port) continue;
    // The model gateway binds IPv4 loopback.
    // Never probe arbitrary ports, or choose codeo's separate control server.
    if (
      !official ||
      listener.address !== "127.0.0.1" ||
      !Number.isInteger(port) ||
      port < 1 ||
      port > 65535
    )
      continue;
    const managementKnown =
      controlPorts.has(pid) ||
      listeners.some(
        (other) =>
          Number(other.pid) === pid &&
          ["*", "0.0.0.0", "::"].includes(other.address),
      );
    if (!managementKnown) continue;
    const controlPort = controlPorts.get(pid);
    const verifiedControl =
      Number.isInteger(controlPort) &&
      controlPort! > 0 &&
      controlPort! <= 65535 &&
      controlPort !== port &&
      listeners.some(
        (other) =>
          Number(other.pid) === pid &&
          Number(other.port) === controlPort &&
          ["127.0.0.1", "0.0.0.0", "::", "*"].includes(other.address),
      );
    candidates.set(`${pid}:${port}`, {
      baseURL: `http://127.0.0.1:${port}/v1`,
      pid,
      source: "desktop-process",
      ...(verifiedControl ? { controlPort } : {}),
    });
  }
  return [...candidates.values()];
}

export function selectGateway(
  listeners: Listener[],
  platform: NodeJS.Platform,
  controlPorts: Map<number, number> = new Map(),
): DesktopGateway {
  const candidates = gatewayCandidates(listeners, platform, controlPorts);
  if (candidates.length !== 1) {
    throw candidates.length
      ? gatewayError(
          "发现多个候选网关，无法安全选择；可用 PHANTHY_GATEWAY_URL 明确指定",
          "phanthy_gateway_ambiguous",
        )
      : gatewayError(
          "没有发现官方桌面模型网关",
          "phanthy_gateway_not_started",
        );
  }
  return candidates[0];
}

/** Identify only an already verified official loopback listener, without credentials or inference. */
export async function probeGatewayRole(
  gateway: { baseURL?: string },
  {
    fetchImpl = fetch,
    timeoutMs = 1500,
    maxBytes = 64,
  }: { fetchImpl?: typeof fetch; timeoutMs?: number; maxBytes?: number } = {},
): Promise<"model" | "legacy-model" | "computer-use" | "unknown"> {
  let baseURL: string;
  try {
    baseURL = validateGatewayUrl(String(gateway?.baseURL));
  } catch {
    return "unknown";
  }
  const timeout =
    Number.isFinite(timeoutMs) && timeoutMs > 0
      ? Math.min(timeoutMs, 1500)
      : 1500;
  const limit =
    Number.isInteger(maxBytes) && maxBytes > 0 ? Math.min(maxBytes, 64) : 64;
  async function check(method: string, path: string) {
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new Error("gateway role probe timeout")),
      timeout,
    );
    let response: Response | undefined;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      response = await withSignal(
        fetchImpl(new URL(path, baseURL), {
          method,
          redirect: "error",
          credentials: "omit",
          signal: controller.signal,
        }),
        controller.signal,
      );
      if (response.redirected) throw new Error("gateway role probe redirected");
      const chunks: Uint8Array[] = [];
      let bytes = 0;
      reader = response.body?.getReader();
      if (reader) {
        while (true) {
          const { done, value } = await withSignal(
            reader.read(),
            controller.signal,
          );
          if (done) break;
          bytes += value.byteLength;
          if (bytes > limit)
            throw new Error("gateway role probe response too large");
          chunks.push(value);
        }
      }
      const body = new Uint8Array(bytes);
      let offset = 0;
      for (const chunk of chunks) {
        body.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return {
        status: response.status,
        body: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
          body,
        ),
      };
    } catch {
      if (reader) void reader.cancel().catch(() => {});
      else void response?.body?.cancel().catch(() => {});
      return undefined;
    } finally {
      clearTimeout(timer);
      try {
        reader?.releaseLock();
      } catch {}
    }
  }
  // Source-verified method checks return before body, token, upstream, or MCP handling.
  const [model, broker] = await Promise.all([
    check("GET", "/v1/chat/completions"),
    check("OPTIONS", "/desktop/phanthy-token"),
  ]);
  if (!model || !broker) return "unknown";
  if (model.status === 404 && model.body === "" && broker.body === "") {
    if (broker.status === 405) return "model";
    if (broker.status === 404) return "legacy-model";
  }
  if (
    model.status === 403 &&
    model.body === "Forbidden" &&
    broker.status === 403 &&
    broker.body === "Forbidden"
  )
    return "computer-use";
  return "unknown";
}

async function selectDiscoveredGateway(
  listeners: Listener[],
  platform: NodeJS.Platform,
  controlPorts: Map<number, number>,
  probe: (gateway: DesktopGateway) => Promise<string>,
): Promise<DesktopGateway> {
  const candidates = gatewayCandidates(listeners, platform, controlPorts);
  if (candidates.length === 0)
    throw gatewayError(
      "官方桌面客户端已运行，但模型网关尚未启动",
      "phanthy_gateway_not_started",
    );
  if (candidates.length > 8)
    throw gatewayError(
      "官方回环候选过多，无法安全识别服务用途",
      "phanthy_gateway_ambiguous",
    );
  const roles = await Promise.all(
    candidates.map(async (candidate) => {
      try {
        return await probe(candidate);
      } catch {
        return "unknown";
      }
    }),
  );
  // Preserve the former single-listener compatibility, but explicitly reject MCP-only startup.
  if (candidates.length === 1 && roles[0] === "legacy-model")
    return candidates[0];
  const models = candidates.filter((_, index) => roles[index] === "model");
  if (
    models.length === 1 &&
    roles.every((role) => role === "model" || role === "computer-use")
  )
    return models[0];
  if (models.length === 0 && roles.every((role) => role === "unknown"))
    throw gatewayError(
      "官方桌面客户端已运行，但模型网关尚未就绪",
      "phanthy_gateway_not_started",
    );
  throw gatewayError(
    "无法唯一确认模型网关的服务用途；可用 PHANTHY_GATEWAY_URL 明确指定",
    "phanthy_gateway_ambiguous",
  );
}

export function parseLsofListeners(
  output: string,
  paths: Map<number, string>,
): Listener[] {
  let pid = 0;
  const listeners: Listener[] = [];
  for (const line of output.split(/\r?\n/)) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    if (!line.startsWith("n")) continue;
    const match = /^n([^:]+):(\d+)$/.exec(line);
    if (match)
      listeners.push({
        pid,
        path: paths.get(pid),
        address: match[1],
        port: Number(match[2]),
      });
  }
  return listeners;
}

export function parseWindowsNetstat(
  output: string,
  processes: { pid?: unknown; path?: unknown }[],
): Listener[] {
  const paths = new Map<number, string>(
    processes
      .filter(
        (item) =>
          Number.isSafeInteger(Number(item?.pid)) &&
          Number(item.pid) > 0 &&
          typeof item.path === "string" &&
          item.path.length > 0,
      )
      .map((item) => [Number(item.pid), String(item.path)]),
  );
  const listeners: Listener[] = [];
  for (const line of output.split(/\r?\n/)) {
    const fields = line.trim().split(/\s+/);
    if (
      fields.length !== 5 ||
      fields[0].toUpperCase() !== "TCP" ||
      fields[3].toUpperCase() !== "LISTENING"
    )
      continue;
    if (!/^\d+$/.test(fields[4])) continue;
    const pid = Number(fields[4]);
    if (!paths.has(pid)) continue;
    const local = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(fields[1]);
    if (!local) continue;
    const port = Number(local[2]);
    if (port < 1 || port > 65535) continue;
    const address = local[1].replace(/^\[|\]$/g, "");
    if (address !== "*" && !isIP(address.split("%")[0])) continue;
    listeners.push({ pid, path: paths.get(pid), address, port });
  }
  return listeners;
}

function windowsDiscoveryError(error: any, stage: string): BackendError {
  let reason = "命令失败";
  if (error?.killed || error?.code === "ETIMEDOUT") reason = "命令超时（15 秒）";
  else if (error?.code === "ENOENT") reason = "系统命令不存在（ENOENT）";
  else if (
    String(error?.stderr || "").includes("PHANTHY_OWNER_HELPER_UNAVAILABLE")
  )
    reason = "系统策略不允许读取进程所属用户";
  else if (
    String(error?.stderr || "").includes("PHANTHY_OWNER_QUERY_DENIED")
  )
    reason = "无法确认进程所属用户（权限不足或进程已退出）";
  else if (
    String(error?.stderr || "").includes("PHANTHY_PROCESS_PATH_UNAVAILABLE")
  )
    reason = "无法读取官方进程路径";
  else if (Number.isInteger(error?.code)) reason = `命令退出码 ${error.code}`;
  // Never expose raw stderr, command arguments or unrelated process/socket data.
  return gatewayError(
    `${stage}失败：${reason}；可用 PHANTHY_GATEWAY_URL 明确指定`,
    "phanthy_desktop_unavailable",
  );
}

const WINDOWS_DISCOVERY_SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$sidecars = @(Get-Process -Name claude-sidecar -ErrorAction SilentlyContinue)
if ($sidecars.Count -eq 0) { Write-Output '[]'; exit 0 }
# Query only the process owner's SID through native read-only APIs, not WMI.
try {
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Security.Principal;
public static class PhanthyProcessOwner {
  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr OpenProcess(uint access, bool inherit, int processId);
  [DllImport("advapi32.dll", SetLastError=true)] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
  [DllImport("advapi32.dll", SetLastError=true)] static extern bool GetTokenInformation(IntPtr token, int kind, IntPtr data, int size, out int needed);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  public static string Sid(int processId) {
    IntPtr process = OpenProcess(0x1000, false, processId);
    if (process == IntPtr.Zero) return null;
    try {
      IntPtr token;
      if (!OpenProcessToken(process, 0x0008, out token)) return null;
      try {
        int size;
        GetTokenInformation(token, 1, IntPtr.Zero, 0, out size);
        if (size <= 0) return null;
        IntPtr data = Marshal.AllocHGlobal(size);
        try {
          if (!GetTokenInformation(token, 1, data, size, out size)) return null;
          return new SecurityIdentifier(Marshal.ReadIntPtr(data)).Value;
        } finally { Marshal.FreeHGlobal(data); }
      } finally { CloseHandle(token); }
    } finally { CloseHandle(process); }
  }
}
'@
} catch { throw 'PHANTHY_OWNER_HELPER_UNAVAILABLE' }
$identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
try { $currentSid = $identity.User.Value } finally { $identity.Dispose() }
$items = @()
$ownerUnavailable = 0
$pathUnavailable = 0
foreach ($proc in $sidecars) {
  $ownerSid = [PhanthyProcessOwner]::Sid($proc.Id)
  if ([string]::IsNullOrEmpty($ownerSid)) { $ownerUnavailable++; continue }
  if ($ownerSid -ne $currentSid) { continue }
  $executable = $proc.Path
  if ([string]::IsNullOrWhiteSpace($executable)) { $pathUnavailable++; continue }
  $items += @{ pid = [int]$proc.Id; path = [string]$executable }
}
if ($items.Count -eq 0 -and $ownerUnavailable -gt 0) { throw 'PHANTHY_OWNER_QUERY_DENIED' }
if ($items.Count -eq 0 -and $pathUnavailable -gt 0) { throw 'PHANTHY_PROCESS_PATH_UNAVAILABLE' }
ConvertTo-Json -InputObject @($items) -Compress
`;

// Return only executable identity and listening sockets. Do not inspect process
// environments, credentials, command-line arguments or desktop conversations.
export async function discoverDesktopGateway({
  platform = process.platform,
  env = process.env,
  run = execFileAsync as (
    file: string,
    args: string[],
    options?: Record<string, unknown>,
  ) => Promise<{ stdout: string; stderr?: string }>,
  readControlPorts = readDesktopControlPorts,
  probe = probeGatewayRole,
}: {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  run?: (
    file: string,
    args: string[],
    options?: Record<string, unknown>,
  ) => Promise<{ stdout: string; stderr?: string }>;
  readControlPorts?: typeof readDesktopControlPorts;
  probe?: typeof probeGatewayRole;
} = {}): Promise<DesktopGateway> {
  const runImpl = (run ?? execFileAsync) as (
    file: string,
    args: string[],
    options?: Record<string, unknown>,
  ) => Promise<{ stdout: string; stderr?: string }>;
  if (env.PHANTHY_GATEWAY_URL)
    return {
      baseURL: validateGatewayUrl(env.PHANTHY_GATEWAY_URL),
      source: "environment",
    };
  if (platform === "darwin") {
    let stdout: string;
    try {
      ({ stdout } = await runImpl(
        "/usr/sbin/lsof",
        [
          "-nP",
          "-a",
          "-u",
          String(process.getuid?.() ?? 0),
          "-c",
          "claude-sidecar",
          "-iTCP",
          "-sTCP:LISTEN",
          "-Fpn",
        ],
        COMMAND_OPTIONS,
      ));
    } catch (error: any) {
      if (error?.code === 1 && !error?.stdout)
        throw gatewayError(
          "未检测到运行中的 PhanthyWork 桌面客户端",
          "phanthy_desktop_not_running",
        );
      throw gatewayError(
        "无法读取官方桌面监听端口",
        "phanthy_desktop_unavailable",
      );
    }
    const pids = [...new Set([...stdout.matchAll(/^p(\d+)$/gm)].map((m) => m[1]))];
    if (!pids.length)
      throw gatewayError(
        "未检测到运行中的 PhanthyWork 桌面客户端",
        "phanthy_desktop_not_running",
      );
    let processes: { stdout: string };
    try {
      processes = await runImpl(
        "/bin/ps",
        ["-p", pids.join(","), "-o", "pid=,comm="],
        COMMAND_OPTIONS,
      );
    } catch {
      throw gatewayError(
        "无法读取官方桌面进程信息",
        "phanthy_desktop_unavailable",
      );
    }
    const paths = new Map<number, string>(
      String(processes.stdout)
        .split(/\r?\n/)
        .flatMap((line) => {
          const match = /^\s*(\d+)\s+(.+?)\s*$/.exec(line);
          return match ? [[Number(match[1]), match[2]] as [number, string]] : [];
        }),
    );
    return selectDiscoveredGateway(
      parseLsofListeners(stdout, paths),
      platform,
      await readControlPorts(env, pids),
      probe as (gateway: DesktopGateway) => Promise<string>,
    );
  }
  if (platform === "win32") {
    let processes: { pid: number; path: string }[];
    try {
      const { stdout } = await runImpl(
        "powershell.exe",
        [
          "-NoLogo",
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          WINDOWS_DISCOVERY_SCRIPT,
        ],
        WINDOWS_COMMAND_OPTIONS,
      );
      const result = JSON.parse(String(stdout).replace(/^\uFEFF/, "").trim());
      processes = (Array.isArray(result) ? result : [result]).filter(
        (item: any) =>
          item &&
          typeof item.path === "string" &&
          Number.isSafeInteger(Number(item.pid)) &&
          Number(item.pid) > 0,
      );
    } catch (error) {
      throw windowsDiscoveryError(error, "Windows 官方进程枚举");
    }
    if (!processes.length)
      throw gatewayError(
        "未检测到当前用户运行的 PhanthyWork 桌面客户端",
        "phanthy_desktop_not_running",
      );
    let listeners: Listener[];
    try {
      const { stdout } = await runImpl(
        "netstat.exe",
        ["-ano", "-p", "tcp"],
        WINDOWS_COMMAND_OPTIONS,
      );
      listeners = parseWindowsNetstat(String(stdout), processes);
    } catch (error) {
      throw windowsDiscoveryError(error, "Windows 监听端口读取");
    }
    return selectDiscoveredGateway(
      listeners,
      platform,
      await readControlPorts(
        env,
        listeners.map((item) => item.pid),
      ),
      probe as (gateway: DesktopGateway) => Promise<string>,
    );
  }
  throw gatewayError(
    "当前系统不支持自动发现；可用 PHANTHY_GATEWAY_URL 指定已确认的官方网关",
    "phanthy_desktop_unavailable",
  );
}

function connectionRefused(error: any): boolean {
  if (error?.code === "ECONNREFUSED") return true;
  if (error?.cause) return connectionRefused(error.cause);
  return (
    Array.isArray(error?.errors) &&
    error.errors.length > 0 &&
    error.errors.every(connectionRefused)
  );
}

function withSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    promise
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", abort));
  });
}

/* -------------------------------------------------------------------------- */
/* Credentials (read-only first, refresh token persisted to file only)         */
/* -------------------------------------------------------------------------- */

export type PhanthyCredential = {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: number | null;
  source: "environment" | "keychain" | "file";
  keychainService?: string;
};

export function credentialsDirectory(env = process.env): string {
  return (env.PHANTHY_CONFIG_DIR || join(homedir(), ".phanthy-code")).normalize(
    "NFC",
  );
}

export function credentialsFile(env = process.env): string {
  return join(credentialsDirectory(env), ".credentials.json");
}

function keychainServiceCandidates(env = process.env): string[] {
  if (env.PHANTHY_CONFIG_DIR) {
    const suffix = createHash("sha256")
      .update(credentialsDirectory(env))
      .digest("hex")
      .slice(0, 8);
    return [`${KEYCHAIN_SERVICE}-${suffix}`];
  }
  const suffixed = `${KEYCHAIN_SERVICE}-${createHash("sha256")
    .update(credentialsDirectory(env))
    .digest("hex")
    .slice(0, 8)}`;
  return [...new Set([suffixed, KEYCHAIN_SERVICE])];
}

function keychainAccount(env: NodeJS.ProcessEnv): string {
  if (env.USER != null) return env.USER;
  try {
    return userInfo().username;
  } catch {
    return env.USERNAME || "claude-code-user";
  }
}

function security(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn("security", args, { stdio: ["ignore", "pipe", "ignore"] });
    let output = "";
    const timeout = setTimeout(() => {
      child.kill();
      reject(
        Object.assign(new Error("读取 Phanthy 钥匙串超时"), {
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
      if (code === 0) resolve(output);
      else
        reject(Object.assign(new Error(`security exited ${code}`), { code }));
    });
  });
}

function normalizeCredential(raw: any): Omit<PhanthyCredential, "source"> | null {
  const value = raw?.claudeAiOauth ?? raw;
  if (typeof value?.accessToken !== "string" || !value.accessToken.trim())
    return null;
  const expiresAt = value.expiresAt == null ? null : Number(value.expiresAt);
  if (expiresAt != null && !Number.isFinite(expiresAt)) return null;
  return {
    accessToken: value.accessToken,
    refreshToken: value.refreshToken || null,
    expiresAt,
  };
}

export function isCredentialValid(
  credential: PhanthyCredential | null | undefined,
  now = Date.now(),
): boolean {
  return Boolean(
    credential &&
      typeof credential.accessToken === "string" &&
      credential.accessToken.trim() &&
      (credential.expiresAt == null ||
        (Number.isFinite(credential.expiresAt) &&
          credential.expiresAt > now + CREDENTIAL_SKEW_MS)),
  );
}

async function readKeychain(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): Promise<PhanthyCredential | null> {
  if (platform !== "darwin") return null;
  const account = keychainAccount(env);
  for (const service of keychainServiceCandidates(env)) {
    try {
      const raw = await security([
        "find-generic-password",
        "-a",
        account,
        "-w",
        "-s",
        service,
      ]);
      const credential = normalizeCredential(JSON.parse(raw));
      if (credential)
        return { ...credential, source: "keychain", keychainService: service };
    } catch {}
  }
  return null;
}

async function readCredentialFile(
  env: NodeJS.ProcessEnv,
): Promise<PhanthyCredential | null> {
  try {
    const credential = normalizeCredential(
      JSON.parse(await readFile(credentialsFile(env), "utf8")),
    );
    return credential ? { ...credential, source: "file" } : null;
  } catch {
    return null;
  }
}

export async function readCredentials(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Promise<PhanthyCredential | null> {
  if (env.PHANTHY_CODE_OAUTH_TOKEN?.trim()) {
    return {
      accessToken: env.PHANTHY_CODE_OAUTH_TOKEN,
      refreshToken: null,
      expiresAt: null,
      source: "environment",
    };
  }
  const keychain = await readKeychain(env, platform);
  if (isCredentialValid(keychain)) return keychain;
  const file = await readCredentialFile(env);
  if (isCredentialValid(file)) return file;
  return keychain || file;
}

async function atomicWrite(path: string, contents: string): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, contents, { mode: 0o600 });
  if (process.platform !== "win32") await chmod(temporary, 0o600);
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      await rename(temporary, path);
      return;
    } catch (error: any) {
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
      await delay(100 * (attempt + 1));
    }
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Persist a refreshed token to the credential file only. Never pass the token
 * through the keychain command line (argv is visible to other local users).
 */
async function writeCredentialFile(
  credential: PhanthyCredential,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const payload = JSON.stringify({
    claudeAiOauth: {
      accessToken: credential.accessToken,
      refreshToken: credential.refreshToken || "",
      expiresAt: credential.expiresAt ?? null,
      scopes: SCOPES.split(" "),
    },
  });
  await atomicWrite(credentialsFile(env), payload);
}

async function acquireRefreshLock(
  env: NodeJS.ProcessEnv,
): Promise<() => Promise<void>> {
  const lockPath = join(credentialsDirectory(env), ".phanthywork-refresh.lock");
  await mkdir(credentialsDirectory(env), { recursive: true });
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    try {
      await mkdir(lockPath);
      await writeFile(
        join(lockPath, "owner.json"),
        JSON.stringify({ pid: process.pid, createdAt: Date.now() }),
      );
      return async () => rm(lockPath, { recursive: true, force: true });
    } catch (error: any) {
      if (error?.code !== "EEXIST") throw error;
      try {
        const details = await stat(lockPath);
        if (Date.now() - details.mtimeMs > REFRESH_LOCK_STALE_MS) {
          await rm(lockPath, { recursive: true, force: true });
          continue;
        }
      } catch {
        continue;
      }
      await delay(150);
    }
  }
  throw new BackendError(
    "phanthy_unavailable",
    "等待 PhanthyWork 凭证刷新锁超时，请稍后重试。",
    "phanthy_credentials_unavailable",
  );
}

async function refreshCredential(
  refreshToken: string,
  fetchImpl: typeof fetch,
  now: () => number,
): Promise<Pick<PhanthyCredential, "accessToken" | "refreshToken" | "expiresAt">> {
  let response: Response;
  try {
    response = await fetchImpl(TOKEN_ENDPOINT, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        client_id: CLIENT_ID,
        scope: SCOPES,
      }),
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new BackendError(
      "phanthy_unavailable",
      "刷新 PhanthyWork 登录凭证失败，请检查网络或重新登录桌面客户端。",
      "phanthy_credentials_unavailable",
    );
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    const reason = [400, 401, 403].includes(response.status)
      ? "phanthy_auth_rejected"
      : "phanthy_credentials_unavailable";
    throw new BackendError(
      "phanthy_unavailable",
      `刷新 PhanthyWork 登录凭证失败（HTTP ${response.status}）。`,
      reason,
    );
  }
  const body: any = await response.json().catch(() => null);
  if (!body?.access_token)
    throw new BackendError(
      "phanthy_unavailable",
      "刷新 PhanthyWork 登录凭证失败：响应缺少 access_token。",
      "phanthy_credentials_unavailable",
    );
  return {
    accessToken: body.access_token,
    refreshToken: body.refresh_token || refreshToken,
    expiresAt: now() + Number(body.expires_in || 1800) * 1000,
  };
}

export type TokenProvider = (options?: {
  forceRefresh?: boolean;
  rejectedToken?: string | null;
}) => Promise<string>;

export function createTokenProvider({
  env = process.env,
  platform = process.platform,
  fetchImpl = fetch,
  readCredentialsImpl = (e: NodeJS.ProcessEnv) => readCredentials(e, platform),
  writeCredentialImpl = writeCredentialFile,
  now = Date.now,
}: {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  fetchImpl?: typeof fetch;
  readCredentialsImpl?: (env: NodeJS.ProcessEnv) => Promise<PhanthyCredential | null>;
  writeCredentialImpl?: (
    credential: PhanthyCredential,
    env: NodeJS.ProcessEnv,
  ) => Promise<void>;
  now?: () => number;
} = {}): TokenProvider {
  let cached: PhanthyCredential | null = null;
  let inflight: Promise<string> | null = null;

  async function resolve(options: {
    forceRefresh?: boolean;
    rejectedToken?: string | null;
  }): Promise<string> {
    if (
      !options.forceRefresh &&
      cached &&
      (isCredentialValid(cached, now()) ||
        (cached.accessToken && !cached.refreshToken))
    )
      return cached.accessToken;
    const current = await readCredentialsImpl(env);
    if (
      !options.forceRefresh &&
      current &&
      (isCredentialValid(current, now()) ||
        (current.accessToken && !current.refreshToken))
    ) {
      cached = current;
      return current.accessToken;
    }

    const release = await acquireRefreshLock(env);
    try {
      const latest = await readCredentialsImpl(env);
      if (
        latest &&
        isCredentialValid(latest, now()) &&
        (!options.forceRefresh ||
          (options.rejectedToken &&
            latest.accessToken !== options.rejectedToken))
      ) {
        cached = latest;
        return latest.accessToken;
      }
      if (!latest?.refreshToken) {
        if (
          latest?.accessToken &&
          (!options.forceRefresh ||
            latest.accessToken !== options.rejectedToken)
        ) {
          cached = latest;
          return latest.accessToken;
        }
        throw new BackendError(
          "phanthy_unavailable",
          "未找到 PhanthyWork 登录凭证，请先登录 PhanthyWork 桌面客户端。",
          "phanthy_credentials_unavailable",
        );
      }
      try {
        const fresh = {
          ...(await refreshCredential(latest.refreshToken, fetchImpl, now)),
          source: latest.source,
          ...(latest.keychainService
            ? { keychainService: latest.keychainService }
            : {}),
        };
        await writeCredentialImpl(fresh, env);
        cached = fresh;
        return fresh.accessToken;
      } catch (error) {
        // Another official client may just have rotated the single-use refresh token.
        for (let attempt = 0; attempt < 5; attempt++) {
          await delay(300);
          const rotated = await readCredentialsImpl(env);
          if (rotated && isCredentialValid(rotated, now())) {
            cached = rotated;
            return rotated.accessToken;
          }
          if (rotated?.refreshToken && rotated.refreshToken !== latest.refreshToken) {
            const fresh = {
              ...(await refreshCredential(rotated.refreshToken, fetchImpl, now)),
              source: rotated.source,
              ...(rotated.keychainService
                ? { keychainService: rotated.keychainService }
                : {}),
            };
            await writeCredentialImpl(fresh, env);
            cached = fresh;
            return fresh.accessToken;
          }
        }
        throw error;
      }
    } finally {
      await release();
    }
  }

  return async function getValidToken(options = {}) {
    if (options.forceRefresh && inflight) await inflight.catch(() => {});
    if (!inflight)
      inflight = resolve(options).finally(() => {
        inflight = null;
      });
    return inflight;
  };
}

/* -------------------------------------------------------------------------- */
/* Device header (async, cached; never runs a synchronous subprocess)          */
/* -------------------------------------------------------------------------- */

function commandLines(
  run: typeof execFileAsync,
  command: string,
  args: string[],
): Promise<string[]> {
  return Promise.resolve()
    .then(() =>
      run(command, args, {
        encoding: "utf8",
        timeout: 500,
        maxBuffer: 64 * 1024,
        windowsHide: true,
      }),
    )
    .then(({ stdout }: any) =>
      String(stdout)
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .slice(0, 80),
    )
    .catch(() => []);
}

async function routeLines(os: typeof nodeOs): Promise<string[]> {
  if (os.platform() === "linux")
    return commandLines(execFileAsync as any, "ip", ["route"]);
  if (os.platform() === "darwin")
    return commandLines(execFileAsync as any, "route", ["-n", "get", "default"]);
  if (os.platform() === "win32")
    return commandLines(execFileAsync as any, "route", ["print", "-4"]);
  return [];
}

function defaultGateway(lines: string[]): string | null {
  return (
    lines
      .map(
        (line) =>
          line.match(/^default\s+via\s+((?:\d{1,3}\.){3}\d{1,3})\b/)?.[1] ??
          line.match(/^gateway:\s*((?:\d{1,3}\.){3}\d{1,3})\b/)?.[1] ??
          line.match(/^\s*0\.0\.0\.0\s+0\.0\.0\.0\s+((?:\d{1,3}\.){3}\d{1,3})\b/)?.[1],
      )
      .find((address) => address !== undefined) ?? null
  );
}

function ipv4Addresses(value: unknown): string[] {
  if (typeof value !== "string") return [];
  return value.match(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g) ?? [];
}

function validIpv4(value: string): boolean {
  const parts = value.split(".");
  return (
    parts.length === 4 &&
    parts.every(
      (part) =>
        /^\d+$/.test(part) && Number(part) >= 0 && Number(part) <= 255,
    )
  );
}

function networkInterfaces(os: typeof nodeOs) {
  try {
    return Object.entries(os.networkInterfaces()).flatMap(([name, entries]) =>
      (entries ?? []).map((entry: any) => ({
        name,
        address: entry.address,
        family: String(entry.family),
        internal: entry.internal,
        cidr: entry.cidr,
        netmask: entry.netmask,
        mac: entry.mac,
        scopeid: entry.scopeid,
      })),
    );
  } catch {
    return [];
  }
}

/** Match the Codeo device payload without reading identity or credential stores. */
export async function createDevicePayload({
  cliVersion,
  os = nodeOs,
  now = () => new Date(),
}: {
  cliVersion: string;
  os?: typeof nodeOs;
  now?: () => Date;
}) {
  if (!validVersion(cliVersion))
    throw new TypeError("A valid Codeo CLI version is required");
  const lines = await routeLines(os);
  const interfaces = networkInterfaces(os);
  const gateway = defaultGateway(lines);
  const ipCandidates = [
    ...interfaces.flatMap((entry: any) =>
      [entry.address, entry.cidr, entry.netmask, entry.name, entry.mac].flatMap(
        ipv4Addresses,
      ),
    ),
    ...lines.flatMap(ipv4Addresses),
    ...ipv4Addresses(gateway),
  ]
    .filter(validIpv4)
    .filter((address, index, all) => all.indexOf(address) === index)
    .slice(0, 256);
  let username: string | null = null;
  try {
    username = os.userInfo().username;
  } catch {}
  return {
    version: 1,
    collectedAt: now().toISOString(),
    cliVersion,
    hostname: os.hostname(),
    username,
    platform: os.platform(),
    arch: os.arch(),
    osRelease: os.release(),
    ipCandidates,
    networkInterfaces: interfaces
      .filter(
        (entry: any) =>
          entry.family === "IPv4" || entry.family === "4",
      )
      .sort(
        (first: any, second: any) =>
          Number(first.internal) - Number(second.internal),
      )
      .slice(0, 32),
    routes: lines
      .filter(
        (line) => line.startsWith("default") || ipv4Addresses(line).length > 0,
      )
      .slice(0, 32),
    defaultGateway: gateway,
  };
}

export async function createDeviceHeader(options: {
  cliVersion: string;
  os?: typeof nodeOs;
  now?: () => Date;
}): Promise<string> {
  return Buffer.from(
    JSON.stringify(await createDevicePayload(options)),
    "utf8",
  ).toString("base64url");
}

/* -------------------------------------------------------------------------- */
/* Model catalog                                                               */
/* -------------------------------------------------------------------------- */

export type PhanthyCatalogModel = {
  id: string;
  label?: string;
  name?: string;
  context_window?: number;
  max_output_tokens?: number;
  limits?: {
    context_window?: number;
    max_input_tokens?: number;
    max_output_tokens?: number;
  };
  modalities?: { input?: unknown; output?: unknown };
  capabilities?: Record<string, unknown>;
};

export type PhanthyCatalog = {
  schema_version: 1;
  models: PhanthyCatalogModel[];
  default_model: string;
};

function positiveInteger(...values: unknown[]): number | undefined {
  for (const value of values) {
    const parsed = Number(value);
    if (Number.isInteger(parsed) && parsed > 0) return parsed;
  }
  return undefined;
}

export function validateCatalog(value: any): PhanthyCatalog {
  if (!value || value.schema_version !== 1 || !Array.isArray(value.models)) {
    throw new Error("Phanthy 模型目录格式无效");
  }
  const models = value.models.filter(
    (model: any) => typeof model?.id === "string" && model.id.trim(),
  );
  if (models.length === 0) throw new Error("Phanthy 模型目录为空");
  const ids = models.map((model: any) => model.id);
  if (new Set(ids).size !== ids.length)
    throw new Error("Phanthy 模型目录包含重复 ID");
  const defaultModel = ids.includes(value.default_model)
    ? value.default_model
    : ids[0];
  return { schema_version: 1, models, default_model: defaultModel };
}

function normalizeInputModalities(model: PhanthyCatalogModel): string[] {
  const declared = Array.isArray(model.modalities?.input)
    ? model.modalities!.input.filter(
        (item): item is string => typeof item === "string" && item.length > 0,
      )
    : undefined;
  let input =
    declared && declared.length > 0 ? [...new Set(declared)] : ["text"];
  const capabilities = model.capabilities ?? {};
  // Codeo permits images when input modalities are omitted, and ORs in vision=true.
  if (!declared || capabilities.vision === true)
    input = [...new Set([...input, "image"])];
  return input;
}

function reasoningEfforts(model: PhanthyCatalogModel): string[] {
  const capabilities = model.capabilities ?? {};
  const declared = Array.isArray(capabilities.reasoning_efforts)
    ? (capabilities.reasoning_efforts as unknown[]).filter(
        (effort): effort is string =>
          typeof effort === "string" &&
          effort.length > 0 &&
          effort.length <= 32 &&
          !/[\x00-\x1f\x7f]/.test(effort),
      )
    : [];
  if (declared.length) return [...new Set(declared)];
  if (capabilities.glm_reasoning_effort === true) return ["low", "high", "max"];
  if (VERIFIED_REASONING_MODELS.has(model.id)) return ["none", "high"];
  return [];
}

export function convertCatalog(
  catalog: PhanthyCatalog,
  source: "remote" | "cache",
): any[] {
  return catalog.models.map((model) => {
    const capabilities = model.capabilities ?? {};
    const context =
      positiveInteger(model.context_window) ??
      positiveInteger(model.limits?.context_window) ??
      positiveInteger(model.limits?.max_input_tokens);
    const output =
      positiveInteger(model.max_output_tokens) ??
      positiveInteger(model.limits?.max_output_tokens) ??
      (context ? DEFAULT_OUTPUT_TOKENS : undefined);
    const efforts = reasoningEfforts(model);
    const reasoning =
      capabilities.thinking === true ||
      capabilities.adaptive_thinking === true ||
      capabilities.glm_reasoning_effort === true ||
      capabilities.gpt_reasoning_effort === true ||
      capabilities.effort === true ||
      capabilities.max_effort === true ||
      efforts.length > 0 ||
      VERIFIED_REASONING_MODELS.has(model.id);
    return {
      id: model.id,
      name: model.label || model.name || model.id,
      inputModalities: normalizeInputModalities(model),
      reasoningEfforts: efforts.map((reasoningEffort) => ({ reasoningEffort })),
      reasoning,
      source: source === "remote" ? "client_catalog" : "client_catalog_cache",
      verification: "declared",
      ...(context
        ? {
            limits: {
              limit: { context, output: output ?? DEFAULT_OUTPUT_TOKENS },
              publishedContext: context,
              publishedSource: MODEL_CATALOG_ENDPOINT,
              runtimeSource: "PhanthyWork account model catalog",
              verifiedAt: new Date().toISOString().slice(0, 10),
            },
          }
        : {}),
    };
  });
}

async function readBoundedText(
  response: Response,
  maxBytes = 64 * 1024,
): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) break;
      chunks.push(value);
    }
  } catch {
  } finally {
    void reader.cancel().catch(() => {});
    try {
      reader.releaseLock();
    } catch {}
  }
  const bytes = new Uint8Array(Math.min(total, maxBytes));
  let offset = 0;
  for (const chunk of chunks) {
    const take = Math.min(chunk.byteLength, bytes.length - offset);
    if (take <= 0) break;
    bytes.set(chunk.subarray(0, take), offset);
    offset += take;
  }
  return new TextDecoder("utf-8").decode(bytes);
}

function safeErrorCode(raw: unknown): string | undefined {
  return typeof raw === "string" && /^[a-zA-Z0-9_.:-]{1,80}$/.test(raw)
    ? raw
    : undefined;
}

function extractSafeErrorCode(text: string): string | undefined {
  try {
    const parsed = JSON.parse(text);
    return (
      safeErrorCode(parsed?.error?.code) ??
      safeErrorCode(parsed?.error?.type) ??
      safeErrorCode(parsed?.code)
    );
  } catch {
    return undefined;
  }
}

/* -------------------------------------------------------------------------- */
/* Client                                                                      */
/* -------------------------------------------------------------------------- */

export type PhanthyClientOptions = {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  fetchImpl?: typeof fetch;
  discover?: typeof discoverDesktopGateway;
  cachePath?: string;
  now?: () => number;
  clientVersion?: string;
  projectId?: string;
  tokenProvider?: TokenProvider;
  catalogFetch?: typeof fetch;
  deviceHeaderBuilder?: (cliVersion: string) => Promise<string>;
  gatewayCacheTtlMs?: number;
};

function modelCacheFile(env: NodeJS.ProcessEnv): string {
  const directory = env.PHANTHY_CONFIG_DIR || join(homedir(), ".phanthy-code");
  return join(directory, "phanthywork-models-cache.json");
}

export class PhanthyClient {
  private env: NodeJS.ProcessEnv;
  private platform: NodeJS.Platform;
  private fetchImpl: typeof fetch;
  private catalogFetch: typeof fetch;
  private discover: typeof discoverDesktopGateway;
  private cachePath: string;
  private now: () => number;
  private tokens: TokenProvider;
  private projectId?: string;
  private gatewayCacheTtlMs: number;
  private deviceHeaderBuilder: (cliVersion: string) => Promise<string>;
  private clientVersion: string;
  private versionDetected = false;
  private gatewayCache?: DesktopGateway;
  private gatewayCachedUntil = 0;
  private gatewayPending?: Promise<DesktopGateway>;
  private catalog: any[] = [];
  private until = 0;
  private pending?: Promise<any[]>;
  private deviceHeader?: {
    value: string;
    cliVersion: string;
    until: number;
  };
  private devicePending?: Promise<string>;

  constructor(options: PhanthyClientOptions = {}) {
    this.env = options.env ?? process.env;
    this.platform = options.platform ?? process.platform;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.catalogFetch = options.catalogFetch ?? this.fetchImpl;
    this.discover = options.discover ?? discoverDesktopGateway;
    this.cachePath = options.cachePath ?? modelCacheFile(this.env);
    this.now = options.now ?? Date.now;
    this.projectId =
      options.projectId ??
      (this.env.PHANTHY_PROJECT_ID?.trim() &&
      !/[\x00-\x1f\x7f]/.test(this.env.PHANTHY_PROJECT_ID)
        ? this.env.PHANTHY_PROJECT_ID.trim()
        : undefined);
    this.gatewayCacheTtlMs = options.gatewayCacheTtlMs ?? 30_000;
    this.deviceHeaderBuilder =
      options.deviceHeaderBuilder ??
      ((cliVersion) => createDeviceHeader({ cliVersion }));
    const configured = options.clientVersion ?? this.env.PHANTHY_CODEO_VERSION;
    this.clientVersion = validVersion(configured)
      ? configured
      : FALLBACK_CLIENT_VERSION;
    this.tokens =
      options.tokenProvider ??
      createTokenProvider({
        env: this.env,
        platform: this.platform,
        fetchImpl: this.fetchImpl,
        now: this.now,
      });
    if (!options.clientVersion) void this.detectClientVersion();
  }

  private async detectClientVersion() {
    if (this.versionDetected) return;
    this.versionDetected = true;
    // Prefer the desktop-bundled phanthy-codeo (the official client whose
    // headers we mirror), then any user-installed CLI on PATH.
    const candidates: string[] = [];
    const app = this.env.CORTEX_PHANTHY_APP?.trim();
    if (app) {
      if (this.platform === "darwin")
        candidates.push(join(app, "Contents", "MacOS", "phanthy-codeo"));
      else if (this.platform === "win32")
        candidates.push(join(app, "phanthy-codeo.exe"));
    }
    if (this.platform === "darwin")
      candidates.push(
        "/Applications/PhanthyWork.app/Contents/MacOS/phanthy-codeo",
        "/Applications/Aether.app/Contents/MacOS/phanthy-codeo",
      );
    candidates.push(...codeoPaths(this.env, this.platform));
    for (const executable of [...new Set(candidates)]) {
      try {
        const { stdout } = await execFileAsync(executable, ["--version"], {
          encoding: "utf8",
          timeout: 3000,
          maxBuffer: 64 * 1024,
          windowsHide: true,
        });
        const match = String(stdout).match(
          /(?:^|[^\d])(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:[^\d]|$)/,
        );
        const detected = match?.[1];
        if (validVersion(detected)) {
          if (detected !== this.clientVersion) {
            this.clientVersion = detected;
            this.deviceHeader = undefined;
          }
          return;
        }
      } catch {}
    }
  }

  get version() {
    return this.clientVersion;
  }

  invalidate() {
    this.until = 0;
    this.gatewayCache = undefined;
    this.gatewayCachedUntil = 0;
  }

  async resolveGateway(signal?: AbortSignal): Promise<DesktopGateway> {
    signal?.throwIfAborted();
    if (this.gatewayCache && this.now() < this.gatewayCachedUntil)
      return this.gatewayCache;
    this.gatewayCache = undefined;
    if (!this.gatewayPending) {
      this.gatewayPending = Promise.resolve()
        .then(() => this.discover({ platform: this.platform, env: this.env }))
        .then((gateway) => {
          const resolved = {
            ...gateway,
            baseURL: validateGatewayUrl(gateway.baseURL),
          };
          this.gatewayCache = resolved;
          this.gatewayCachedUntil = this.now() + this.gatewayCacheTtlMs;
          return resolved;
        })
        .finally(() => {
          this.gatewayPending = undefined;
        });
    }
    return withSignal(this.gatewayPending, signal);
  }

  private async sendToGateway(
    path: string,
    init: RequestInit,
    signal?: AbortSignal,
  ): Promise<Response> {
    let gateway = await this.resolveGateway(signal);
    for (let attempt = 0; attempt < 2; attempt++) {
      signal?.throwIfAborted();
      const target = new URL(gateway.baseURL + path);
      try {
        // Block redirects so a local response cannot forward credentials to another origin.
        return await this.fetchImpl(target, {
          ...init,
          signal,
          redirect: "error",
        });
      } catch (error) {
        if (signal?.aborted || !connectionRefused(error) || attempt > 0)
          throw error;
        // ECONNREFUSED occurs before a TCP request is delivered. Other network errors,
        // HTTP errors and partially received streams must never be replayed here.
        const previous = gateway;
        this.gatewayCache = undefined;
        this.gatewayCachedUntil = 0;
        gateway = await this.resolveGateway(signal);
        if (gateway.baseURL === previous.baseURL)
          throw gatewayError(
            "网关连接被拒绝，客户端可能正在退出或尚未就绪",
            "phanthy_desktop_unavailable",
          );
      }
    }
    throw gatewayError("网关请求未能发出", "phanthy_desktop_unavailable");
  }

  private async deviceHeaderValue(signal?: AbortSignal): Promise<string | undefined> {
    const version = this.clientVersion;
    const now = this.now();
    if (
      this.deviceHeader &&
      this.deviceHeader.cliVersion === version &&
      this.deviceHeader.until > now
    )
      return this.deviceHeader.value;
    if (!this.devicePending) {
      this.devicePending = Promise.resolve()
        .then(() => this.deviceHeaderBuilder(version))
        .then((value) => {
          if (
            typeof value !== "string" ||
            !/^[A-Za-z0-9_-]+$/.test(value)
          )
            throw new Error("invalid-device-header");
          this.deviceHeader = {
            value,
            cliVersion: version,
            until: this.now() + 10 * 60_000,
          };
          return value;
        })
        .catch(() => this.deviceHeader?.value ?? "")
        .finally(() => {
          this.devicePending = undefined;
        });
    }
    // Serve a stale header immediately while the refreshed value is built.
    if (this.deviceHeader && this.deviceHeader.cliVersion === version)
      return this.deviceHeader.value;
    const value = await withSignal(this.devicePending, signal);
    return value || undefined;
  }

  private async catalogRequest(
    token: string,
  ): Promise<{ response: Response; token: string }> {
    const request = (bearer: string) =>
      this.catalogFetch(MODEL_CATALOG_ENDPOINT, {
        headers: {
          authorization: `Bearer ${bearer}`,
          "user-agent": `phanthy-codeo/${this.clientVersion}`,
          "x-phanthy-product": "phanthy_code",
        },
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
    let response = await request(token);
    if (response.status === 401) {
      await response.body?.cancel().catch(() => {});
      const fresh = await this.tokens({
        forceRefresh: true,
        rejectedToken: token,
      });
      token = fresh;
      response = await request(token);
    }
    return { response, token };
  }

  private async loadCatalog(): Promise<{
    catalog: PhanthyCatalog;
    source: "remote" | "cache";
  }> {
    let remoteError: any;
    try {
      const token = await this.tokens();
      const { response } = await this.catalogRequest(token);
      if (!response.ok) {
        const leaseReason = safeErrorCode(
          response.headers.get("x-phanthy-lease-reason") ?? undefined,
        );
        let bodyCode: string | undefined;
        try {
          bodyCode = extractSafeErrorCode(await readBoundedText(response));
        } catch {}
        const detail = bodyCode || leaseReason;
        const error = new Error(
          `HTTP ${response.status}${detail ? ` (${detail})` : ""}`,
        ) as any;
        error.status = response.status;
        error.detail = detail;
        throw error;
      }
      const catalog = validateCatalog(await response.json());
      await this.writeCatalogCache(catalog).catch(() => {});
      return { catalog, source: "remote" };
    } catch (error) {
      remoteError = error;
    }
    if (remoteError instanceof BackendError) throw remoteError;
    const status = Number(remoteError?.status);
    if (status === 401 || status === 403)
      throw new BackendError(
        "phanthy_unavailable",
        "PhanthyWork 拒绝了模型目录访问，请检查桌面客户端登录状态。",
        "phanthy_auth_rejected",
      );
    try {
      const cached = validateCatalog(
        JSON.parse(await readFile(this.cachePath, "utf8")),
      );
      return { catalog: cached, source: "cache" };
    } catch {}
    const timedOut =
      remoteError?.name === "TimeoutError" ||
      remoteError?.name === "AbortError" ||
      remoteError?.code === "ETIMEDOUT";
    throw new BackendError(
      "phanthy_unavailable",
      "无法读取 PhanthyWork 模型列表，请确认桌面客户端已启动并登录。",
      timedOut ? "phanthy_catalog_timeout" : "phanthy_catalog_unavailable",
    );
  }

  private async writeCatalogCache(catalog: PhanthyCatalog): Promise<void> {
    await mkdir(join(this.cachePath, ".."), { recursive: true });
    const temporary = `${this.cachePath}.${process.pid}.tmp`;
    await writeFile(temporary, `${JSON.stringify(catalog)}\n`, { mode: 0o600 });
    await rename(temporary, this.cachePath);
  }

  async models(refresh = false): Promise<any[]> {
    if (this.pending) return this.pending;
    if (!refresh && this.until > this.now() && this.catalog.length)
      return this.catalog;
    this.pending = (async () => {
      try {
        // A closed desktop must fail before accessing credentials or contacting the catalog.
        await this.resolveGateway();
        const { catalog, source } = await this.loadCatalog();
        this.catalog = convertCatalog(catalog, source);
        this.until = this.now() + 60_000;
        return this.catalog;
      } catch (error) {
        // Keep the last good catalog; retry on the next call.
        this.until = 0;
        throw error;
      }
    })();
    try {
      return await this.pending;
    } finally {
      this.pending = undefined;
    }
  }

  modelLimits(model: string) {
    return this.catalog.find((m) => m.id === model)?.limits ?? null;
  }

  private chatSessionId(options: any): string {
    const candidate = options?.execution?.sessionId;
    if (
      typeof candidate === "string" &&
      candidate.length > 0 &&
      candidate.length <= 256 &&
      !/[\x00-\x1f\x7f]/.test(candidate) &&
      !/cortex/i.test(candidate)
    )
      return candidate;
    return "conv_" + randomUUID();
  }

  private async buildChatHeaders(
    signal: AbortSignal,
    options: any,
  ): Promise<Record<string, string>> {
    const token = await this.tokens();
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "text/event-stream",
      authorization: `Bearer ${token}`,
      "user-agent": `phanthy-codeo/${this.clientVersion}`,
      "x-phanthy-product": "phanthy_code",
      "x-phanthy-client-source": "desktop",
      "x-phanthy-session": this.chatSessionId(options),
      "x-phanthy-request": randomUUID(),
    };
    if (this.projectId) headers["x-phanthy-project"] = this.projectId;
    const device = await this.deviceHeaderValue(signal);
    if (device) headers["x-phanthy-cli-device"] = device;
    return headers;
  }

  private async sendChat(
    body: any,
    headers: Record<string, string>,
    signal: AbortSignal,
  ): Promise<Response> {
    return this.sendToGateway(
      "/chat/completions",
      {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      },
      signal,
    );
  }

  async chat(
    body: any,
    signal: AbortSignal,
    options: any = {},
  ): Promise<Response> {
    signal?.throwIfAborted();
    await this.resolveGateway(signal);
    signal.throwIfAborted();
    options.onStage?.("client_ready_ms");
    const headers = await this.buildChatHeaders(signal, options);
    signal.throwIfAborted();
    let response = await this.sendChat(body, headers, signal);
    if (response.status === 401) {
      // Expired or revoked token: refresh once and replay the same request.
      const rejected = headers.authorization.replace(/^Bearer /, "");
      await response.body?.cancel().catch(() => {});
      const token = await this.tokens({
        forceRefresh: true,
        rejectedToken: rejected,
      });
      headers.authorization = `Bearer ${token}`;
      signal.throwIfAborted();
      response = await this.sendChat(body, headers, signal);
    }
    return response;
  }
}

export const phanthyClient = new PhanthyClient();
export const phanthyModels = (refresh = true) => phanthyClient.models(refresh);
