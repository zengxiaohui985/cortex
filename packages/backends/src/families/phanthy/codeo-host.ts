import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import readline from "node:readline";
import { CortexError } from "@cortex/contracts";
import { getPlatformAdapter } from "@cortex/platform";

const CODEO_USERNAME = "phanthy-codeo";
// Dummy token prevents phanthy-codeo serve from touching Keychain or running inference
const CODEO_DUMMY_TOKEN = "local-session-registry-only";
const SESSION_ID_RE = /^ses_[A-Za-z0-9]{6,80}$/;
const MAX_CACHED_SESSIONS = 128;

export interface CodeoSessionHostOptions {
  binaryPath?: string;
  startupTimeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export function safeCodeoSessionTitle(firstUserText: string): string {
  const cleaned = firstUserText
    .replace(/<env>[\s\S]*?<\/env>/gi, "")
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, "")
    .replace(/cortex/gi, "")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.slice(0, 60) || "新会话";
}

function isLoopbackUrl(value: string): string | null {
  try {
    const u = new URL(value);
    if (
      u.protocol !== "http:" ||
      !["127.0.0.1", "localhost", "::1"].includes(u.hostname) ||
      !u.port ||
      u.username ||
      u.password
    ) {
      return null;
    }
    return u.origin;
  } catch {
    return null;
  }
}

export class CodeoSessionHost {
  private readonly binaryPathOverride?: string;
  private readonly startupTimeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly password = randomBytes(24).toString("base64url");
  private child: ChildProcess | null = null;
  private baseUrl: string | null = null;
  private startPromise: Promise<void> | null = null;
  private readonly sessions = new Map<string, string>();
  private readonly inflight = new Map<string, Promise<string>>();
  private exitHooked = false;

  constructor(opts?: CodeoSessionHostOptions) {
    this.binaryPathOverride = opts?.binaryPath;
    this.startupTimeoutMs = opts?.startupTimeoutMs ?? 20_000;
    this.fetchImpl = opts?.fetchImpl ?? fetch;
  }

  private resolveBinary(): string {
    const pf = getPlatformAdapter();
    const candidates: string[] = [];
    if (this.binaryPathOverride) candidates.push(this.binaryPathOverride);
    if (process.env.CORTEX_PHANTHY_CODEO?.trim()) {
      candidates.push(process.env.CORTEX_PHANTHY_CODEO.trim());
    }
    if (process.env.CORTEX_PHANTHY_APP?.trim()) {
      candidates.push(pf.apps.phanthy.resolveCodeoInApp(process.env.CORTEX_PHANTHY_APP.trim()));
    }
    candidates.push(...pf.apps.phanthy.getCodeoBinCandidates());

    for (const c of candidates) {
      if (c && existsSync(c)) return c;
    }
    throw new CortexError(
      "channel_unavailable",
      "本机未找到 phanthy-codeo 可执行文件（请确认已安装 PhanthyWork 桌面端或设置 CORTEX_PHANTHY_CODEO）",
      { httpStatus: 503 },
    );
  }

  private authHeader(): string {
    return `Basic ${Buffer.from(`${CODEO_USERNAME}:${this.password}`).toString("base64")}`;
  }

  private installExitHook(): void {
    if (this.exitHooked) return;
    this.exitHooked = true;
    process.once("exit", () => {
      try {
        this.child?.kill();
      } catch {
        // ignore
      }
    });
  }

  private async ensureRunning(baseUrlHint?: string): Promise<string> {
    if (this.baseUrl && this.child && this.child.exitCode === null) {
      return this.baseUrl;
    }
    if (!this.startPromise) {
      this.startPromise = this.startServer(baseUrlHint).finally(() => {
        this.startPromise = null;
      });
    }
    await this.startPromise;
    if (!this.baseUrl) {
      throw new CortexError("channel_unavailable", "phanthy-codeo 会话服务未就绪", {
        httpStatus: 503,
      });
    }
    return this.baseUrl;
  }

