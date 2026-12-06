import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { open } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { isIP } from "node:net"

const execFileAsync = promisify(execFile)
export const LOGICAL_BASE_URL = "http://127.0.0.1:1/v1"
const COMMAND_OPTIONS = { timeout: 5000, maxBuffer: 1024 * 1024, windowsHide: true }
const WINDOWS_COMMAND_OPTIONS = { ...COMMAND_OPTIONS, timeout: 15_000 }

function gatewayError(message) {
  return Object.assign(new Error(`PhanthyWork 本地模型网关不可用：${message}。请打开并登录 PhanthyWork 桌面客户端，必要时先启动一个 Phanthy-codeo 会话，然后重试；运行对应接入工具的 doctor 查看状态。`), { code: "PHANTHY_GATEWAY_UNAVAILABLE", statusCode: 503 })
}

export function validateGatewayUrl(value) {
  const url = new URL(value)
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port ||
      url.username || url.password || url.search || url.hash || !["/v1", "/v1/"].includes(url.pathname)) {
    throw new Error("PHANTHY_GATEWAY_URL 必须是本机回环地址，例如 http://127.0.0.1:55534/v1")
  }
  return url.href.replace(/\/$/, "")
}

export function parseDesktopControlPorts(text) {
  const ports = new Map()
  for (const line of text.split(/\r?\n/)) {
    try {
      const { event } = JSON.parse(line)
      if (event?.type === "server_ready" && Number.isInteger(event.sidecarPid) && Number.isInteger(event.port)) {
        ports.set(event.sidecarPid, event.port)
      }
    } catch {}
  }
  return ports
}

async function readDesktopControlPorts(env, pids) {
  const root = env.PHANTHY_CONFIG_DIR || env.CLAUDE_CONFIG_DIR || join(homedir(), ".phanthy-code")
  let file
  try {
    file = await open(join(root, "desktop", "diagnostics", "desktop-sidecar-events.jsonl"), "r")
    const { size } = await file.stat()
    const ports = new Map()
    let position = size
    let carry = ""
    // Search backwards for the active PIDs, not just the last log line. Bound
    // disk work; if an old event is unavailable selection must fail safely.
    const floor = Math.max(0, size - 8 * 1024 * 1024)
    while (position > floor && !pids.every((pid) => ports.has(Number(pid)))) {
      const length = Math.min(position - floor, 256 * 1024)
      position -= length
      const buffer = Buffer.alloc(length)
      const { bytesRead } = await file.read(buffer, 0, length, position)
      const lines = (buffer.subarray(0, bytesRead).toString("utf8") + carry).split("\n")
      carry = position > 0 ? lines.shift() || "" : ""
      for (const [pid, port] of parseDesktopControlPorts(lines.join("\n"))) {
        if (!ports.has(pid)) ports.set(pid, port)
      }
    }
    return ports
  } catch {
    return new Map()
  } finally {
    await file?.close()
  }
}

function gatewayCandidates(listeners, platform, controlPorts = new Map()) {
  const candidates = new Map()
  for (const listener of listeners) {
    const pid = Number(listener.pid)
    const path = String(listener.path || "")
    const official = platform === "darwin"
      ? /\/PhanthyWork\.app\/Contents\/MacOS\/claude-sidecar$/.test(path)
      : /[\\/]claude-sidecar\.exe$/i.test(path) && (controlPorts.has(pid) || /(?:^|[\\/])[^\\/]*phanthy[^\\/]*[\\/]/i.test(path))
    const port = Number(listener.port)
    // The desktop control server can also bind loopback on some installations.
    // Exclude its PID+port recorded by the desktop's server_ready diagnostic event.
    if (controlPorts.get(pid) === port) continue
    // The model gateway binds IPv4 loopback.
    // Never probe arbitrary ports, or choose codeo's separate control server.
    if (!official || listener.address !== "127.0.0.1" || !Number.isInteger(port) || port < 1 || port > 65535) continue
    const managementKnown = controlPorts.has(pid) || listeners.some((other) => Number(other.pid) === pid && ["*", "0.0.0.0", "::"].includes(other.address))
    if (!managementKnown) continue
    const controlPort = controlPorts.get(pid)
    const verifiedControl = Number.isInteger(controlPort) && controlPort > 0 && controlPort <= 65535
      && controlPort !== port && listeners.some((other) => Number(other.pid) === pid
        && Number(other.port) === controlPort && ["127.0.0.1", "0.0.0.0", "::", "*"].includes(other.address))
    candidates.set(`${pid}:${port}`, {
      baseURL: `http://127.0.0.1:${port}/v1`, pid, source: "desktop-process",
      ...(verifiedControl ? { controlPort } : {}),
    })
  }
  return [...candidates.values()]
}

