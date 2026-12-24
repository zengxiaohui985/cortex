import { CodexDiagnostics } from "./codex-diagnostics.ts";
import { GenerationDeadline, codexGenerationTimeouts } from "./deadline.ts";
import { codexTokenUsage, type TokenUsage } from "../core/usage.ts";
import { codexContextConfig } from "../core/model-limits.ts";
import { prepareImages } from "./images.ts";
import { resourceLimits } from "../core/resource-limits.ts";
import { JsonLineReader, MAX_CODEX_FRAME_BYTES } from "./ndjson.ts";
import {
  hashValue,
  messageHash,
} from "../core/session-cache.ts";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { locateClients } from "../core/locator.ts";
import { resolveCliSpawn } from "../core/platform.ts";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BackendError, formatModelPrompt } from "./antigravity.ts";
import { CodexSummaries } from "./reasoning.ts";
export function codexTurnFailure(turn: any) {
  const info = turn?.error?.codexErrorInfo;
  const reasons: Record<string, string> = {
    contextWindowExceeded: "context_window_exceeded",
    sessionBudgetExceeded: "session_budget_exceeded",
    usageLimitExceeded: "usage_limit_exceeded",
    rateLimitExceeded: "rate_limit_exceeded",
    flexUnavailable: "flex_unavailable",
    modelNotFound: "model_not_found",
    cyberPolicy: "cyber_policy",
    misalignmentPolicyViolation: "misalignment_policy_violation",
    tooManyDenials: "too_many_denials",
    serverOverloaded: "server_overloaded",
    internalServerError: "internal_server_error",
    httpConnectionFailed: "http_connection_failed",
    responseStreamConnectionFailed: "response_stream_connection_failed",
    responseStreamDisconnected: "response_stream_disconnected",
    responseTooManyFailedAttempts: "too_many_failed_attempts",
    badRequest: "bad_request",
    unauthorized: "unauthorized",
    sandboxError: "sandbox_error",
    other: "other",
  };
  const kind =
    typeof info === "string"
      ? info
      : info && typeof info === "object"
        ? Object.keys(info).find((k) => Object.hasOwn(reasons, k))
        : undefined;
  const detail = kind && typeof info === "object" ? info[kind] : null;
  const status = detail?.httpStatusCode;
  const reason = (kind && reasons[kind]) || "no_error_detail";
  return new BackendError(
    "codex_turn_failed",
    `Codex model turn failed (${reason}).`,
    "codex_" + reason,
    {
      completionKnown: turn?.status === "failed",
      retryable:
        [
          "server_overloaded",
          "internal_server_error",
          "http_connection_failed",
          "response_stream_connection_failed",
          "response_stream_disconnected",
        ].includes(reason) &&
        (!Number.isInteger(status) ||
          [408, 500, 502, 503, 504].includes(status)),
      diagnostics:
        Number.isInteger(status) && status >= 100 && status <= 599
          ? { upstream_status: status }
          : {},
    },
  );
}

// Installed Codex owns authentication. No tokens are read, copied or logged here.
// These per-process overrides do not alter the user's global configuration.
const args = [
  "app-server",
  "--stdio",
  "-c",
  "features.code_mode_host=false",
  "-c",
  "features.shell_snapshot=false",
  "-c",
  "features.multi_agent=false",
  "-c",
  "features.skill_search=false",
  "-c",
  "features.skip_host_skill_discovery=true",
  "-c",
  "mcp_servers={}",
  "-c",
  "plugins={}",
  "-c",
  "features.shell_tool=false",
  "-c",
  "features.apps=false",
  "-c",
  "features.browser_use=false",
  "-c",
  "features.view_image=false",
  "-c",
  "features.image_generation=false",
  "-c",
  'web_search="disabled"',
];
export type CodexLaunch = {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  raw?: boolean;
  terminateTree?: (pid: number, signal: NodeJS.Signals) => void;
  mapError?: (error: unknown) => BackendError | undefined;
};

