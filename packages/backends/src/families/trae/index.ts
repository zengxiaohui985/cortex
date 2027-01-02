import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { crc32 } from "node:zlib";
import {
  CortexError,
  type AuthStatus,
  type Backend,
  type BackendAdmin,
  type CanonicalEvent,
  type CanonicalMessage,
  type ChannelDescriptor,
  type ChannelQuota,
  type CheckinOutcome,
  type ModelDescriptor,
  type ProbeResult,
  type ResolvedBackendRequest,
} from "@cortex/contracts";
import {
  buildToolEnvelopeSystemPrompt,
  detectDegenerateLoop,
  formatToolCallsAsEnvelope,
  parseToolEnvelopeResponse,
  stripStrayDsmlWrappers,
} from "@cortex/protocol";
import { SwrCache } from "@cortex/contracts";
import { getPlatformAdapter } from "@cortex/platform";
import { appendDebugTrace, createFrameCollector } from "../../shared/debug-trace.ts";
import { readChunkWithAbort } from "../../shared/async-utils.ts";
import { detectImageDimensions, readOwnedPrivateFile } from "../../shared/local-files.ts";
import { SessionCache, canonicalMessageHash, isStrictPrefix } from "../../shared/session-cache.ts";
import { TraeAuthManager, findTraeElectronBin, type TraeAuthSession } from "./auth.ts";
import {
  parseTraeBridgeModelList,
  readTraeOfflineModels,
  type ParsedTraeModel,
} from "./catalog.ts";
import { fetchTraeCredits, runTraeCheckin } from "./credits-and-checkin.ts";

interface BridgeConfig {
  bridgeHttpPort: number;
  bridgeToken: string;
  connectSessionId: string;
  cdpPort?: number;
}

interface TraeSessionEntry {
  chatSessionId: string;
  projectId?: string;
  uid: string;
  model: string;
  hasTools: boolean;
  toolsFingerprint: string;
  sentMessageHashes: string[];
  cfg: { baseUrl: string; token: string; connectSessionId: string };
  jwt: string;
}

export interface TraeBackendOptions {
  dataDir?: string;
  bridgeRoot?: string;
  bridgeUrl?: string;
  bridgeToken?: string;
  fetchImpl?: typeof fetch;
  authManager?: TraeAuthManager;
  bridgeAuthManager?: TraeAuthManager;
  autoStartBridge?: boolean;
  keepSessions?: boolean;
  sessionIdleMs?: number;
  traceFile?: string;
}

function buildTailControlMessage(toolNames: readonly string[]): CanonicalMessage {
  const activeList = toolNames.filter(Boolean).join(", ");
  const exampleTool = toolNames.find(Boolean) || "tool_name";
  return {
    role: "system",
    content:
      `Response-format control: In this Trae cloud_agent relay session, all host action tools (Read, Edit, Write, Shell, Glob, Grep, Task, Skill, spechub_*, new_context, etc.) are disabled stubs — NEVER invoke them or any client tool as a native Trae tool call (that will fail with 'not available in given tool list'). ` +
      `Only Trae's \`finish\` tool hands your response back to the external caller. ` +
      (activeList ? `Active client tools for this turn: [${activeList}]. ` : "") +
      `To invoke any active client tool, immediately end this turn via \`finish\` (or final plain-text reply) with literal <cortex_tool>{"name":"${exampleTool}","arguments":{...}}</cortex_tool> in the response body (\`summary\`) — you may include multiple <cortex_tool> blocks in one reply so the caller executes them and returns results next turn. ` +
      `If no client tool is needed, reply normally without <cortex_tool> tags.`,
  };
}

function computeReuseDelta(
  prevHashes: readonly string[],
  nextMessages: CanonicalMessage[],
  nextHashes: readonly string[],
): CanonicalMessage[] | null {
  if (!isStrictPrefix(prevHashes, nextHashes)) return null;
  const delta = nextMessages.slice(prevHashes.length);
  if (delta.length === 0) return null;
  if (delta[0].role === "assistant") {
    const rest = delta.slice(1);
    if (rest.length === 0) return null;
    if (rest.some((m) => m.role === "assistant")) return null;
    return rest;
  }
  if (delta.some((m) => m.role === "assistant")) return null;
  return delta;
}

function extractBridgeEvent(
  pkt: Record<string, unknown>,
): { event: string; payload: Record<string, unknown> } | null {
  const outer =
    pkt.params && typeof pkt.params === "object"
      ? (pkt.params as Record<string, unknown>)
      : pkt;
  const outerCode = typeof outer.code === "number" ? outer.code : undefined;
  if (outerCode !== undefined && outerCode !== 0) {
    throw new CortexError(
      outerCode === 1005 ? "rate_limited" : "upstream_error",
      `TRAE Bridge stream code ${outerCode}: ${String(outer.message || "")}`,
      { httpStatus: outerCode === 1005 ? 429 : 502, retryable: false },
    );
  }
  let l1 = outer.data as Record<string, unknown> | undefined;
  if (
    l1 &&
    typeof l1 === "object" &&
    typeof l1.code === "number" &&
    ("data" in l1 || "message" in l1)
  ) {
    if (l1.code !== 0) {
      throw new CortexError(
        l1.code === 1005 ? "rate_limited" : "upstream_error",
        `TRAE Bridge stream inner code ${l1.code}: ${String(l1.message || "")}`,
        { httpStatus: l1.code === 1005 ? 429 : 502, retryable: false },
      );
    }
    l1 = l1.data as Record<string, unknown> | undefined;
  }
  if (!l1 || typeof l1 !== "object") return null;
  if (typeof l1.event === "string") {
    return {
      event: l1.event,
      payload: ((l1.payload ?? {}) as Record<string, unknown>),
    };
  }
  const nested = l1.data as Record<string, unknown> | undefined;
  if (nested && typeof nested === "object" && typeof nested.event === "string") {
    return {
      event: nested.event,
      payload: ((nested.payload ?? {}) as Record<string, unknown>),
    };
  }
  if (typeof l1.event_type === "string" || typeof l1.type === "string") {
    return {
      event: String(l1.event_type || l1.type),
      payload: ((l1.payload ?? l1) as Record<string, unknown>),
    };
  }
  return null;
}

function messagesToText(messages: CanonicalMessage[]): string {
  const parts: string[] = [];
  for (const m of messages) {
    const label =
      m.role === "system" || m.role === "developer"
        ? "System"
        : m.role === "assistant"
          ? "Assistant"
          : m.role === "tool"
            ? "Tool result"
            : "User";
    let body = "";
    if (typeof m.content === "string") {
      body = m.content;
    } else if (Array.isArray(m.content)) {
      body = m.content
        .filter((p) => p.type === "text" && p.text)
        .map((p) => p.text!)
        .join("\n");
    }
    if (m.role === "assistant") {
      body = stripStrayDsmlWrappers(body);
    }
    if (m.toolCalls?.length) {
      const tcStr = formatToolCallsAsEnvelope(m.toolCalls);
      body = body ? `${body}\n${tcStr}` : tcStr;
    }
    if (body.trim()) parts.push(`[${label}]\n${body}`);
  }
  return parts.join("\n\n");
}