export function selectGateway(listeners, platform, controlPorts = new Map()) {
  const candidates = gatewayCandidates(listeners, platform, controlPorts)
  if (candidates.length !== 1) {
    throw gatewayError(candidates.length ? "发现多个候选网关，无法安全选择；可用 PHANTHY_GATEWAY_URL 明确指定" : "没有发现官方桌面模型网关")
  }
  return candidates[0]
}

/** Identify only an already verified official loopback listener, without credentials or inference. */
export async function probeGatewayRole(gateway, { fetchImpl = fetch, timeoutMs = 1500, maxBytes = 64 } = {}) {
  let baseURL
  try { baseURL = validateGatewayUrl(gateway?.baseURL) } catch { return "unknown" }
  const timeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(timeoutMs, 1500) : 1500
  const limit = Number.isInteger(maxBytes) && maxBytes > 0 ? Math.min(maxBytes, 64) : 64
  async function check(method, path) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error("gateway role probe timeout")), timeout)
    let response
    let reader
    try {
      response = await withSignal(fetchImpl(new URL(path, baseURL), {
        method, redirect: "error", credentials: "omit", signal: controller.signal,
      }), controller.signal)
      if (response.redirected) throw new Error("gateway role probe redirected")
      const chunks = []
      let bytes = 0
      reader = response.body?.getReader()
      if (reader) {
        while (true) {
          const { done, value } = await withSignal(reader.read(), controller.signal)
          if (done) break
          bytes += value.byteLength
          if (bytes > limit) throw new Error("gateway role probe response too large")
          chunks.push(value)
        }
      }
      const body = new Uint8Array(bytes)
      let offset = 0
      for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength }
      return { status: response.status, body: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body) }
    } catch {
      if (reader) void reader.cancel().catch(() => {})
      else void response?.body?.cancel().catch(() => {})
      return undefined
    } finally {
      clearTimeout(timer)
      try { reader?.releaseLock() } catch {}
    }
  }
  // Source-verified method checks return before body, token, upstream, or MCP handling.
  const [model, broker] = await Promise.all([
    check("GET", "/v1/chat/completions"), check("OPTIONS", "/desktop/phanthy-token"),
  ])
  if (!model || !broker) return "unknown"
  if (model.status === 404 && model.body === "" && broker.body === "") {
    if (broker.status === 405) return "model"
    if (broker.status === 404) return "legacy-model"
  }
  if (model.status === 403 && model.body === "Forbidden" && broker.status === 403 && broker.body === "Forbidden") return "computer-use"
  return "unknown"
}

async function selectDiscoveredGateway(listeners, platform, controlPorts, probe) {
  const candidates = gatewayCandidates(listeners, platform, controlPorts)
  if (candidates.length === 0) throw gatewayError("没有发现官方桌面模型网关")
  if (candidates.length > 8) throw gatewayError("官方回环候选过多，无法安全识别服务用途")
  const roles = await Promise.all(candidates.map(async (candidate) => {
    try { return await probe(candidate) } catch { return "unknown" }
  }))
  // Preserve the former single-listener compatibility, but explicitly reject MCP-only startup.
  if (candidates.length === 1 && roles[0] === "legacy-model") return candidates[0]
  const models = candidates.filter((_, index) => roles[index] === "model")
  if (models.length === 1 && roles.every((role) => role === "model" || role === "computer-use")) return models[0]
  throw gatewayError("无法唯一确认模型网关的服务用途；可用 PHANTHY_GATEWAY_URL 明确指定")
}