export class CodexRpc {
  private launch?: CodexLaunch;
  child: ChildProcessWithoutNullStreams;
  pending = new Map<
    number,
    {
      resolve: (r: any) => void;
      reject: (e: Error) => void;
      timer: NodeJS.Timeout;
    }
  >();
  nextId = 0;
  closed = false;
  closeReason?: Error;
  onTransportStats?: (stats: Record<string, number>) => void;
  private reader = new JsonLineReader();
  private framePeakBytes = 0;
  private receivedBytes = 0;
  private exited = false;
  private resolveExit: () => void = () => {};
  private readonly exitPromise = new Promise<void>((resolve) => {
    this.resolveExit = resolve;
  });
  private closedAt = 0;
  private terminateTimer?: NodeJS.Timeout;
  private shutdownPromise?: Promise<void>;
  private stopReading: () => void = () => {};
  private detachExitedChild: () => void = () => {};
  private readonly shutdownTimeouts: {
    terminateGraceMs: number;
    killWaitMs: number;
  };
  onEvent: (message: any) => void = () => {};
  constructor(
    spawnProcess: typeof spawn = spawn,
    shutdownTimeouts = { terminateGraceMs: 2000, killWaitMs: 2000 },
    launch?: CodexLaunch,
  ) {
    this.shutdownTimeouts = shutdownTimeouts;
    const env = { ...process.env };
    delete env.GATEWAY_API_KEY;
    delete env.GATEWAY_ADMIN_KEY;
    delete env.ANTIGRAVITY_SERVER_CSRF_TOKEN;
    this.launch = launch;
    const configured = launch?.command ?? process.env.CODEX_BIN?.trim();
    const detected = configured
      ? configured
      : (locateClients().find((c) => c.id === "codex-client" && c.found)?.path ??
        "codex");
    const target = launch ?? resolveCliSpawn(detected, args, { env });
    this.child = spawnProcess(target.command, target.args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: launch?.env ?? env,
      ...(launch ? {
        windowsVerbatimArguments: !!launch.raw,
        detached: !!launch.terminateTree && process.platform !== "win32",
      } : {}),
      windowsHide: true,
    });
    this.child.stderr.resume();
    const onChildError = () => {
      // A launch failure has no child to terminate and does not emit `exit`.
      if (this.child.pid === undefined) this.confirmExit();
      this.close(
        new BackendError(
          "codex_unavailable",
          "Unable to launch installed Codex",
        ),
      );
    };
    const onChildExit = (
      code: number | null,
      signal: NodeJS.Signals | null,
    ) => {
      this.confirmExit();
      this.close(
        new BackendError(
          "codex_disconnected",
          "Codex process closed.",
          "codex_process_exit",
          {
            diagnostics: {
              ...(Number.isInteger(code) ? { codex_exit_code: code! } : {}),
              ...(["SIGTERM", "SIGKILL", "SIGABRT", "SIGSEGV"].includes(
                signal ?? "",
              )
                ? {
                    codex_exit_signal: (
                      {
                        SIGTERM: 15,
                        SIGKILL: 9,
                        SIGABRT: 6,
                        SIGSEGV: 11,
                      } as any
                    )[signal!],
                  }
                : {}),
            },
          },
        ),
      );
    };
    const onInputError = () =>
      this.close(
        new BackendError(
          "codex_disconnected",
          "Codex input closed",
          "codex_input_closed",
        ),
      );
    const onOutputData = (chunk: Buffer) => {
      if (this.closed) return;
      this.receivedBytes += chunk.length;
      try {
        this.reader.push(chunk, (line, size) => {
          if (this.closed) return false;
          this.framePeakBytes = Math.max(this.framePeakBytes, size);
          this.onTransportStats?.({
            codex_frame_peak_bytes: this.framePeakBytes,
            codex_frame_limit: MAX_CODEX_FRAME_BYTES,
            codex_received_bytes: this.receivedBytes,
          });
          let message: any;
          try {
            message = JSON.parse(line);
          } catch {
            throw new BackendError(
              "invalid_upstream_response",
              "Invalid Codex protocol message",
              "codex_frame_json",
            );
          }
          if (message.method && message.id !== undefined) {
            // Never approve an unexpected request from a local agent.
            this.child.stdin.write(
              JSON.stringify({
                id: message.id,
                error: {
                  code: -32601,
                  message: "Not supported by text gateway",
                },
              }) + "\n",
            );
            this.onEvent({ method: "gateway/unexpectedServerRequest" });
          } else if (message.id !== undefined) {
            const request = this.pending.get(message.id);
            if (request) {
              clearTimeout(request.timer);
              this.pending.delete(message.id);
              if (message.error)
                request.reject(
                  launch?.mapError?.(message.error) ?? new BackendError(
                    "codex_request_rejected",
                    `Codex rejected request (${message.error.code})`,
                  ),
                );
              else request.resolve(message.result);
            }
          } else this.onEvent(message);
          return !this.closed;
        });
      } catch (error) {
        this.close(
          error instanceof BackendError
            ? error
            : new BackendError(
                "invalid_upstream_response",
                "Invalid Codex protocol event.",
                "codex_event_invalid",
              ),
        );
      }
    };
    this.child.on("error", onChildError);
    this.child.once("exit", onChildExit);
    this.child.stdin.on("error", onInputError);
    this.child.stdin.once("close", () => {
      this.child.stdin.off("error", onInputError);
    });
    this.child.stdout.on("data", onOutputData);
    this.stopReading = () => {
      this.child.stdout.off("data", onOutputData);
    };
    this.detachExitedChild = () => {
      this.child.off("error", onChildError);
      this.child.off("exit", onChildExit);
      this.stopReading();
      // Descendants must not keep the gateway's pipe handles open after the
      // owned app-server has exited. The input error listener stays until close.
      this.child.stdin.destroy();
      this.child.stdout.destroy();
      this.child.stderr.destroy();
    };
  }
  private confirmExit() {
    if (this.exited) return;
    this.exited = true;
    clearTimeout(this.terminateTimer);
    this.terminateTimer = undefined;
    this.detachExitedChild();
    this.resolveExit();
  }
  private hasExited() {
    return (
      this.exited ||
      this.child.exitCode != null ||
      this.child.signalCode != null
    );
  }
  private terminate(signal: NodeJS.Signals) {
    try {
      if (this.launch?.terminateTree && this.child.pid) this.launch.terminateTree(this.child.pid, signal);
      else this.child.kill(signal);
    } catch {
      // Sending a signal is not exit confirmation. shutdown() still waits and
      // reports a bounded failure if this owned process cannot be reaped.
    }
  }
  request(method: string, params: unknown, timeoutMs = 30000): Promise<any> {
    if (this.closed)
      return Promise.reject(
        new BackendError("codex_disconnected", "Codex is disconnected"),
      );
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new BackendError(
            "upstream_timeout",
            "Codex request timed out; not retried",
          ),
        );
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(JSON.stringify({ id, method, params }) + "\n");
    });
  }
  async initialize() {
    await this.request("initialize", {
      clientInfo: { name: "cortex", version: "0.5.49" },
      capabilities: { experimentalApi: true },
    });
    this.child.stdin.write(JSON.stringify({ method: "initialized" }) + "\n");
  }
  close(
    reason: Error = new BackendError("cancelled", "Codex connection closed"),
  ) {
    if (this.closed) return;
    this.closed = true;
    this.closedAt = performance.now();
    this.closeReason = reason;
    this.reader.clear();
    this.stopReading();
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.reject(reason);
    }
    this.pending.clear();
    try {
      this.onEvent({ method: "gateway/disconnected" });
    } finally {
      if (this.hasExited()) this.confirmExit();
      else {
        this.terminate("SIGTERM");
        if (this.hasExited()) this.confirmExit();
        else {
          this.terminateTimer = setTimeout(() => {
            this.terminateTimer = undefined;
            if (this.hasExited()) this.confirmExit();
            else this.terminate("SIGKILL");
          }, this.shutdownTimeouts.terminateGraceMs);
          this.terminateTimer.unref();
        }
      }
    }
  }
  shutdown(reason?: Error): Promise<void> {
    this.close(reason);
    if (!this.shutdownPromise) {
      if (this.hasExited()) {
        this.confirmExit();
        this.shutdownPromise = Promise.resolve();
      } else {
        const timeoutMs = Math.max(
          0,
          this.closedAt +
            this.shutdownTimeouts.terminateGraceMs +
            this.shutdownTimeouts.killWaitMs -
            performance.now(),
        );
        this.shutdownPromise = new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => {
            if (this.hasExited()) {
              this.confirmExit();
              resolve();
              return;
            }
            const error = new BackendError(
              "codex_cleanup_failed",
              "Unable to confirm Codex process termination.",
              "codex_cleanup_timeout",
            );
            // The execution pool must retain this process's permit until an
            // actual exit is confirmed; a deadline is never proof of exit.
            error.cleanupPending = this.exitPromise;
            reject(error);
          }, timeoutMs);
          this.exitPromise.then(() => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
    }
    return this.shutdownPromise;
  }
}
export async function probeCodex() {
  const client = new CodexRpc();
  try {
    await client.initialize();
    const account = await client.request("account/read", {
      refreshToken: false,
    });
    const models = await client.request("model/list", { limit: 100 });
    return {
      connected: true,
      code: "connected",
      authorizationType: account.account?.type ?? null,
      loginRequired: !account.account,
      models: (models.data ?? []).map((m: any) => m.model),
    };
  } catch (error: any) {
    return {
      connected: false,
      code: error instanceof BackendError ? error.code : "probe_failed",
    };
  } finally {
    await client.shutdown();
  }
}
export type CachedCodexThread = {
  sessionKey?: string;
  threadId: string;
  cwd: string;
  model: string;
  effort?: string;
  includeReasoning: boolean;
  prefixHash: string;
  coreHashes: string[];
  imageHashes: string[];
};
const hashCodexMessage = messageHash;
const hashCodexText = (text: string) => hashValue(text);
const hashCodexImage = (img: any) =>
  hashValue([
    img?.dataUrl ?? img?.base64 ?? "",
    img?.mimeType ?? "",
    img?.detail ?? "original",
  ]);