  private async startServer(baseUrlHint?: string): Promise<void> {
    const bin = this.resolveBinary();
    this.installExitHook();

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PHANTHY_CODE_OAUTH_TOKEN: CODEO_DUMMY_TOKEN,
      PHANTHY_CODEO_SERVER_USERNAME: CODEO_USERNAME,
      PHANTHY_CODEO_SERVER_PASSWORD: this.password,
      PHANTHY_CODEO_DISABLE_SHARE: "1",
      PHANTHY_CODEO_DISABLE_AUTOUPDATE: "1",
      PHANTHY_CODEO_DISABLE_MODELS_FETCH: "1",
      PHANTHY_CODEO_CONFIG_CONTENT: JSON.stringify({
        share: "disabled",
        provider: {
          phanthy: {
            options: {
              baseURL: baseUrlHint || "https://code.phanthy.com/v1",
            },
          },
        },
      }),
    };
    delete env.PHANTHY_CODEO_CONFIG;

    const inv = getPlatformAdapter().cli.resolveCommandInvocation(bin, [
      "serve",
      "--desktop",
      "--hostname=127.0.0.1",
      "--port=0",
      `--parent-pid=${process.pid}`,
    ]);
    const child = spawn(inv.command, inv.args, {
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: inv.windowsHide,
      ...(inv.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });
    this.child = child;
    this.baseUrl = null;
    let stderrTail = "";

    await new Promise<void>((resolve, reject) => {
      const rl = readline.createInterface({ input: child.stdout });
      let settled = false;
      const doneOk = (url: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        rl.close();
        this.baseUrl = url;
        resolve();
      };
      const doneErr = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        rl.close();
        if (this.child === child) {
          this.child = null;
          this.baseUrl = null;
        }
        if (child.exitCode === null && child.signalCode === null) {
          try {
            if (child.pid) getPlatformAdapter().process.killProcessTree(child.pid, "SIGKILL");
            else child.kill("SIGKILL");
          } catch {
            // ignore
          }
        }
        reject(err);
      };

      const timer = setTimeout(() => {
        doneErr(
          new CortexError("channel_unavailable", "phanthy-codeo serve 启动超时 (20s)", {
            httpStatus: 503,
          }),
        );
      }, this.startupTimeoutMs);
      timer.unref?.();

      rl.on("line", (line) => {
        const trimmed = line.trim();
        if (!trimmed.startsWith("{")) return;
        try {
          const obj = JSON.parse(trimmed) as { type?: string; url?: string };
          if (obj.type === "server_ready" && typeof obj.url === "string") {
            const origin = isLoopbackUrl(obj.url);
            if (origin) doneOk(origin);
          }
        } catch {
          // ignore non-JSON stdout lines
        }
      });

      child.stderr.on("data", (chunk: Buffer | string) => {
        stderrTail = (stderrTail + chunk.toString("utf8")).slice(-500);
      });
      child.once("error", (e) => {
        doneErr(
          new CortexError("channel_unavailable", `phanthy-codeo 启动失败: ${e.message}`, {
            httpStatus: 503,
          }),
        );
      });
      child.once("exit", (code, sig) => {
        if (this.child === child) {
          this.child = null;
          this.baseUrl = null;
        }
        const detail = stderrTail.replace(/\s+/g, " ").trim();
        doneErr(
          new CortexError(
            "channel_unavailable",
            `phanthy-codeo serve 提前退出 (code=${code}, signal=${sig})${detail ? `: ${detail}` : ""}`,
            { httpStatus: 503 },
          ),
        );
      });
    });
  }

  async ensureSession(opts: {
    conversationKey: string;
    workDir: string;
    model: string;
    titleHint: string;
    baseUrlHint?: string;
    signal?: AbortSignal;
  }): Promise<string> {
    const cacheKey = `${opts.conversationKey}\n${opts.workDir}`;
    const cached = this.sessions.get(cacheKey);
    if (cached) {
      // LRU touch
      this.sessions.delete(cacheKey);
      this.sessions.set(cacheKey, cached);
      return cached;
    }
    const awaitForCaller = (promise: Promise<string>, signal?: AbortSignal): Promise<string> => {
      if (!signal) return promise;
      if (signal.aborted) {
        return Promise.reject(
          signal.reason instanceof Error
            ? signal.reason
            : new CortexError("cancelled", "请求已取消", { httpStatus: 499, retryable: false }),
        );
      }
      return new Promise<string>((resolve, reject) => {
        const onAbort = () => {
          reject(
            signal.reason instanceof Error
              ? signal.reason
              : new CortexError("cancelled", "请求已取消", { httpStatus: 499, retryable: false }),
          );
        };
        signal.addEventListener("abort", onAbort, { once: true });
        promise.then(
          (val) => {
            signal.removeEventListener("abort", onAbort);
            resolve(val);
          },
          (err) => {
            signal.removeEventListener("abort", onAbort);
            reject(err);
          },
        );
      });
    };

    const existing = this.inflight.get(cacheKey);
    if (existing) return awaitForCaller(existing, opts.signal);

    // Decouple shared in-flight creation from any single caller's AbortSignal so one
    // caller cancelling cannot break other concurrent callers sharing the same key.
    const p = this.createSession({
      workDir: opts.workDir,
      model: opts.model,
      titleHint: opts.titleHint,
      baseUrlHint: opts.baseUrlHint,
    })
      .then((sid) => {
        this.sessions.set(cacheKey, sid);
        if (this.sessions.size > MAX_CACHED_SESSIONS) {
          const oldest = this.sessions.keys().next().value;
          if (oldest) this.sessions.delete(oldest);
        }
        return sid;
      })
      .finally(() => {
        this.inflight.delete(cacheKey);
      });
    // Suppress unhandled rejection when every caller aborts before p settles.
    p.catch(() => {});
    this.inflight.set(cacheKey, p);
    return awaitForCaller(p, opts.signal);
  }

  private async createSession(opts: {
    workDir: string;
    model: string;
    titleHint: string;
    baseUrlHint?: string;
    signal?: AbortSignal;
  }): Promise<string> {
    const baseUrl = await this.ensureRunning(opts.baseUrlHint);
    const dirQ = encodeURIComponent(opts.workDir);
    const title = safeCodeoSessionTitle(opts.titleHint);

    // Only call session metadata routes — NEVER call /prompt_async or /message
    const res = await this.fetchImpl(`${baseUrl}/session?directory=${dirQ}`, {
      method: "POST",
      redirect: "error",
      headers: {
        authorization: this.authHeader(),
        "content-type": "application/json",
      },
      body: JSON.stringify({
        title,
        metadata: {
          permissionMode: "default",
          source: "desktop-home-prewarm",
          workspaceKind: "task",
          desktopWorkDir: opts.workDir,
          workDir: opts.workDir,
          desktopBackend: "phanthy-codeo",
        },
      }),
      signal: opts.signal ?? AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      throw new CortexError("upstream_error", `Codeo 创建会话失败 HTTP ${res.status}`, {
        httpStatus: 502,
      });
    }
    const json = (await res.json()) as { id?: string; sessionId?: string };
    const sid = String(json.id || json.sessionId || "").trim();
    if (!SESSION_ID_RE.test(sid)) {
      throw new CortexError("upstream_error", `Codeo 返回非法会话 ID: ${sid}`, {
        httpStatus: 502,
      });
    }

    // Best-effort model binding
    void this.fetchImpl(`${baseUrl}/api/session/${encodeURIComponent(sid)}/model?directory=${dirQ}`, {
      method: "POST",
      redirect: "error",
      headers: {
        authorization: this.authHeader(),
        "content-type": "application/json",
      },
      body: JSON.stringify({ model: { providerID: "phanthy", id: opts.model } }),
      signal: AbortSignal.timeout(4_000),
    }).catch(() => {});

    return sid;
  }

  async close(): Promise<void> {
    const c = this.child;
    this.child = null;
    this.baseUrl = null;
    if (!c) return;
    if (c.exitCode === null && c.signalCode === null) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          try {
            if (c.exitCode === null && c.signalCode === null) c.kill("SIGKILL");
          } catch {
            // ignore
          }
          resolve();
        }, 1_000);
        timer.unref?.();
        c.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
        try {
          c.kill("SIGTERM");
        } catch {
          clearTimeout(timer);
          resolve();
        }
      });
    }
  }
}