export function parseLsofListeners(output, paths) {
  let pid
  const listeners = []
  for (const line of output.split(/\r?\n/)) {
    if (line.startsWith("p")) pid = Number(line.slice(1))
    if (!line.startsWith("n")) continue
    const match = /^n([^:]+):(\d+)$/.exec(line)
    if (match) listeners.push({ pid, path: paths.get(pid), address: match[1], port: Number(match[2]) })
  }
  return listeners
}

export function parseWindowsNetstat(output, processes) {
  const paths = new Map(processes.filter((item) => Number.isSafeInteger(Number(item?.pid)) && Number(item.pid) > 0 && typeof item.path === "string" && item.path.length > 0).map((item) => [Number(item.pid), item.path]))
  const listeners = []
  for (const line of output.split(/\r?\n/)) {
    const fields = line.trim().split(/\s+/)
    if (fields.length !== 5 || fields[0].toUpperCase() !== "TCP" || fields[3].toUpperCase() !== "LISTENING") continue
    if (!/^\d+$/.test(fields[4])) continue
    const pid = Number(fields[4])
    if (!paths.has(pid)) continue
    const local = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(fields[1])
    if (!local) continue
    const port = Number(local[2])
    if (port < 1 || port > 65535) continue
    const address = local[1].replace(/^\[|\]$/g, "")
    if (address !== "*" && !isIP(address.split("%")[0])) continue
    listeners.push({ pid, path: paths.get(pid), address, port })
  }
  return listeners
}

function windowsDiscoveryError(error, stage) {
  let reason = "命令失败"
  if (error?.killed || error?.code === "ETIMEDOUT") reason = "命令超时（15 秒）"
  else if (error?.code === "ENOENT") reason = "系统命令不存在（ENOENT）"
  else if (String(error?.stderr || "").includes("PHANTHY_OWNER_HELPER_UNAVAILABLE")) reason = "系统策略不允许读取进程所属用户"
  else if (String(error?.stderr || "").includes("PHANTHY_OWNER_QUERY_DENIED")) reason = "无法确认进程所属用户（权限不足或进程已退出）"
  else if (String(error?.stderr || "").includes("PHANTHY_PROCESS_PATH_UNAVAILABLE")) reason = "无法读取官方进程路径"
  else if (Number.isInteger(error?.code)) reason = `命令退出码 ${error.code}`
  // Never expose raw stderr, command arguments or unrelated process/socket data.
  return gatewayError(`${stage}失败：${reason}；可用 PHANTHY_GATEWAY_URL 明确指定`)
}

// Return only executable identity and listening sockets. Do not inspect process
// environments, credentials, command-line arguments or desktop conversations.
export async function discoverDesktopGateway({
  platform = process.platform,
  env = process.env,
  run = execFileAsync,
  readControlPorts = readDesktopControlPorts,
  probe = probeGatewayRole,
} = {}) {
  if (env.PHANTHY_GATEWAY_URL) return { baseURL: validateGatewayUrl(env.PHANTHY_GATEWAY_URL), source: "environment" }
  if (platform === "darwin") {
    let stdout
    try {
      ;({ stdout } = await run("/usr/sbin/lsof", ["-nP", "-a", "-u", String(process.getuid()), "-c", "claude-sidecar", "-iTCP", "-sTCP:LISTEN", "-Fpn"], COMMAND_OPTIONS))
    } catch (error) {
      if (error.code === 1 && !error.stdout) throw gatewayError("官方桌面客户端未运行或尚未启动模型网关")
      throw gatewayError("无法读取官方桌面监听端口")
    }
    const pids = [...new Set([...stdout.matchAll(/^p(\d+)$/gm)].map((match) => match[1]))]
    if (!pids.length) throw gatewayError("官方桌面客户端未运行")
    const processes = await run("/bin/ps", ["-p", pids.join(","), "-o", "pid=,comm="], COMMAND_OPTIONS)
    const paths = new Map(processes.stdout.split(/\r?\n/).flatMap((line) => {
      const match = /^\s*(\d+)\s+(.+?)\s*$/.exec(line)
      return match ? [[Number(match[1]), match[2]]] : []
    }))
    return selectDiscoveredGateway(parseLsofListeners(stdout, paths), platform, await readControlPorts(env, pids), probe)
  }
  if (platform === "win32") {
    const script = `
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
`
    let processes
    try {
      const { stdout } = await run("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], WINDOWS_COMMAND_OPTIONS)
      const result = JSON.parse(stdout.replace(/^\uFEFF/, "").trim())
      processes = (Array.isArray(result) ? result : [result]).filter((item) => item && typeof item.path === "string" && Number.isSafeInteger(Number(item.pid)) && Number(item.pid) > 0)
    } catch (error) {
      throw windowsDiscoveryError(error, "Windows 官方进程枚举")
    }
    if (!processes.length) throw gatewayError("没有发现当前用户运行的官方桌面进程")
    let listeners
    try {
      const { stdout } = await run("netstat.exe", ["-ano", "-p", "tcp"], WINDOWS_COMMAND_OPTIONS)
      listeners = parseWindowsNetstat(stdout, processes)
    } catch (error) {
      throw windowsDiscoveryError(error, "Windows 监听端口读取")
    }
    return selectDiscoveredGateway(listeners, platform, await readControlPorts(env, listeners.map((item) => item.pid)), probe)
  }
  throw gatewayError("当前系统不支持自动发现；可用 PHANTHY_GATEWAY_URL 指定已确认的官方网关")
}

function connectionRefused(error) {
  if (error?.code === "ECONNREFUSED") return true
  if (error?.cause) return connectionRefused(error.cause)
  return Array.isArray(error?.errors) && error.errors.length > 0 && error.errors.every(connectionRefused)
}

function withSignal(promise, signal) {
  if (!signal) return promise
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener("abort", abort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort))
  })
}