type PoolEntry = {
  client: CodexRpc;
  timer: NodeJS.Timeout;
  thread?: CachedCodexThread;
};
export class CodexProcessPool {
  private idle: PoolEntry[] = [];
  private factory: () => CodexRpc;
  private maxIdle: number;
  private idleTtlMs: number;
  constructor(
    options: {
      factory?: () => CodexRpc;
      maxIdle?: number;
      idleTtlMs?: number;
    } = {},
  ) {
    this.factory = options.factory ?? (() => new CodexRpc());
    this.maxIdle = options.maxIdle ?? 2;
    this.idleTtlMs = options.idleTtlMs ?? 120_000;
  }
  get size() {
    return this.idle.length;
  }
  private cleanupThreadDir(thread?: CachedCodexThread) {
    if (thread?.cwd)
      void rm(thread.cwd, { recursive: true, force: true }).catch(() => {});
  }
  async acquire(match?: {
    model: string;
    effort?: string;
    includeReasoning: boolean;
    prefixHash: string;
    coreHashes: string[];
    imageHashes: string[];
  }): Promise<{
    client: CodexRpc;
    reused: boolean;
    matchedThread?: CachedCodexThread;
  }> {
    if (match && match.coreHashes.length > 0) {
      let bestIdx = -1;
      let bestLen = 0;
      for (let i = 0; i < this.idle.length; i++) {
        const entry = this.idle[i];
        const t = entry.thread;
        if (
          entry.client.closed ||
          !t ||
          t.model !== match.model ||
          t.effort !== match.effort ||
          t.includeReasoning !== match.includeReasoning ||
          t.prefixHash !== match.prefixHash ||
          t.coreHashes.length === 0 ||
          match.coreHashes.length <= t.coreHashes.length ||
          match.imageHashes.length < t.imageHashes.length ||
          !t.imageHashes.every((h, idx) => h === match.imageHashes[idx])
        )
          continue;
        if (
          t.coreHashes.length > bestLen &&
          t.coreHashes.every((h, idx) => h === match.coreHashes[idx])
        ) {
          bestIdx = i;
          bestLen = t.coreHashes.length;
        }
      }
      if (bestIdx !== -1) {
        const [entry] = this.idle.splice(bestIdx, 1);
        clearTimeout(entry.timer);
        return {
          client: entry.client,
          reused: true,
          matchedThread: entry.thread,
        };
      }
    }
    while (this.idle.length > 0) {
      // Prefer an idle process without a warm conversation thread first.
      const plainIdx = this.idle.findIndex((e) => !e.thread);
      const idx = plainIdx !== -1 ? plainIdx : 0;
      const [entry] = this.idle.splice(idx, 1);
      clearTimeout(entry.timer);
      this.cleanupThreadDir(entry.thread);
      if (!entry.client.closed) {
        return { client: entry.client, reused: true };
      }
    }
    const client = this.factory();
    try {
      await client.initialize();
      return { client, reused: false };
    } catch (error) {
      await client.shutdown().catch(() => {});
      throw error;
    }
  }
  async release(
    client: CodexRpc,
    reusable: boolean,
    thread?: CachedCodexThread,
  ): Promise<boolean> {
    client.onEvent = () => {};
    client.onTransportStats = undefined;
    if (!reusable || client.closed) {
      client.close();
      await client.shutdown?.();
      return false;
    }
    while (this.idle.length >= this.maxIdle) {
      const evicted = this.idle.shift()!;
      clearTimeout(evicted.timer);
      this.cleanupThreadDir(evicted.thread);
      void evicted.client.shutdown().catch(() => {});
    }
    const entry: PoolEntry = {
      client,
      thread,
      timer: setTimeout(() => {
        const idx = this.idle.indexOf(entry);
        if (idx !== -1) this.idle.splice(idx, 1);
        this.cleanupThreadDir(entry.thread);
        void client.shutdown().catch(() => {});
      }, this.idleTtlMs),
    };
    entry.timer.unref();
    // If the idle child exits unexpectedly while parked, evict it immediately.
    client.onEvent = (msg) => {
      if (msg.method === "gateway/disconnected") {
        const idx = this.idle.indexOf(entry);
        if (idx !== -1) {
          this.idle.splice(idx, 1);
          clearTimeout(entry.timer);
          this.cleanupThreadDir(entry.thread);
        }
      }
    };
    this.idle.push(entry);
    return true;
  }
  async dispose() {
    const entries = this.idle.splice(0);
    await Promise.all(
      entries.map(async (entry) => {
        clearTimeout(entry.timer);
        await entry.client.shutdown().catch(() => {});
        if (entry.thread?.cwd)
          await rm(entry.thread.cwd, { recursive: true, force: true }).catch(
            () => {},
          );
      }),
    );
  }
}
export class CodexSharedServer {
  private factory: () => CodexRpc;
  private maxThreads: number;
  private client?: CodexRpc;
  private initPromise?: Promise<CodexRpc>;
  private turnListeners = new Map<string, (message: any) => void>();
  private threads: CachedCodexThread[] = [];
  constructor(
    options: { factory?: () => CodexRpc; maxThreads?: number } = {},
  ) {
    this.factory = options.factory ?? (() => new CodexRpc());
    this.maxThreads = options.maxThreads ?? 64;
  }
  get threadCount() {
    return this.threads.length;
  }
  private cleanupDir(cwd?: string) {
    if (cwd) void rm(cwd, { recursive: true, force: true }).catch(() => {});
  }
  private isPrefixMatch(
    t: CachedCodexThread,
    match: {
      model: string;
      effort?: string;
      includeReasoning: boolean;
      prefixHash: string;
      coreHashes: string[];
      imageHashes: string[];
    },
  ) {
    return (
      t.model === match.model &&
      t.effort === match.effort &&
      t.includeReasoning === match.includeReasoning &&
      t.prefixHash === match.prefixHash &&
      t.coreHashes.length > 0 &&
      match.coreHashes.length > t.coreHashes.length &&
      t.coreHashes.every((h, idx) => h === match.coreHashes[idx]) &&
      match.imageHashes.length >= t.imageHashes.length &&
      t.imageHashes.every((h, idx) => h === match.imageHashes[idx])
    );
  }
  async ensureClient(): Promise<CodexRpc> {
    if (this.client && !this.client.closed) return this.client;
    if (this.initPromise) return this.initPromise;
    this.initPromise = (async () => {
      const client = this.factory();
      client.onEvent = (message) => {
        if (message.method === "gateway/disconnected") {
          if (this.client === client) this.client = undefined;
          const stale = this.threads.splice(0);
          for (const t of stale) this.cleanupDir(t.cwd);
          for (const listener of [...this.turnListeners.values()])
            listener(message);
          return;
        }
        if (message.method === "gateway/unexpectedServerRequest") {
          for (const listener of [...this.turnListeners.values()])
            listener(message);
          return;
        }
        const tid = message.params?.threadId;
        if (typeof tid === "string") {
          this.turnListeners.get(tid)?.(message);
        }
      };
      try {
        await client.initialize();
        this.client = client;
        return client;
      } catch (error) {
        await client.shutdown().catch(() => {});
        throw error;
      }
    })();
    try {
      return await this.initPromise;
    } finally {
      this.initPromise = undefined;
    }
  }
  registerTurn(threadId: string, listener: (message: any) => void) {
    this.turnListeners.set(threadId, listener);
  }
  unregisterTurn(threadId: string) {
    this.turnListeners.delete(threadId);
  }
  checkoutThread(
    sessionKey: string | undefined,
    canReuse: boolean,
    match: {
      model: string;
      effort?: string;
      includeReasoning: boolean;
      prefixHash: string;
      coreHashes: string[];
      imageHashes: string[];
    },
  ): CachedCodexThread | undefined {
    if (sessionKey) {
      const idx = this.threads.findIndex((t) => t.sessionKey === sessionKey);
      if (idx !== -1) {
        const [entry] = this.threads.splice(idx, 1);
        if (canReuse && this.isPrefixMatch(entry, match)) return entry;
        this.cleanupDir(entry.cwd);
        return undefined;
      }
    }
    if (!canReuse || match.coreHashes.length === 0) return undefined;
    let bestIdx = -1;
    let bestLen = 0;
    for (let i = 0; i < this.threads.length; i++) {
      const t = this.threads[i];
      if (t.sessionKey && sessionKey && t.sessionKey !== sessionKey) continue;
      if (t.coreHashes.length > bestLen && this.isPrefixMatch(t, match)) {
        bestIdx = i;
        bestLen = t.coreHashes.length;
      }
    }
    if (bestIdx === -1) return undefined;
    const [entry] = this.threads.splice(bestIdx, 1);
    return entry;
  }
  parkThread(entry: CachedCodexThread) {
    if (entry.sessionKey) {
      const idx = this.threads.findIndex(
        (t) => t.sessionKey === entry.sessionKey,
      );
      if (idx !== -1) {
        const [old] = this.threads.splice(idx, 1);
        if (old.cwd !== entry.cwd) this.cleanupDir(old.cwd);
      }
    }
    while (this.threads.length >= this.maxThreads) {
      const evicted = this.threads.shift()!;
      this.cleanupDir(evicted.cwd);
    }
    this.threads.push(entry);
  }
  async dispose() {
    const client = this.client;
    this.client = undefined;
    this.turnListeners.clear();
    const entries = this.threads.splice(0);
    if (client) await client.shutdown().catch(() => {});
    await Promise.all(
      entries.map((t) =>
        rm(t.cwd, { recursive: true, force: true }).catch(() => {}),
      ),
    );
  }
}
export const sharedCodexPool = new CodexProcessPool();
export const sharedCodexServer = new CodexSharedServer();
export class CodexAdapter {
  private clientFactory: () => CodexRpc;
  private pool?: CodexProcessPool;
  private server?: CodexSharedServer;
  private reuseThreads: boolean;
  private provider?: string;
  private mapError?: CodexLaunch["mapError"];
  constructor(
    clientFactory: () => CodexRpc = () => new CodexRpc(),
    options: {
      pool?: CodexProcessPool;
      server?: CodexSharedServer;
      reuseThreads?: boolean;
      provider?: string;
      mapError?: CodexLaunch["mapError"];
    } = {},
  ) {
    this.clientFactory = clientFactory;
    this.pool = options.pool;
    this.server = options.server;
    this.reuseThreads = options.reuseThreads ?? false;
    this.provider = options.provider;
    this.mapError = options.mapError;
  }
  readonly id = "codex-client";
  readonly supportsReasoningSummary = true;
  readonly supportsImages = true;
  async complete(
    model: string,
    messages: any[],
    signal?: AbortSignal,
    options: any = {},
  ) {
    if (options.media?.length)
      throw new BackendError(
        "unsupported_media",
        "Codex 后端暂不支持 PDF/音频/视频二进制附件（文本/md/sql/docx 已支持）；请改用 Gemini 路由。",
        "binary_media_unsupported",
      );
    const includeReasoning = options.reasoningSummary !== "none";
    const native = new CodexDiagnostics();
    let deadline: GenerationDeadline | undefined;
    const summaries = new CodexSummaries((text) => {
      deadline?.progress("summary", text.length);
      options.onStage?.("first_summary_ms");
      options.onReasoning?.(text);
    });
    const prepared = prepareImages(options.images);
    options.onInputStats?.(prepared.stats);
    const prompt = formatModelPrompt(
      messages,
      prepared.referenceNote,
      options.responseProtocol,
    );
    options.onInputStats?.({
      serialized_prompt_bytes: Buffer.byteLength(prompt),
    });
    const sessionKey =
      typeof options.execution?.taskId === "string" && options.execution.taskId
        ? options.execution.taskId
        : undefined;
    const canReuseThread =
      (!!this.server || !!this.pool) &&
      this.reuseThreads && (!this.provider || !!sessionKey) &&
      !options.responseProtocol?.repair;
    const coreMessages =
      options.responseProtocol && messages.length >= 2
        ? messages.slice(1, -1)
        : messages;
    const prefixHash = canReuseThread
      ? hashCodexText(options.responseProtocol?.prefixInstruction ?? "")
      : "";
    const coreHashes = canReuseThread ? coreMessages.map(hashCodexMessage) : [];
    const imageHashes = canReuseThread
      ? prepared.images.map(hashCodexImage)
      : [];
    signal?.throwIfAborted();
    let client: CodexRpc;
    let matchedThread: CachedCodexThread | undefined;
    if (this.server) {
      client = await this.server.ensureClient();
      matchedThread = this.reuseThreads
        ? this.server.checkoutThread(sessionKey, canReuseThread, {
            model,
            effort: options.effort,
            includeReasoning,
            prefixHash,
            coreHashes,
            imageHashes,
          })
        : undefined;
    } else if (this.pool) {
      const acquired = await this.pool.acquire(
        canReuseThread
          ? {
              model,
              effort: options.effort,
              includeReasoning,
              prefixHash,
              coreHashes,
              imageHashes,
            }
          : undefined,
      );
      client = acquired.client;
      matchedThread = acquired.matchedThread;
    } else {
      client = this.clientFactory();
    }
    const cwd =
      matchedThread?.cwd ??
      (await mkdtemp(join(tmpdir(), "cortex-codex-")));
    let turnPrompt = prompt;
    let turnImages = prepared.images;
    if (matchedThread) {
      const deltaMessages = coreMessages.slice(matchedThread.coreHashes.length);
      turnImages = prepared.images.slice(matchedThread.imageHashes.length);
      turnPrompt = formatModelPrompt(
        deltaMessages,
        "",
        options.responseProtocol,
        true,
      );
      options.onInputStats?.({
        serialized_prompt_bytes: Buffer.byteLength(turnPrompt),
        images_forwarded: turnImages.length,
      });
    }
    if (!this.server) client.onTransportStats = options.onInputStats;
    let succeededCleanly = false;
    let activeThreadId = matchedThread?.threadId;
    let activeTurnId: string | undefined;
    const reusedThread = !!matchedThread;
    let rejectActiveTurn: (e: Error) => void = () => {};
    const abort = () => {
      const reason =
        signal?.reason instanceof BackendError
          ? signal.reason
          : new BackendError("cancelled", "Request cancelled");
      if (this.server) {
        rejectActiveTurn(reason);
        if (activeThreadId && !client.closed) {
          void client
            .request("turn/interrupt", { threadId: activeThreadId, ...(activeTurnId ? {turnId: activeTurnId} : {}) }, 3000)
            .catch(() => {});
        }
      } else {
        client.close(reason);
      }
    };
    signal?.addEventListener("abort", abort, { once: true });
    try {
      signal?.throwIfAborted();
      if (!this.server && !this.pool) await client.initialize();
      options.onStage?.("client_ready_ms");
      if (!activeThreadId) {
        const start = await client.request("thread/start", {
          model,
          cwd,
          config: {
            ...(this.provider ? {} : codexContextConfig(model)),
            ...(this.provider ? { web_search: "disabled" } : {}),
            model_reasoning_summary: includeReasoning ? "auto" : "none",
            ...(options.effort
              ? { model_reasoning_effort: options.effort }
              : {}),
          },
          ephemeral: true,
          sandbox: "read-only",
          approvalPolicy: this.provider ? "never" : "on-request",
          allowProviderModelFallback: false,
          experimentalRawEvents: false,
          dynamicTools: [],
          environments: [],
          baseInstructions:
            "Answer the conversation and attached images only. Client functions are a text protocol; never invoke local Codex tools, inspect local files or execute commands.",
        });
        if (this.provider && ((start.modelProvider ?? start.thread?.modelProvider) !== this.provider ||
            start.model !== model || !start.thread?.id))
          throw new BackendError("model_mismatch", "PCL 未确认指定的 Provider 和模型，已停止调用。");
        if (start.model && start.model !== model)
          throw new BackendError(
            "model_mismatch",
            "Codex selected an unexpected model",
          );
        if (options.effort && start.reasoningEffort !== options.effort)
          throw new BackendError(
            "effort_mismatch",
            "Codex did not confirm the requested reasoning effort",
          );
        signal?.throwIfAborted();
        activeThreadId = start.thread.id;
      }
      const threadId = activeThreadId!;
      options.onStage?.("model_ready_ms");
      let usage: TokenUsage | null = null;
      let content = "",
        finalText: string | undefined;
      let resolveTurn: (r: any) => void = () => {},
        rejectTurn: (e: Error) => void = () => {};
      let settled = false;
      const completed = new Promise<any>((resolve, reject) => {
        resolveTurn = (value) => {
          if (!settled) {
            settled = true;
            resolve(value);
          }
        };
        rejectTurn = (error) => {
          if (!settled) {
            settled = true;
            reject(error);
          }
        };
      });
      rejectActiveTurn = rejectTurn;
      // Attach a handler immediately to avoid unhandled rejection while turn/start is pending.
      completed.catch(() => {});
      deadline = new GenerationDeadline(undefined, codexGenerationTimeouts);
      const timer = setInterval(() => {
        try {
          const d = deadline!.diagnostics();
          const n = native.diagnostics();
          options.onInputStats?.({ ...d, ...n });
          if (
            d.model_progress_events === 0 &&
            n.codex_native_last_http_status === 429 &&
            n.codex_native_last_error_age_ms >= 20_000
          ) {
            throw new BackendError(
              "rate_limited",
              "Codex 上游触发 HTTP 429 限流且持续无进展，已提前中止等待。",
              "codex_rate_limited",
              { retryable: true, diagnostics: { ...d, ...n } },
            );
          }
          if (
            d.model_progress_events === 0 &&
            n.codex_native_retry_events >= 3 &&
            n.codex_native_last_event_age_ms >= 45_000
          ) {
            throw new BackendError(
              "upstream_timeout",
              "Codex 上游流连接反复断开且持续无进展，已提前中止等待。",
              "codex_repeated_disconnect",
              { retryable: true, diagnostics: { ...d, ...n } },
            );
          }
          deadline!.check("Codex");
        } catch (error) {
          if (error instanceof BackendError)
            Object.assign(error.diagnostics, native.diagnostics());
          rejectTurn(error as Error);
        }
      }, 1000);
      const handleEvent = (message: any) => {
        if (settled) return;
        const params = message.params ?? {};
        if (message.method === "gateway/disconnected")
          return rejectTurn(
            client.closeReason ??
              new BackendError(
                "codex_disconnected",
                "Codex disconnected during turn",
                "codex_transport_closed",
              ),
          );
        if (message.method === "gateway/unexpectedServerRequest")
          return rejectTurn(
            new BackendError(
              "unsupported_tools",
              "Unexpected Codex tool or approval request",
            ),
          );
        if (params.threadId && params.threadId !== threadId) return;
        if (message.method === "turn/started") activeTurnId = params.turn?.id;
        if (this.provider && message.method === "model/rerouted")
          return rejectTurn(new BackendError("model_mismatch", "PCL 已切换模型，停止本次调用。"));
        if (message.method === "error" && this.mapError) {
          const mapped = this.mapError(params.error);
          if (mapped) {
            void client.request("turn/interrupt", { threadId, turnId: params.turnId ?? activeTurnId }, 3000).catch(() => {});
            return rejectTurn(mapped);
          }
        }
        native.accept(message);
        if (message.method === "thread/tokenUsage/updated") {
          const context = params.tokenUsage?.modelContextWindow;
          if (Number.isSafeInteger(context) && context > 0)
            options.onInputStats?.({ model_context_window: context });
        }
        const measured = codexTokenUsage(message, threadId, reusedThread || !!this.provider);
        if (measured) {
          usage = measured;
          options.onUsage?.(measured);
        }
        if (includeReasoning) {
          try {
            summaries.handle(message);
          } catch (error) {
            rejectTurn(error as Error);
            return;
          }
        }
        if (message.method === "item/agentMessage/delta") {
          if (params.delta) {
            deadline?.progress("body", params.delta.length);
            options.onStage?.("first_body_ms");
          }
          const delta = params.delta ?? "";
          if (
            Buffer.byteLength(content) + Buffer.byteLength(delta) >
            resourceLimits.outputBytes
          )
            rejectTurn(
              new BackendError(
                "upstream_too_large",
                "Codex output exceeds the local memory protection limit",
                "output_size_limit",
              ),
            );
          else {
            content += delta;
            options.onDelta?.(delta);
          }
        }
        if (
          message.method === "item/completed" &&
          params.item?.type === "agentMessage"
        ) {
          if (
            typeof params.item.text === "string" &&
            params.item.text.length > (finalText ?? content).length
          ) {
            deadline?.progress(
              "body",
              params.item.text.length - (finalText ?? content).length,
            );
            options.onStage?.("first_body_ms");
          }
          finalText = params.item.text;
        }
        if (
          message.method === "item/started" &&
          [
            "commandExecution",
            "fileChange",
            "mcpToolCall",
            "dynamicToolCall",
            "webSearch",
            "imageView",
          ].includes(params.item?.type)
        )
          rejectTurn(
            new BackendError(
              "unsupported_tools",
              "Unexpected local tool event; route requires further tool isolation",
              `codex_unexpected_${params.item.type}`,
            ),
          );
        options.onInputStats?.({
          ...deadline!.diagnostics(),
          ...native.diagnostics(),
        });
        if (message.method === "turn/completed") {
          if (params.turn?.status !== "completed")
            rejectTurn(this.mapError?.(params.turn?.error) ?? codexTurnFailure(params.turn));
          else {
            try {
              if (
                Buffer.byteLength(finalText ?? content) >
                resourceLimits.outputBytes
              )
                throw new BackendError(
                  "upstream_too_large",
                  "Codex output exceeds the local memory protection limit",
                  "output_size_limit",
                );
              resolveTurn({
                content: finalText ?? content,
                reasoning: includeReasoning ? summaries.finish() : "",
                usage,
              });
            } catch (error) {
              rejectTurn(error as Error);
            }
          }
        }
      };
      if (this.server) this.server.registerTurn(threadId, handleEvent);
      else client.onEvent = handleEvent;
      try {
        const started = await client.request("turn/start", {
          threadId,
          input: [
            { type: "text", text: turnPrompt, text_elements: [] },
            ...turnImages.map((image: any) => ({
              type: "image",
              url: image.dataUrl,
              detail: image.detail ?? "original",
            })),
          ],
          summary: includeReasoning ? "auto" : "none",
          ...(options.effort ? { effort: options.effort } : {}),
        });
        activeTurnId = started?.turn?.id ?? activeTurnId;
        if (signal?.aborted && activeTurnId) abort();
        options.onStage?.("turn_ack_ms");
        const result = await completed;
        succeededCleanly = true;
        return result;
      } finally {
        clearInterval(timer);
        if (this.server) this.server.unregisterTurn(threadId);
      }
    } finally {
      try {
        options.onInputStats?.({
          ...(deadline?.diagnostics() ?? {}),
          ...native.diagnostics(),
        });
      } finally {
        signal?.removeEventListener("abort", abort);
        let cwdOwnedByPool = false;
        if (this.server) {
          if (
            canReuseThread &&
            succeededCleanly &&
            !signal?.aborted &&
            !client.closed &&
            activeThreadId
          ) {
            this.server.parkThread({
              sessionKey,
              threadId: activeThreadId,
              cwd,
              model,
              effort: options.effort,
              includeReasoning,
              prefixHash,
              coreHashes,
              imageHashes,
            });
            cwdOwnedByPool = true;
          }
        } else if (this.pool) {
          const threadMeta: CachedCodexThread | undefined =
            canReuseThread &&
            succeededCleanly &&
            !signal?.aborted &&
            !client.closed &&
            activeThreadId
              ? {
                  sessionKey,
                  threadId: activeThreadId,
                  cwd,
                  model,
                  effort: options.effort,
                  includeReasoning,
                  prefixHash,
                  coreHashes,
                  imageHashes,
                }
              : undefined;
          try {
            const parked = await this.pool.release(
              client,
              succeededCleanly && !signal?.aborted && !client.closed,
              threadMeta,
            );
            cwdOwnedByPool = parked && !!threadMeta;
          } catch (error) {
            if (error instanceof BackendError && error.cleanupPending)
              void error.cleanupPending
                .then(() => rm(cwd, { recursive: true, force: true }))
                .catch(() => {});
            throw error;
          }
        } else {
          client.close();
          try {
            // Existing adapter test doubles may only implement close().
            await client.shutdown?.();
          } catch (error) {
            if (error instanceof BackendError && error.cleanupPending)
              void error.cleanupPending
                .then(() => rm(cwd, { recursive: true, force: true }))
                .catch(() => {});
            throw error;
          }
        }
        if (!cwdOwnedByPool) await rm(cwd, { recursive: true, force: true });
      }
    }
  }
}