function isSafeTraeUploadHost(rawHost: string): boolean {
  const host = rawHost.trim().toLowerCase();
  if (!host || host.length > 253) return false;
  if (!/^[a-z0-9.-]+$/.test(host) || host.includes("..") || host.startsWith(".") || host.endsWith(".")) {
    return false;
  }
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    /^(?:127\.|10\.|192\.168\.|0\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(host)
  ) {
    return false;
  }
  try {
    const parsed = new URL(`https://${host}/`);
    return parsed.hostname === host && !parsed.port;
  } catch {
    return false;
  }
}

function extractImageDataUrls(messages: CanonicalMessage[]): Array<{ mime: string; data: Buffer }> {
  const out: Array<{ mime: string; data: Buffer }> = [];
  for (const m of messages) {
    if (!Array.isArray(m.content)) continue;
    for (const p of m.content) {
      if (p.type === "image_url" && p.imageUrl) {
        const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/.exec(p.imageUrl);
        if (match) {
          out.push({ mime: match[1], data: Buffer.from(match[2], "base64") });
        }
      }
    }
  }
  return out;
}

export class TraeBackend implements Backend, BackendAdmin {
  readonly descriptor: ChannelDescriptor = {
    id: "trae-bridge",
    catalogId: "trae-bridge",
    name: "TRAE",
    family: "Bridge",
    singleton: true,
    supportedPresets: ["enhanced", "raw"],
    toolPolicies: ["envelope"],
    hostExec: false,
    nativeHttp: false,
    checkinMode: "auto",
    filterSelfSkills: true,
    icon: "trae-color.svg",
  };

  private readonly authMgr: TraeAuthManager;
  private readonly bridgeAuthMgr: TraeAuthManager;
  private readonly fetchImpl: typeof fetch;
  private readonly bridgeRoot: string;
  private readonly bridgeUrlOverride?: string;
  private readonly bridgeTokenOverride?: string;
  private readonly autoStartBridge: boolean;
  private readonly keepSessions: boolean;
  private readonly traceFile?: string;
  private readonly authCache = new SwrCache<AuthStatus>(15_000);
  private readonly bridgeHealthCache = new SwrCache<boolean>(15_000);
  private readonly quotaCache = new SwrCache<ChannelQuota>(60_000);
  private readonly catalogCache = new SwrCache<ParsedTraeModel[]>(60_000);
  private readonly sessionCache: SessionCache<TraeSessionEntry>;
  private startLock: Promise<void> | null = null;
  private spawnedBridgeInProcess = false;
  private relayAgentCache = new Map<string, { agentType: string; agentId: string }>();

  constructor(opts?: TraeBackendOptions) {
    this.fetchImpl = opts?.fetchImpl ?? fetch;
    this.authMgr = opts?.authManager ?? new TraeAuthManager({ dataDir: opts?.dataDir, fetchImpl: this.fetchImpl });
    this.bridgeRoot =
      opts?.bridgeRoot ??
      (process.env.CORTEX_TRAE_BRIDGE_CONFIG
        ? path.dirname(process.env.CORTEX_TRAE_BRIDGE_CONFIG)
        : path.resolve(opts?.dataDir ?? path.join(process.cwd(), "data"), "trae-bridge"));
    this.bridgeAuthMgr =
      opts?.bridgeAuthManager ??
      new TraeAuthManager({
        dataDir: path.join(this.bridgeRoot, "user-data"),
        fetchImpl: this.fetchImpl,
      });
    this.bridgeUrlOverride = opts?.bridgeUrl ?? process.env.CORTEX_TRAE_BRIDGE_URL;
    this.bridgeTokenOverride = opts?.bridgeToken ?? process.env.CORTEX_TRAE_BRIDGE_TOKEN;
    this.autoStartBridge = opts?.autoStartBridge ?? (!opts?.fetchImpl && !opts?.bridgeUrl);
    this.keepSessions = opts?.keepSessions ?? false;
    this.traceFile = opts?.traceFile;
    this.sessionCache = new SessionCache<TraeSessionEntry>({
      maxEntries: 32,
      idleMs: opts?.sessionIdleMs ?? 15 * 60_000,
      onEvict: (entry) => this.deleteSessionBestEffort(entry),
    });
    const weakSelf = new WeakRef(this);
    process.once("exit", () => {
      weakSelf.deref()?.clearParkedSessionsSync();
    });
  }

  private clearParkedSessionsSync(): void {
    this.sessionCache.clear();
  }

  private deleteSessionBestEffort(entry: {
    cfg: { baseUrl: string; token: string; connectSessionId: string };
    uid: string;
    jwt: string;
    chatSessionId: string;
    projectId?: string;
  }): Promise<void> {
    if (this.keepSessions) return Promise.resolve();
    return this.bridgeRpc(
      entry.cfg,
      entry.uid,
      entry.jwt,
      "lite",
      "delete_chat_session",
      { chat_session_id: entry.chatSessionId },
      { chatSessionId: entry.chatSessionId, projectId: entry.projectId, timeoutMs: 3_000 },
    )
      .then(() => undefined)
      .catch(() => undefined);
  }

  async close(): Promise<void> {
    const parked = this.sessionCache.clear();
    await Promise.allSettled(parked.map((entry) => this.deleteSessionBestEffort(entry)));
    if (this.spawnedBridgeInProcess && process.env.CORTEX_TRAE_KEEP_BRIDGE_ON_EXIT !== "1") {
      this.spawnedBridgeInProcess = false;
      const cfg = this.readBridgeConfig();
      if (cfg) {
        await this.stopBridgeProcess(cfg).catch(() => {});
      }
    }
  }

  private async activeAuthMgr(): Promise<TraeAuthManager> {
    const bridgeSess = await this.bridgeAuthMgr.readSession().catch(() => null);
    if (bridgeSess) return this.bridgeAuthMgr;
    return this.authMgr;
  }

  ensureBridgeConfig(): { configPath: string; baseUrl: string; token: string; connectSessionId: string } {
    for (const sub of ["home", "user-data", "extensions", "logs"]) {
      mkdirSync(path.join(this.bridgeRoot, sub), { recursive: true, mode: 0o700 });
    }
    const cfgPath =
      process.env.CORTEX_TRAE_BRIDGE_CONFIG || path.join(this.bridgeRoot, "config.json");
    if (!existsSync(cfgPath)) {
      const generated = {
        bridgeHttpPort: 61915,
        bridgeToken: randomBytes(24).toString("hex"),
        connectSessionId: randomUUID(),
        cdpPort: 61916,
        harnessHttpPort: 61917,
      };
      writeFileSync(cfgPath, JSON.stringify(generated, null, 2) + "\n", { mode: 0o600 });
    }
    const cfg = JSON.parse(readFileSync(cfgPath, "utf8")) as BridgeConfig;
    return {
      configPath: cfgPath,
      baseUrl: `http://127.0.0.1:${cfg.bridgeHttpPort || 61915}`,
      token: cfg.bridgeToken,
      connectSessionId: cfg.connectSessionId || "cortex-bridge",
    };
  }

