import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { homedir, tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { BackendError } from "./error.ts";
import { JsonLineReader } from "./ndjson.ts";
import type { WorkBuddyEndpoint } from "./workbuddy-client.ts";
import {
  emitErrorEvent,
  WORKBUDDY_INIT_DETAILS,
  type WorkBuddyInitDetail,
} from "../core/error-log.ts";
export const workBuddyBootstrapEnabled = () =>
  process.env.CORTEX_WORKBUDDY_BOOTSTRAP_CONSENT === "1";
const stages = new Set([
  "startup",
  "signature",
  "workspace",
  "client_module",
  "native_init",
  "load_bootstrap",
  "ready_pipe",
  "launch_cli",
  "deliver_bootstrap",
  "wait_ready",
  "spawn",
  "early_exit",
  "timeout",
  "protocol",
]);
const failed = (
  stage?: string,
  detail?: string,
  exitCode?: number | null,
) => {
  const safeStage = stage && stages.has(stage) ? stage : undefined;
  const safeDetail: WorkBuddyInitDetail | undefined =
    detail && Object.hasOwn(WORKBUDDY_INIT_DETAILS, detail)
      ? (detail as WorkBuddyInitDetail)
      : undefined;
  const diagnostics: Record<string, number> = {};
  if (safeDetail) {
    diagnostics.workbuddy_init_detail = WORKBUDDY_INIT_DETAILS[safeDetail];
  }
  if (typeof exitCode === "number" && Number.isInteger(exitCode)) {
    diagnostics.workbuddy_exit_code = exitCode;
  }
  const reason = safeStage
    ? "workbuddy_init_" + safeStage
    : "workbuddy_initialization_failed";
  emitErrorEvent({
    event: "workbuddy_init_failed",
    backend: "workbuddy-client",
    stage: safeStage ?? "unknown",
    error_code: "workbuddy_initialization_failed",
    error_reason: reason,
    detail: safeDetail,
    exit_code:
      typeof exitCode === "number" && Number.isInteger(exitCode)
        ? exitCode
        : undefined,
  });
  return new BackendError(
    "workbuddy_initialization_failed",
    "WorkBuddy 官方登录初始化失败，未发送模型请求。请检查客户端版本和登录状态。",
    reason,
    { diagnostics },
  );
};
type Ready = { ready: true; pid: number; port: number; policy: "fields" };
export class WorkBuddyBootstrapHost {
  private child: ChildProcessWithoutNullStreams;
  private ready: Promise<Ready>;
  private closed = false;
  private stopped?: Promise<void>;
  private kill: typeof process.kill;
  constructor(
    endpoint: WorkBuddyEndpoint,
    env: Record<string, string>,
    cwd: string,
    accountOnly: boolean,
    dependencies: {
      spawnProcess?: typeof spawn;
      kill?: typeof process.kill;
    } = {},
  ) {
    if (!workBuddyBootstrapEnabled()) throw failed();
    this.kill = dependencies.kill ?? process.kill.bind(process);
    const inherited: Record<string, string> = {};
    for (const key of [
      "PATH",
      "LANG",
      "LC_ALL",
      "HTTP_PROXY",
      "HTTPS_PROXY",
      "ALL_PROXY",
      "NO_PROXY",
      "http_proxy",
      "https_proxy",
      "all_proxy",
      "no_proxy",
      "NODE_EXTRA_CA_CERTS",
      "SSL_CERT_FILE",
      "SSL_CERT_DIR",
      ...(process.platform === "win32"
        ? [
            "USERPROFILE",
            "APPDATA",
            "LOCALAPPDATA",
            "SystemRoot",
            "WINDIR",
            "COMSPEC",
            "TEMP",
            "TMP",
            "PATHEXT",
            "ProgramFiles",
          ]
        : []),
    ])
      if (process.env[key]) inherited[key] = process.env[key]!;
    const isWin = process.platform === "win32";
    this.child = (dependencies.spawnProcess ?? spawn)(
      join(endpoint.app, isWin ? "WorkBuddy-app.exe" : "MacOS/Electron"),
      [
        fileURLToPath(
          new URL("./workbuddy-bootstrap-helper.cjs", import.meta.url),
        ),
      ],
      {
        cwd,
        detached: !isWin,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
        env: {
          ...inherited,
          HOME: homedir(),
          TMPDIR: tmpdir(),
          ...env,
          CORTEX_WORKBUDDY_BOOTSTRAP_CONSENT: "1",
          CORTEX_WORKBUDDY_RUNTIME_MODE: accountOnly ? "account" : "model",
        },
      },
    ) as ChildProcessWithoutNullStreams;
    this.ready = new Promise((resolve, reject) => {
      let settled = false;
      const doneResolve = (value: Ready) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      const doneReject = (err: Error) => {
        if (settled) return;
        settled = true;
        reject(err);
      };
      const reader = new JsonLineReader(65536);
      this.child.stdout.on("data", (chunk) => {
        try {
          reader.push(chunk, (line) => {
            const value = JSON.parse(line);
            if (value.error) {
              doneReject(failed(value.stage, value.detail, value.exitCode));
              return false;
            }
            if (
              Object.keys(value).sort().join(",") !== "pid,policy,port,ready" ||
              value.ready !== true ||
              value.policy !== "fields" ||
              !Number.isSafeInteger(value.pid) ||
              value.pid < 1 ||
              !Number.isSafeInteger(value.port) ||
              value.port < 1 ||
              value.port > 65535
            )
              throw failed();
            doneResolve(value);
            return false;
          });
        } catch {
          doneReject(failed("protocol"));
        }
      });
      this.child.once("error", () => doneReject(failed("spawn")));
      this.child.once("close", (code) => {
        this.closed = true;
        if (!settled) doneReject(failed("early_exit", undefined, code));
      });
    });
    void this.ready.catch(() => {});
    this.child.stderr.resume();
    this.child.stdin.on("error", () => {});
  }
  async open(signal?: AbortSignal) {
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    try {
      signal?.throwIfAborted();
      const bounded = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(failed("timeout")), 35000);
        onAbort = () => reject(signal!.reason);
        signal?.addEventListener("abort", onAbort, { once: true });
      });
      const info = await Promise.race([this.ready, bounded]);
      signal?.throwIfAborted();
      return {
        pid: info.pid,
        runtimeId: "owned-bootstrap-" + this.child.pid,
        acpEndpoint: `http://127.0.0.1:${info.port}/api/v1/acp`,
      };
    } finally {
      if (timer) clearTimeout(timer);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
    }
  }
  private gone() {
    if (!this.child.pid) return this.closed;
    try {
      this.kill(
        process.platform === "win32" ? this.child.pid : -this.child.pid,
        0,
      );
      return false;
    } catch (e: any) {
      return e.code === "ESRCH";
    }
  }
  private signalGroup(signal: NodeJS.Signals) {
    if (this.child.pid)
      try {
        this.kill(
          process.platform === "win32" ? this.child.pid : -this.child.pid,
          signal,
        );
      } catch {}
  }
  stop() {
    return (this.stopped ??= this.stopOnce());
  }
  private async stopOnce() {
    this.child.stdin.end();
    const terminate = setTimeout(() => this.signalGroup("SIGTERM"), 3000);
    const force = setTimeout(() => this.signalGroup("SIGKILL"), 6000);
    terminate.unref();
    force.unref();
    try {
      const until = Date.now() + 8000;
      while ((!this.closed || !this.gone()) && Date.now() < until)
        await delay(50);
      if (!this.closed || !this.gone()) {
        this.signalGroup("SIGKILL");
        const error = new BackendError(
          "workbuddy_cleanup_failed",
          "尚未确认 WorkBuddy 独立执行器退出，未自动重发。",
          "workbuddy_executor_exit_unconfirmed",
        );
        error.cleanupPending = (async () => {
          while (!this.closed || !this.gone())
            await delay(1000, undefined, { ref: false });
        })();
        throw error;
      }
    } finally {
      clearTimeout(terminate);
      clearTimeout(force);
    }
  }
}