export async function readCodexModels(client: CodexRpc, includeHidden = true) {
  const out: any[] = [];
  let cursor = null;
  const seenCursors = new Set<string>();
  let pages = 0;
  do {
    if (++pages > 8)
      throw new BackendError(
        "invalid_upstream_response",
        "Model catalog exceeded its bounded pagination",
        "catalog_pagination_limit",
      );
    const page = await client.request("model/list", {
      limit: 100,
      includeHidden,
      cursor,
    });
    if (!Array.isArray(page.data))
      throw new BackendError(
        "invalid_upstream_response",
        "Invalid model catalog response",
        "catalog_shape_changed",
      );
    for (const m of page.data)
      out.push({
        id: m.model,
        name: m.displayName ?? m.model,
        inputModalities: m.inputModalities ?? [],
        reasoningEfforts: m.supportedReasoningEfforts ?? [],
        source: "client_catalog",
        verification: "declared",
      });
    cursor = page.nextCursor ?? null;
    if (cursor) {
      if (typeof cursor !== "string" || seenCursors.has(cursor))
        throw new BackendError(
          "invalid_upstream_response",
          "Model catalog pagination did not advance",
          "catalog_pagination_loop",
        );
      seenCursors.add(cursor);
    }
  } while (cursor && out.length < 512);
  return out;
}
export async function codexModels(
  host?: CodexProcessPool | CodexSharedServer,
) {
  if (host instanceof CodexSharedServer) {
    const client = await host.ensureClient();
    return await readCodexModels(client);
  }
  if (host) {
    const { client } = await host.acquire();
    let ok = false;
    try {
      const models = await readCodexModels(client);
      ok = true;
      return models;
    } finally {
      await host.release(client, ok && !client.closed);
    }
  }
  const client = new CodexRpc();
  try {
    await client.initialize();
    return await readCodexModels(client);
  } finally {
    await client.shutdown();
  }
}
export async function inspectCodex(
  host?: CodexProcessPool | CodexSharedServer,
) {
  if (host instanceof CodexSharedServer) {
    const client = await host.ensureClient();
    const account = await client.request("account/read", {
      refreshToken: false,
    });
    if (!account.account) return { loginRequired: true, models: [] };
    return { loginRequired: false, models: await readCodexModels(client) };
  }
  if (host) {
    const { client } = await host.acquire();
    let ok = false;
    try {
      const account = await client.request("account/read", {
        refreshToken: false,
      });
      if (!account.account) {
        ok = true;
        return { loginRequired: true, models: [] };
      }
      const result = {
        loginRequired: false,
        models: await readCodexModels(client),
      };
      ok = true;
      return result;
    } finally {
      await host.release(client, ok && !client.closed);
    }
  }
  const client = new CodexRpc();
  try {
    await client.initialize();
    const account = await client.request("account/read", {
      refreshToken: false,
    });
    if (!account.account) return { loginRequired: true, models: [] };
    return { loginRequired: false, models: await readCodexModels(client) };
  } finally {
    await client.shutdown();
  }
}