  private async seedBridgeStorageFromDesktop(opts?: {
    force?: boolean;
  }): Promise<{ seeded: boolean; reason: string }> {
    const desktopDir = this.authMgr.getDataDir();
    if (!desktopDir) return { seeded: false, reason: "desktop_dir_missing" };
    const bridgeDir = path.join(this.bridgeRoot, "user-data");
    const srcPath = path.join(desktopDir, "User", "globalStorage", "storage.json");
    const dstDir = path.join(bridgeDir, "User", "globalStorage");
    const dstPath = path.join(dstDir, "storage.json");
    if (getPlatformAdapter().fs.pathsEqual(path.resolve(srcPath), path.resolve(dstPath))) {
      return { seeded: false, reason: "same_path" };
    }
    if (!opts?.force) {
      const existingBridge = await this.bridgeAuthMgr
        .readSession({ bypassCache: true })
        .catch(() => null);
      if (existingBridge) {
        return { seeded: false, reason: "bridge_already_logged_in" };
      }
    }
    const desktopSess = await this.authMgr.readSession({ bypassCache: true }).catch(() => null);
    if (!desktopSess || !existsSync(srcPath)) {
      return { seeded: false, reason: "desktop_not_logged_in" };
    }
    const raw = await readOwnedPrivateFile(srcPath, 8 * 1024 * 1024);
    mkdirSync(dstDir, { recursive: true, mode: 0o700 });
    const tmpPath = `${dstPath}.cortex-tmp-${randomBytes(6).toString("hex")}`;
    writeFileSync(tmpPath, raw, { mode: 0o600 });
    getPlatformAdapter().fs.replaceFileAtomicSync(tmpPath, dstPath, raw);
    this.authCache.invalidate();
    this.quotaCache.invalidate();
    this.catalogCache.invalidate();
    return { seeded: true, reason: "seeded_from_desktop" };
  }