export function createDesktopGatewayFetch({
  discover = discoverDesktopGateway,
  fetchImpl = fetch,
  logger = { log() {} },
  cacheTtlMs = 30_000,
  now = Date.now,
} = {}) {
  let cached
  let cachedUntil = 0
  let pending
  async function resolveGateway(signal) {
    signal?.throwIfAborted()
    if (cached && now() < cachedUntil) return cached
    cached = undefined
    if (!pending) {
      pending = Promise.resolve().then(discover).then((gateway) => {
        cached = { ...gateway, baseURL: validateGatewayUrl(gateway.baseURL) }
        cachedUntil = now() + cacheTtlMs
        logger.log(`phase=gateway_ready source=${cached.source || "custom"} baseURL=${cached.baseURL}`)
        return cached
      }).finally(() => { pending = undefined })
    }
    return withSignal(pending, signal)
  }
  async function desktopGatewayFetch(input, init) {
    const request = new Request(input, init)
    request.signal.throwIfAborted()
    const logical = new URL(request.url)
    if (logical.origin !== new URL(LOGICAL_BASE_URL).origin || !logical.pathname.startsWith("/v1/")) {
      throw new Error("Phanthy 插件拒绝发送非模型网关请求")
    }
    let gateway = await resolveGateway(request.signal)
    for (let attempt = 0; attempt < 2; attempt += 1) {
      request.signal.throwIfAborted()
      const target = new URL(gateway.baseURL)
      target.pathname = logical.pathname
      target.search = logical.search
      try {
        // Preserve headers, JSON, tool calls, images and SSE without protocol conversion.
        // Block redirects so a local response cannot forward credentials to another origin.
        const routed = new Request(target, request.clone())
        // Bind directly to the original request signal. Do not rely on the
        // temporary clone's dependent signal remaining alive during a long POST.
        return await fetchImpl(new Request(routed, { signal: request.signal }), { redirect: "error" })
      } catch (error) {
        if (request.signal.aborted || !connectionRefused(error) || attempt > 0) throw error
        // ECONNREFUSED occurs before a TCP request is delivered. Other network errors,
        // HTTP errors and partially received streams must never be replayed here.
        const previous = gateway
        if (cached === previous) cached = undefined
        logger.log("phase=gateway_reconnect reason=connection_refused")
        gateway = await resolveGateway(request.signal)
        if (gateway.baseURL === previous.baseURL) throw gatewayError("网关连接被拒绝，客户端可能正在退出或尚未就绪")
      }
    }
  }
  desktopGatewayFetch.resolveGateway = resolveGateway
  return desktopGatewayFetch
}