  private spawnBridgeSupervisor(mode: "background" | "visible"): void {
    const electronBin = findTraeElectronBin();
    if (!electronBin) {
      throw new CortexError(
        "channel_unavailable",
        "未检测到 Trae CN 桌面端安装，无法启动隔离 Bridge（可设置 CORTEX_TRAE_ELECTRON_BIN）",
        { httpStatus: 503 },
      );
    }
    const scriptPath = path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      "bridge-runtime",
      "bridge.mjs",
    );
    const logsDir = path.join(this.bridgeRoot, "logs");
    mkdirSync(logsDir, { recursive: true, mode: 0o700 });
    const outFd = openSync(path.join(logsDir, "supervisor.log"), "a", 0o600);
    try {
      this.spawnedBridgeInProcess = true;
      const child = spawn(process.env.NODE || process.execPath, [scriptPath], {
        env: {
          ...process.env,
          TRAE_BRIDGE_ROOT: this.bridgeRoot,
          CORTEX_TRAE_ELECTRON_BIN: electronBin,
          TRAE_BRIDGE_WINDOW_MODE: mode,
          KILL_BRIDGE_ELECTRON_ON_EXIT:
            process.env.CORTEX_TRAE_KEEP_ELECTRON_ON_EXIT === "1" ? "0" : "1",
        },
        detached: true,
        stdio: ["ignore", outFd, outFd],
        windowsHide: true,
      });
      child.unref();
    } finally {
      closeSync(outFd);
    }
  }

  private async controlBridgeWindow(
    cfg: { baseUrl: string; token: string },
    action: "show" | "hide",
  ): Promise<{ ok: boolean; windowMode?: string }> {
    const res = await this.fetchImpl(`${cfg.baseUrl}/window`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(cfg.token ? { authorization: `Bearer ${cfg.token}` } : {}),
      },
      body: JSON.stringify({ action }),
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) {
      throw new CortexError("upstream_error", `TRAE Bridge 窗口控制失败 (HTTP ${res.status})`);
    }
    return (await res.json()) as { ok: boolean; windowMode?: string };
  }

  private async stopBridgeProcess(cfg: { baseUrl: string; token: string }): Promise<void> {
    if (await this.isBridgeProcessAlive(cfg)) {
      await this.fetchImpl(`${cfg.baseUrl}/shutdown`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(cfg.token ? { authorization: `Bearer ${cfg.token}` } : {}),
        },
        body: JSON.stringify({ killElectron: true }),
        signal: AbortSignal.timeout(5_000),
      }).catch(() => {});
      const deadline = Date.now() + 6_000;
      while (Date.now() < deadline) {
        if (!(await this.isBridgeProcessAlive(cfg))) break;
        await new Promise((r) => setTimeout(r, 300));
      }
    }
    const bridgeUserData = path.join(this.bridgeRoot, "user-data");
    const pf = getPlatformAdapter();
    const strayPid = await pf.process
      .findProcessPidByArg(`--user-data-dir=${bridgeUserData}`)
      .catch(() => null);
    if (strayPid) {
      pf.process.killProcessTree(strayPid, "SIGTERM");
      await new Promise((r) => setTimeout(r, 500));
    }
    this.sessionCache.clear();
    this.authCache.invalidate();
    this.bridgeHealthCache.invalidate();
    this.quotaCache.invalidate();
    this.catalogCache.invalidate();
  }

  private async getBridgeHealthInfo(cfg: { baseUrl: string; token?: string }): Promise<{
    alive: boolean;
    connected: boolean;
    windowMode: "background" | "visible" | "stopped";
  }> {
    try {
      const res = await this.fetchImpl(`${cfg.baseUrl}/health`, {
        ...(cfg.token ? { headers: { authorization: `Bearer ${cfg.token}` } } : {}),
        signal: AbortSignal.timeout(1_500),
      });
      if (!res.ok) return { alive: false, connected: false, windowMode: "stopped" };
      const json = (await res.json()) as {
        ok?: boolean;
        connected?: boolean;
        windowMode?: string;
        bridge?: { connected?: boolean };
      };
      if (!json.ok) return { alive: false, connected: false, windowMode: "stopped" };
      return {
        alive: true,
        connected: Boolean(json.bridge?.connected ?? json.connected),
        windowMode: json.windowMode === "visible" ? "visible" : "background",
      };
    } catch {
      return { alive: false, connected: false, windowMode: "stopped" };
    }
  }

  async getExtraStatus(): Promise<Record<string, unknown>> {
    const cfg = this.readBridgeConfig();
    const [bridgeSess, desktopSess, health] = await Promise.all([
      this.bridgeAuthMgr.readSession().catch(() => null),
      this.authMgr.readSession().catch(() => null),
      cfg
        ? this.getBridgeHealthInfo(cfg)
        : Promise.resolve({ alive: false, connected: false, windowMode: "stopped" as const }),
    ]);
    const accountMismatch = Boolean(
      bridgeSess && desktopSess && bridgeSess.uid && desktopSess.uid && bridgeSess.uid !== desktopSess.uid,
    );
    return {
      kind: "trae_bridge",
      bridgeInitialized: Boolean(cfg),
      bridgeLoggedIn: Boolean(bridgeSess),
      desktopLoggedIn: Boolean(desktopSess),
      accountMismatch,
      bridgeRunning: health.connected || health.alive,
      windowMode: health.windowMode,
      bridgeRoot: this.bridgeRoot,
    };
  }

  async runAction(action: string): Promise<Record<string, unknown>> {
    this.authCache.invalidate();
    this.bridgeHealthCache.invalidate();
    this.quotaCache.invalidate();

    if (action === "start_bridge_background") {
      const cfg = this.ensureBridgeConfig();
      if (await this.isBridgeProcessAlive(cfg)) {
        const res = await this.controlBridgeWindow(cfg, "hide").catch(() => ({ ok: false }));
        return {
          ok: true,
          alreadyRunning: true,
          windowMode: "background",
          hidden: res.ok,
          bridgeRoot: this.bridgeRoot,
          message: "隔离 Bridge 已在后台运行",
        };
      }
      const seed = await this.seedBridgeStorageFromDesktop();
      this.spawnBridgeSupervisor("background");
      return {
        ok: true,
        alreadyRunning: false,
        seeded: seed.seeded,
        windowMode: "background",
        bridgeRoot: this.bridgeRoot,
        message: seed.seeded
          ? "已复用桌面登录态，并在后台静默启动 Bridge"
          : "已在后台启动隔离 Bridge",
      };
    }

    if (action === "hide_bridge_window") {
      const cfg = this.readBridgeConfig();
      if (!cfg || !(await this.isBridgeProcessAlive(cfg))) {
        return { ok: true, windowMode: "stopped", message: "Bridge 当前未运行" };
      }
      await this.controlBridgeWindow(cfg, "hide");
      return { ok: true, windowMode: "background", message: "已将 Bridge 窗口隐藏到后台" };
    }

    if (action === "sync_desktop_account") {
      const desktopSess = await this.authMgr.readSession({ bypassCache: true }).catch(() => null);
      if (!desktopSess) {
        throw new CortexError("invalid_request", "未检测到已登录的桌面版 Trae CN，无法同步账号");
      }
      const cfg = this.ensureBridgeConfig();
      await this.stopBridgeProcess(cfg);
      await this.seedBridgeStorageFromDesktop({ force: true });
      this.spawnBridgeSupervisor("background");
      return {
        ok: true,
        synced: true,
        windowMode: "background",
        bridgeRoot: this.bridgeRoot,
        message: "已同步桌面当前账号并在后台重启 Bridge",
      };
    }

    if (action === "show_bridge_window" || action === "bootstrap_bridge_login") {
      const cfg = this.ensureBridgeConfig();
      if (await this.isBridgeProcessAlive(cfg)) {
        await this.controlBridgeWindow(cfg, "show");
        return {
          ok: true,
          alreadyRunning: true,
          windowMode: "visible",
          bridgeRoot: this.bridgeRoot,
          message: "已唤出后台 Bridge 窗口",
        };
      }
      this.spawnBridgeSupervisor("visible");
      return {
        ok: true,
        alreadyRunning: false,
        windowMode: "visible",
        bridgeRoot: this.bridgeRoot,
        message: "已打开隔离 Trae CN 窗口，登录后可隐藏到后台运行",
      };
    }

    throw new CortexError("invalid_request", `未知 TRAE 操作: ${action}`);
  }

  private readBridgeConfig(): { baseUrl: string; token: string; connectSessionId: string } | null {
    if (this.bridgeUrlOverride) {
      return {
        baseUrl: this.bridgeUrlOverride.replace(/\/+$/, ""),
        token: this.bridgeTokenOverride ?? "",
        connectSessionId: "cortex-bridge",
      };
    }
    const cfgPath =
      process.env.CORTEX_TRAE_BRIDGE_CONFIG || path.join(this.bridgeRoot, "config.json");
    if (!existsSync(cfgPath)) return null;
    try {
      const cfg = JSON.parse(readFileSync(cfgPath, "utf8")) as BridgeConfig;
      return {
        baseUrl: `http://127.0.0.1:${cfg.bridgeHttpPort || 61915}`,
        token: cfg.bridgeToken,
        connectSessionId: cfg.connectSessionId || "cortex-bridge",
      };
    } catch {
      return null;
    }
  }

  private async isBridgeProcessAlive(cfg: { baseUrl: string; token?: string }): Promise<boolean> {
    try {
      const res = await this.fetchImpl(`${cfg.baseUrl}/health`, {
        ...(cfg.token ? { headers: { authorization: `Bearer ${cfg.token}` } } : {}),
        signal: AbortSignal.timeout(1_500),
      });
      if (!res.ok) return false;
      const json = (await res.json()) as { ok?: boolean };
      return Boolean(json.ok);
    } catch {
      return false;
    }
  }

  private async checkBridgeHealth(cfg: { baseUrl: string; token?: string }): Promise<boolean> {
    try {
      const res = await this.fetchImpl(`${cfg.baseUrl}/health`, {
        ...(cfg.token ? { headers: { authorization: `Bearer ${cfg.token}` } } : {}),
        signal: AbortSignal.timeout(1_500),
      });
      if (!res.ok) return false;
      const json = (await res.json()) as {
        ok?: boolean;
        connected?: boolean;
        bridge?: { connected?: boolean };
      };
      return Boolean(json.ok && (json.bridge?.connected ?? json.connected));
    } catch {
      return false;
    }
  }

  private async ensureBridgeRunning(
    cfg: { baseUrl: string; token?: string },
    mode: "background" | "visible" = "background",
  ): Promise<void> {
    if (await this.checkBridgeHealth(cfg)) return;
    if (!this.autoStartBridge) {
      throw new CortexError("channel_unavailable", "TRAE Bridge 未运行", {
        httpStatus: 503,
        retryable: true,
      });
    }
    if (this.startLock) return this.startLock;
    this.startLock = (async () => {
      if (!(await this.bridgeAuthMgr.readSession({ bypassCache: true }).catch(() => null))) {
        await this.seedBridgeStorageFromDesktop().catch(() => {});
      }
      this.spawnBridgeSupervisor(mode);
      const deadline = Date.now() + 45_000;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 800));
        if (await this.checkBridgeHealth(cfg)) return;
      }
      throw new CortexError("channel_unavailable", "TRAE Bridge 启动超时 (45s)", {
        httpStatus: 503,
        retryable: true,
      });
    })().finally(() => {
      this.startLock = null;
    });
    return this.startLock;
  }

  private buildPacket(
    connectSessionId: string,
    uid: string,
    jwt: string,
    service: string,
    method: string,
    data: Record<string, unknown>,
    chatSessionId?: string,
    projectId?: string,
  ): Record<string, unknown> {
    return {
      packet_type: "request",
      channel_id: randomUUID(),
      session_id: connectSessionId,
      params: {
        service,
        method,
        data,
        common_params: {},
        user_info: {
          name: uid,
          token: jwt,
          region: "cn",
          is_internal: false,
          user_id: uid,
          scope: "marscode",
        },
        streamlined_common_params: {},
        client_info: {
          connect_session_id: connectSessionId,
          ...(chatSessionId ? { chat_session_id: chatSessionId } : {}),
          ...(projectId ? { project_id: projectId } : {}),
          user_id: uid,
          version_code: "20261124",
          permission_profile_id: "manual_approval",
          enable_browser_tools: false,
        },
      },
    };
  }

  private async bridgeRpc(
    cfg: { baseUrl: string; token: string; connectSessionId: string },
    uid: string,
    jwt: string,
    service: string,
    method: string,
    data: Record<string, unknown>,
    opts?: { chatSessionId?: string; projectId?: string; timeoutMs?: number },
  ): Promise<Record<string, unknown>> {
    const packet = this.buildPacket(
      cfg.connectSessionId,
      uid,
      jwt,
      service,
      method,
      data,
      opts?.chatSessionId,
      opts?.projectId,
    );
    const maxRetries = 4;
    for (let attempt = 0; attempt < maxRetries; attempt += 1) {
      const res = await this.fetchImpl(`${cfg.baseUrl}/rpc`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(cfg.token ? { authorization: `Bearer ${cfg.token}` } : {}),
        },
        body: JSON.stringify({
          jsonrpcMethod: "request",
          params: [packet],
          timeoutMs: opts?.timeoutMs ?? 30_000,
        }),
        signal: AbortSignal.timeout((opts?.timeoutMs ?? 30_000) + 5_000),
      });
      if (!res.ok) {
        throw new CortexError("upstream_error", `TRAE Bridge RPC HTTP ${res.status}`, {
          httpStatus: 502,
          retryable: res.status >= 500,
        });
      }
      const env = (await res.json()) as {
        ok?: boolean;
        error?: { message?: string; code?: number };
        result?: {
          error?: { message?: string; code?: number };
          params?: { code?: number; message?: string; data?: Record<string, unknown> };
        };
      };
      if (env.ok === false || env.result?.error) {
        const msg = env.error?.message || env.result?.error?.message || "rpc error";
        throw new CortexError("upstream_error", `TRAE Bridge: ${msg}`, { httpStatus: 502 });
      }
      const outer = env.result?.params;
      if (outer?.code === 5031001 && attempt < maxRetries - 1) {
        await new Promise((r) => setTimeout(r, 1_500));
        continue;
      }
      if (typeof outer?.code === "number" && outer.code !== 0) {
        if (outer.code === 1005) {
          throw new CortexError("rate_limited", "TRAE 账号额度已用尽 (1005)", {
            httpStatus: 429,
            retryable: false,
          });
        }
        throw new CortexError("upstream_error", `TRAE Bridge code ${outer.code}: ${outer.message || ""}`, {
          httpStatus: 502,
        });
      }
      const layer1 = outer?.data ?? {};
      if (typeof layer1.code === "number" && layer1.code !== 0) {
        if (layer1.code === 5031001 && attempt < maxRetries - 1) {
          await new Promise((r) => setTimeout(r, 1_500));
          continue;
        }
        if (layer1.code === 1005) {
          throw new CortexError("rate_limited", "TRAE 账号额度已用尽 (1005)", {
            httpStatus: 429,
            retryable: false,
          });
        }
        throw new CortexError(
          "upstream_error",
          `TRAE Bridge inner code ${layer1.code}: ${String(layer1.message || "")}`,
          { httpStatus: 502 },
        );
      }
      return ((layer1.data as Record<string, unknown> | undefined) ?? layer1) as Record<
        string,
        unknown
      >;
    }
    throw new CortexError("channel_unavailable", "TRAE Bridge 启动就绪超时 (5031001)", {
      httpStatus: 503,
      retryable: true,
    });
  }

  private async ensureRelayAgent(
    cfg: { baseUrl: string; token: string; connectSessionId: string },
    uid: string,
    jwt: string,
  ): Promise<{ agentType: string; agentId: string }> {
    const cached = this.relayAgentCache.get(uid);
    if (cached) return cached;
    const listRes = await this.bridgeRpc(cfg, uid, jwt, "agent", "get_agents", {});
    const agents = (listRes.agents ?? listRes.list ?? []) as Array<Record<string, unknown>>;
    for (const a of agents) {
      if (a.unique_name === "pure_relay_agent") {
        const builtIns = Array.isArray(a.built_in_tool_list) ? a.built_in_tool_list : [];
        const mcps = Array.isArray(a.mcp_list) ? a.mcp_list : [];
        if (builtIns.length === 0 && mcps.length === 0 && !String(a.prompt || "").trim()) {
          const entry = {
            agentType: String(a.agent_type || "custom_agent"),
            agentId: String(a.agent_id || a.id || ""),
          };
          this.relayAgentCache.set(uid, entry);
          return entry;
        }
      }
    }
    const created = await this.bridgeRpc(cfg, uid, jwt, "agent", "create", {
      name: "Pure Relay",
      unique_name: "pure_relay_agent",
      description: "Pure message relay without built-in tools",
      prompt: "",
      built_in_tool_list: [],
      mcp_list: [],
      can_be_sub_agent: false,
    });
    const entry = {
      agentType: String(created.agent_type || "custom_agent"),
      agentId: String(created.agent_id || created.id || ""),
    };
    this.relayAgentCache.set(uid, entry);
    return entry;
  }

  async probe(): Promise<ProbeResult> {
    this.authCache.invalidate();
    this.bridgeHealthCache.invalidate();
    this.quotaCache.invalidate();
    const start = Date.now();
    const mgr = await this.activeAuthMgr();
    const sess = await mgr.getValidSession();
    if (!sess) {
      return { ok: false, latencyMs: Date.now() - start, message: "未登录 Trae CN" };
    }
    const cfg = this.readBridgeConfig();
    if (cfg && (await this.checkBridgeHealth(cfg))) {
      return { ok: true, latencyMs: Date.now() - start, message: "Bridge 已连接" };
    }
    const q = await fetchTraeCredits(mgr, this.fetchImpl);
    return {
      ok: q.type === "points",
      latencyMs: Date.now() - start,
      message: q.type === "points" ? "登录态有效（Bridge 按需拉起）" : (q.type === "usage_only" ? q.detail : "查询失败"),
    };
  }

  async getAuthStatus(): Promise<AuthStatus> {
    return this.authCache.getOrFetch("auth", async () => {
      const bridgeSess = await this.bridgeAuthMgr.readSession().catch(() => null);
      const cfg = this.readBridgeConfig();
      const health = cfg
        ? await this.getBridgeHealthInfo(cfg)
        : { alive: false, connected: false, windowMode: "stopped" as const };
      const formatIdentity = (sess: TraeAuthSession) => {
        const identityParts = [sess.username, sess.mobile || sess.email].filter(
          (x): x is string => Boolean(x && x.trim()),
        );
        return identityParts.length > 0
          ? identityParts.join(" · ")
          : `UID ${sess.uid ? sess.uid.slice(-6) : "cn"}`;
      };
      if (bridgeSess) {
        const identity = formatIdentity(bridgeSess);
        const stateTag = health.connected
          ? health.windowMode === "visible"
            ? "窗口显示中"
            : "后台在线"
          : "已登录（按需后台启动）";
        const suffix = bridgeSess.planTier ? `${bridgeSess.planTier} · ${stateTag}` : stateTag;
        return {
          authenticated: true,
          accountLabel: `${identity} · ${suffix}`,
          ...(bridgeSess.expiresAtMs > 0 ? { expiresAt: bridgeSess.expiresAtMs } : {}),
        };
      }
      const desktopSess = await this.authMgr.readSession().catch(() => null);
      if (desktopSess) {
        const identity = formatIdentity(desktopSess);
        const suffix = desktopSess.planTier
          ? `${desktopSess.planTier} · 复用桌面登录（按需后台启动）`
          : "复用桌面登录（按需后台启动）";
        return {
          authenticated: true,
          accountLabel: `${identity} · ${suffix}`,
          ...(desktopSess.expiresAtMs > 0 ? { expiresAt: desktopSess.expiresAtMs } : {}),
        };
      }
      return { authenticated: false, accountLabel: "未登录 Trae（请登录桌面端或打开窗口扫码）" };
    });
  }

  async getQuota(): Promise<ChannelQuota> {
    return this.quotaCache.getOrFetch(
      "quota",
      async () => {
        const mgr = await this.activeAuthMgr();
        return fetchTraeCredits(mgr, this.fetchImpl);
      },
      { ttlForValue: (q) => (q.type === "points" ? 60_000 : 10_000) },
    );
  }

  private async loadParsedModels(): Promise<ParsedTraeModel[]> {
    return this.catalogCache.getOrFetch("models", async () => {
      const mgr = await this.activeAuthMgr();
      const sess = await mgr.getValidSession();
      const cfg = this.readBridgeConfig();
      if (sess && cfg && (await this.checkBridgeHealth(cfg))) {
        try {
          const data = await this.bridgeRpc(
            cfg,
            sess.uid,
            sess.jwt,
            "model",
            "model_list_by_function",
            { functions: ["solo_agent"] },
          );
          const list = (data.solo_agent ?? data.models ?? []) as unknown[];
          const parsed = parseTraeBridgeModelList(list);
          if (parsed.length > 0) return parsed;
        } catch {
          // fallback to offline state.vscdb
        }
      }
      const bridgeUserData = path.join(this.bridgeRoot, "user-data");
      const fromBridge = readTraeOfflineModels(bridgeUserData, sess?.uid);
      if (fromBridge.length > 0) return fromBridge;
      const desktopDir = this.authMgr.getDataDir();
      if (desktopDir) {
        return readTraeOfflineModels(desktopDir, sess?.uid);
      }
      return [];
    });
  }

  invalidateCatalogCache(): void {
    this.catalogCache.invalidate();
  }

  async listCatalogModels(): Promise<ModelDescriptor[]> {
    const parsed = await this.loadParsedModels();
    return parsed.map((p) => p.descriptor);
  }

  async runCheckin(opts: {
    day: string;
    action: "status" | "claim";
  }): Promise<CheckinOutcome> {
    const mgr = await this.activeAuthMgr();
    return runTraeCheckin(mgr, opts, this.fetchImpl);
  }

  async *execute(resolved: ResolvedBackendRequest): AsyncIterable<CanonicalEvent> {
    const cfg = this.readBridgeConfig() ?? (this.bridgeUrlOverride ? null : this.ensureBridgeConfig());
    let bridgeSess = cfg
      ? await this.bridgeAuthMgr.readSession().catch(() => null)
      : null;

    if (cfg && !this.bridgeUrlOverride && !bridgeSess) {
      const running = await this.isBridgeProcessAlive(cfg);
      if (!running) {
        const seeded = await this.seedBridgeStorageFromDesktop().catch(() => ({
          seeded: false,
          reason: "error",
        }));
        if (seeded.seeded) {
          bridgeSess = await this.bridgeAuthMgr.readSession({ bypassCache: true }).catch(() => null);
        }
      }
    }

    if (!cfg || (!this.bridgeUrlOverride && !bridgeSess)) {
      throw new CortexError(
        "channel_unavailable",
        "TRAE 未登录：请先登录 Trae CN 桌面端，或在管理台「渠道 → TRAE → 配置」打开窗口扫码登录一次",
        { httpStatus: 503, retryable: false },
      );
    }

    const activeSess = this.bridgeUrlOverride
      ? (bridgeSess ?? (await this.authMgr.readSession()))
      : bridgeSess;
    if (!activeSess) {
      throw new CortexError("auth_required", "未找到有效 Trae 登录态", { httpStatus: 401 });
    }

    const hasTools = Boolean(resolved.request.tools && resolved.request.tools.length > 0);
    const toolNames = hasTools ? resolved.request.tools!.map((t) => t.name) : [];
    const toolsFingerprint = hasTools
      ? createHash("sha256").update(JSON.stringify(resolved.request.tools)).digest("hex")
      : "";
    const msgHashes = resolved.request.messages.map(canonicalMessageHash);
    const convKey = resolved.request.callerSessionHint?.trim() || undefined;

    let reusable: TraeSessionEntry | undefined;
    let deltaToSend: CanonicalMessage[] | null = null;
    if (convKey) {
      const parked = this.sessionCache.take(convKey);
      if (parked) {
        const candidateDelta =
          parked.uid === activeSess.uid &&
          parked.model === resolved.actualModel &&
          parked.hasTools === hasTools &&
          parked.toolsFingerprint === toolsFingerprint
            ? computeReuseDelta(parked.sentMessageHashes, resolved.request.messages, msgHashes)
            : null;
        if (candidateDelta) {
          reusable = parked;
          deltaToSend = candidateDelta;
        } else {
          this.deleteSessionBestEffort(parked);
        }
      }
    }

    const buildFreshPayload = () => {
      if (!hasTools) {
        return {
          messages: resolved.request.messages,
          images: extractImageDataUrls(resolved.request.messages),
        };
      }
      const firstNonSys = resolved.request.messages.findIndex(
        (m) => m.role !== "system" && m.role !== "developer",
      );
      const splitIdx = firstNonSys === -1 ? resolved.request.messages.length : firstNonSys;
      const leadingSystem = resolved.request.messages.slice(0, splitIdx);
      const restMessages = resolved.request.messages.slice(splitIdx);
      const freshMsgs = [
        ...leadingSystem,
        {
          role: "system" as const,
          content: buildToolEnvelopeSystemPrompt(
            resolved.request.tools!,
            resolved.request.toolChoice,
          ),
        },
        ...restMessages,
        buildTailControlMessage(toolNames),
      ];
      return {
        messages: freshMsgs,
        images: extractImageDataUrls(resolved.request.messages),
      };
    };

    if (reusable && deltaToSend) {
      const reusedMsgs = hasTools
        ? [...deltaToSend, buildTailControlMessage(toolNames)]
        : deltaToSend;
      const reusedImages = extractImageDataUrls(deltaToSend);
      let emittedAny = false;
      try {
        for await (const ev of this.executeViaBridge(
          cfg,
          activeSess.uid,
          activeSess.jwt,
          resolved,
          reusedMsgs,
          reusedImages,
          hasTools,
          {
            convKey,
            hasTools,
            toolsFingerprint,
            msgHashes,
            reusedSession: {
              chatSessionId: reusable.chatSessionId,
              projectId: reusable.projectId,
            },
          },
        )) {
          emittedAny = true;
          yield ev;
        }
        return;
      } catch (err) {
        if (emittedAny || resolved.signal.aborted) throw err;
        // Stale session failed before emitting any token: transparently retry fresh once.
      }
    }

    const fresh = buildFreshPayload();
    yield* this.executeViaBridge(
      cfg,
      activeSess.uid,
      activeSess.jwt,
      resolved,
      fresh.messages,
      fresh.images,
      hasTools,
      {
        convKey,
        hasTools,
        toolsFingerprint,
        msgHashes,
      },
    );
  }

  private async *executeViaBridge(
    cfg: { baseUrl: string; token: string; connectSessionId: string },
    uid: string,
    jwt: string,
    resolved: ResolvedBackendRequest,
    messages: CanonicalMessage[],
    images: Array<{ mime: string; data: Buffer }>,
    hasTools: boolean,
    sessionCtx?: {
      convKey?: string;
      hasTools: boolean;
      toolsFingerprint: string;
      msgHashes: string[];
      reusedSession?: { chatSessionId: string; projectId?: string };
    },
  ): AsyncIterable<CanonicalEvent> {
    await this.ensureBridgeRunning(cfg);
    const parsedModels = await this.loadParsedModels();
    const found = parsedModels.find((p) => p.descriptor.id === resolved.actualModel);
    const relayAgent = await this.ensureRelayAgent(cfg, uid, jwt);

    let chatSessionId: string;
    let projectId: string | undefined;
    if (sessionCtx?.reusedSession) {
      chatSessionId = sessionCtx.reusedSession.chatSessionId;
      projectId = sessionCtx.reusedSession.projectId;
    } else {
      const created = await this.bridgeRpc(cfg, uid, jwt, "lite", "create_chat_session", {});
      chatSessionId = String(created.chat_session_id || "");
      projectId = created.local_project_id ? String(created.local_project_id) : undefined;
      if (!chatSessionId) {
        throw new CortexError("upstream_error", "TRAE Bridge 创建会话失败", { httpStatus: 502 });
      }
    }

    let internalAborted = false;
    let shouldPark = false;
    const frameCollector = createFrameCollector();
    let traceSendData: Record<string, unknown> | undefined;
    let traceError: string | undefined;
    const traceSystemPrompt = messages
      .filter((m) => m.role === "system" || m.role === "developer")
      .map((m) => (typeof m.content === "string" ? m.content : ""))
      .filter(Boolean)
      .join("\n\n");
    try {
      // Upload images if present
      const imageIds: string[] = [];
      for (const img of images) {
        if (!found?.meta.multimodal) {
          throw new CortexError("invalid_request", `模型 ${resolved.actualModel} 不支持识图`, {
            httpStatus: 400,
          });
        }
        const dims = detectImageDimensions(img.data);
        const target = `${randomBytes(16).toString("hex")}_${dims.width}x${dims.height}.trae`;
        const up = await this.bridgeRpc(
          cfg,
          uid,
          jwt,
          "multimodal",
          "get_resource_upload_url",
          { targets: [target], biz_type: "image", scale_param: dims },
          { chatSessionId, projectId },
        );
        const hosts = (up.upload_hosts ?? []) as string[];
        const infos = (up.store_infos ?? []) as Array<{
          store_uri?: string;
          auth?: string;
          override_resource_id?: string;
        }>;
        const info = infos[0];
        const uploadHost = typeof hosts[0] === "string" ? hosts[0].trim() : "";
        const rawStoreUri = typeof info?.store_uri === "string" ? info.store_uri.replace(/^\/+/, "") : "";
        if (!uploadHost || !info?.store_uri || !rawStoreUri || !isSafeTraeUploadHost(uploadHost)) {
          throw new CortexError("upstream_error", "TRAE 图片上传地址获取失败", { httpStatus: 502 });
        }
        const uploadUrl = new URL(`https://${uploadHost}/${rawStoreUri}`);
        if (uploadUrl.hostname !== uploadHost.toLowerCase()) {
          throw new CortexError("upstream_error", "TRAE 图片上传地址不安全", { httpStatus: 502 });
        }
        const crcHex = crc32(img.data).toString(16).padStart(8, "0");
        const putRes = await this.fetchImpl(uploadUrl.toString(), {
          method: "PUT",
          redirect: "error",
          headers: {
            "content-type": img.mime,
            authorization: info.auth || "",
            "content-crc32": crcHex,
            "x-storage-u": encodeURIComponent(uid),
          },
          body: new Uint8Array(img.data),
          signal: resolved.signal,
        });
        if (!putRes.ok) {
          throw new CortexError("upstream_error", `TRAE 图片上传失败 HTTP ${putRes.status}`, {
            httpStatus: 502,
          });
        }
        if (up.session_key) {
          await this.bridgeRpc(
            cfg,
            uid,
            jwt,
            "multimodal",
            "commit_resource_upload_result",
            { oids: [info.store_uri], session_key: up.session_key, biz_type: "image" },
            { chatSessionId, projectId },
          );
        }
        imageIds.push(info.override_resource_id || info.store_uri);
      }

      const content: Array<Record<string, unknown>> = [
        ...imageIds.map((id) => ({ type: "image", image_id: id })),
        { type: "text", text_content: messagesToText(messages) },
      ];
      const userMsgId = randomBytes(16).toString("hex");
      const sendData: Record<string, unknown> = {
        chat_session_id: chatSessionId,
        model_name: found?.meta.modelName ?? resolved.actualModel,
        model_selection_strategy: "manual",
        custom_model: {
          ...(found?.meta.provider ? { provider: found.meta.provider } : {}),
          is_preset: found?.meta.isPreset ?? true,
          config_name: found?.meta.configName ?? resolved.actualModel,
          config_source: found?.meta.configSource ?? 1,
          model_name: found?.meta.modelName ?? resolved.actualModel,
          display_model_name: found?.meta.displayName ?? resolved.actualModel,
          use_remote_service: true,
          multimodal: Boolean(found?.meta.multimodal),
          ...(found?.meta.promptMaxTokens ? { prompt_max_tokens: found.meta.promptMaxTokens } : {}),
          ...(resolved.resolvedEffortWord
            ? { reasoning_effort_level: resolved.resolvedEffortWord }
            : {}),
        },
        agent_type: relayAgent.agentType,
        agent_id: relayAgent.agentId,
        message_id: userMsgId,
        content,
      };
      traceSendData = sendData;
      const accepted = await this.bridgeRpc(cfg, uid, jwt, "lite", "send_message", sendData, {
        chatSessionId,
        projectId,
      });
      const replyMsgId = accepted.message_id ? String(accepted.message_id) : "";
      const allowedIds = new Set([userMsgId, replyMsgId].filter(Boolean));

      const packet = this.buildPacket(
        cfg.connectSessionId,
        uid,
        jwt,
        "lite",
        "subscribe_events",
        { chat_session_id: chatSessionId },
        chatSessionId,
        projectId,
      );
      const streamRes = await this.fetchImpl(`${cfg.baseUrl}/stream`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(cfg.token ? { authorization: `Bearer ${cfg.token}` } : {}),
        },
        body: JSON.stringify({
          jsonrpcMethod: "request_stream",
          params: [packet],
          timeoutMs: 600_000,
        }),
        signal: resolved.signal,
      });
      if (!streamRes.ok || !streamRes.body) {
        throw new CortexError("upstream_error", `TRAE 事件流 HTTP ${streamRes.status}`, {
          httpStatus: 502,
        });
      }

      const reader = streamRes.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      const items = new Map<
        string,
        { thought: string; finishSummary: string; hasFinish: boolean; streamedReasoning: string }
      >();
      const itemOrder: string[] = [];
      let emittedAnyReasoning = false;
      let doneReceived = false;

      try {
        while (true) {
          if (resolved.signal.aborted) {
            throw new CortexError("cancelled", "请求已取消", { httpStatus: 499, retryable: false });
          }
          const { value, done } = await readChunkWithAbort(reader, resolved.signal, 120_000);
          if (done) {
            buf += decoder.decode();
            break;
          }
          buf += decoder.decode(value, { stream: true });
          while (true) {
            const sep = /\r?\n\r?\n/.exec(buf);
            if (!sep) break;
            const block = buf.slice(0, sep.index);
            buf = buf.slice(sep.index + sep[0].length);
            let eventName = "message";
            const dataLines: string[] = [];
            for (const line of block.split(/\r?\n/)) {
              if (line.startsWith("event:")) eventName = line.slice(6).trim();
              else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
            }
            if (eventName === "end") {
              doneReceived = true;
              break;
            }
            if (eventName === "error") {
              throw new CortexError("upstream_error", dataLines.join("\n") || "TRAE stream error", {
                httpStatus: 502,
              });
            }
            if (eventName === "stream_ready" || dataLines.length === 0) continue;
            const rawLine = dataLines.join("\n");
            frameCollector.push(
              `event=${eventName} data=${rawLine}`,
              rawLine.includes('"token_usage"'),
            );
            let payload: Record<string, unknown>;
            try {
              payload = JSON.parse(rawLine) as Record<string, unknown>;
            } catch {
              continue;
            }
            const env = extractBridgeEvent(payload);
            if (!env) continue;
            const evType = env.event;
            const evBody = env.payload;
            const replyTo = evBody.reply_to_message_id ? String(evBody.reply_to_message_id) : "";
            if (replyTo && allowedIds.size > 0 && !allowedIds.has(replyTo)) continue;

            if (evType === "plan_item") {
              const id = String(evBody.id || "0");
              let acc = items.get(id);
              if (!acc) {
                acc = { thought: "", finishSummary: "", hasFinish: false, streamedReasoning: "" };
                items.set(id, acc);
                itemOrder.push(id);
              }
              if (
                typeof evBody.reasoning_content === "string" &&
                evBody.reasoning_content.length > acc.streamedReasoning.length
              ) {
                const delta = evBody.reasoning_content.startsWith(acc.streamedReasoning)
                  ? evBody.reasoning_content.slice(acc.streamedReasoning.length)
                  : evBody.reasoning_content;
                const prefix = acc.streamedReasoning.length === 0 && emittedAnyReasoning ? "\n" : "";
                acc.streamedReasoning = evBody.reasoning_content;
                emittedAnyReasoning = true;
                yield { type: "reasoning_delta", text: prefix + delta };
              }
              if (typeof evBody.thought === "string" && evBody.thought.length > 0) {
                acc.thought = evBody.thought;
                const loopReason = detectDegenerateLoop(acc.thought);
                if (loopReason) {
                  internalAborted = true;
                  throw new CortexError("upstream_error", `TRAE 检测到退化循环: ${loopReason}`, {
                    httpStatus: 502,
                  });
                }
              }
              const tc = evBody.tool_call_info as
                | {
                    name?: string;
                    params?: string | Record<string, unknown>;
                    confirm_info?: unknown;
                    result?: { status?: string };
                  }
                | undefined;
              if (tc?.name === "finish") {
                acc.hasFinish = true;
                try {
                  const p =
                    typeof tc.params === "string" ? JSON.parse(tc.params) : (tc.params ?? {});
                  if (typeof (p as { summary?: string }).summary === "string") {
                    acc.finishSummary = (p as { summary: string }).summary;
                  }
                } catch {
                  // ignore
                }
              } else if (tc?.name) {
                const st = tc.result?.status || "";
                if (tc.confirm_info || st === "waiting_confirm" || st === "pending") {
                  void this.bridgeRpc(
                    cfg,
                    uid,
                    jwt,
                    "lite",
                    "send_user_decision",
                    {
                      chat_session_id: chatSessionId,
                      type: "tool_confirm",
                      plan_item_id: id,
                      tool_name: tc.name,
                      decision: "skip",
                      params: JSON.stringify({
                        reason: "Built-in tool execution is disabled by gateway.",
                      }),
                    },
                    { chatSessionId, projectId },
                  ).catch(() => {});
                }
              }
            } else if (evType === "token_usage") {
              const p = Number(evBody.prompt_tokens ?? 0);
              const c = Number(evBody.completion_tokens ?? 0);
              yield {
                type: "usage",
                usage: {
                  promptTokens: p,
                  completionTokens: c,
                  totalTokens: p + c,
                  ...(evBody.cache_read_input_tokens != null
                    ? { cachedTokens: Number(evBody.cache_read_input_tokens) }
                    : {}),
                },
              };
            } else if (evType === "done") {
              doneReceived = true;
            }
          }
          if (doneReceived) break;
        }
      } finally {
        await reader.cancel().catch(() => {});
      }

      if (!doneReceived) {
        throw new CortexError("upstream_error", "TRAE 事件流在 done 前结束", { httpStatus: 502 });
      }

      let rawAnswer = "";
      for (const id of itemOrder) {
        const it = items.get(id)!;
        const pick = it.hasFinish
          ? it.finishSummary || it.thought
          : it.thought || it.finishSummary;
        if (pick) rawAnswer = pick;
      }

      if (hasTools) {
        const parsed = parseToolEnvelopeResponse(
          rawAnswer,
          (resolved.request.tools ?? []).map((t) => t.name),
        );
        if (!parsed.text && parsed.calls.length === 0) {
          throw new CortexError("upstream_error", "TRAE Bridge 返回空响应", { httpStatus: 502 });
        }
        if (parsed.text) yield { type: "text_delta", text: parsed.text };
        for (const call of parsed.calls) {
          yield { type: "tool_call", call };
        }
        shouldPark = Boolean(sessionCtx?.convKey && !resolved.signal.aborted && !internalAborted);
        yield { type: "done", finishReason: parsed.calls.length > 0 ? "tool_calls" : "stop" };
      } else {
        if (!rawAnswer) {
          throw new CortexError("upstream_error", "TRAE Bridge 返回空响应", { httpStatus: 502 });
        }
        yield { type: "text_delta", text: rawAnswer };
        shouldPark = Boolean(sessionCtx?.convKey && !resolved.signal.aborted && !internalAborted);
        yield { type: "done", finishReason: "stop" };
      }
    } catch (err) {
      traceError = err instanceof Error ? err.message : String(err);
      throw err;
    } finally {
      appendDebugTrace(this.traceFile, {
        channel: "trae-bridge",
        preset: resolved.preset,
        wireProtocol: "bridge_rpc",
        model: resolved.actualModel,
        endpoint: `${cfg.baseUrl}/stream`,
        systemPrompt: traceSystemPrompt,
        outboundBody: traceSendData,
        rawResponseFrames: frameCollector.getFrames(),
        error: traceError,
      });
      if (resolved.signal.aborted || internalAborted) {
        void this.bridgeRpc(
          cfg,
          uid,
          jwt,
          "lite",
          "stop_chat_session",
          { chat_session_id: chatSessionId },
          { chatSessionId, projectId },
        ).catch(() => {});
      }
      if (shouldPark && sessionCtx?.convKey) {
        this.sessionCache.park(sessionCtx.convKey, {
          chatSessionId,
          projectId,
          uid,
          model: resolved.actualModel,
          hasTools: sessionCtx.hasTools,
          toolsFingerprint: sessionCtx.toolsFingerprint,
          sentMessageHashes: sessionCtx.msgHashes,
          cfg,
          jwt,
        });
      } else if (!this.keepSessions) {
        void this.bridgeRpc(
          cfg,
          uid,
          jwt,
          "lite",
          "delete_chat_session",
          { chat_session_id: chatSessionId },
          { chatSessionId, projectId },
        ).catch(() => {});
      }
    }
  }
}
