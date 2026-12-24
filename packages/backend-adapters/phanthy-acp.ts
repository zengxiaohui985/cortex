import { existsSync } from "node:fs";
import { spawn, execFile, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, win32, posix } from "node:path";
import { createInterface, type Interface } from "node:readline";
import { promisify } from "node:util";
import { buildIsolatedHelperEnv } from "../core/platform.ts";
import { pclPaths, type PhanthyEngine } from "../core/phanthy-codeo.ts";
import { resourceLimits } from "../core/resource-limits.ts";
import {
  hashValue,
  isPrefix,
  isStrictPrefix,
  messageHash,
} from "../core/session-cache.ts";
import { normalizeUsage, type TokenUsage } from "../core/usage.ts";
import { formatModelPrompt } from "./antigravity.ts";
import { GenerationDeadline } from "./deadline.ts";
import { BackendError } from "./error.ts";

const execFileAsync = promisify(execFile);

const unavailable = (
  message = "未能连接本机 PhanthyWork PCL，请检查安装与登录状态。",
  reason = "phanthy_unavailable",
) => new BackendError("phanthy_unavailable", message, reason);

export function phanthySpawnSpec(
  binPath: string,
  engine: PhanthyEngine,
  platform: NodeJS.Platform = process.platform,
  exists: (file: string) => boolean = existsSync,
): { exe: string; args: string[]; raw: boolean } {
  const name = /[\\/]pcl(?:\.exe|\.cmd)?$/i;
  const args =
    engine === "opencode"
      ? ["opencode", "acp", "--pure"]
      : [
          "codex",
          "app-server",
          "--stdio",
          ...[
            "features.code_mode_host=false",
            "features.shell_snapshot=false",
            "features.multi_agent=false",
            "features.skill_search=false",
            "features.skip_host_skill_discovery=true",
            "features.shell_tool=false",
            "features.apps=false",
            "features.browser_use=false",
            "features.view_image=false",
            "features.image_generation=false",
            "web_search='disabled'",
            "mcp_servers={}",
            "plugins={}",
          ].flatMap((setting) => ["-c", setting]),
        ];
  const path = platform === "win32" ? win32 : posix;
  if (!path.isAbsolute(binPath) || !name.test(binPath)) {
    throw unavailable("无效的 PhanthyWork CLI 可执行文件路径。");
  }
  if (platform === "win32" && /\.cmd$/i.test(binPath)) {
    // Standard npm layout. Start the launcher with Cortex's Node, without a shell.
    {
      const entry = win32.join(
        win32.dirname(binPath),
        "node_modules",
        "phanthy-code-launcher",
        "dist",
        "cli.js",
      );
      if (exists(entry))
        return { exe: process.execPath, args: [entry, ...args], raw: false };
    }
    if (/[%"!^&|<>\r\n]/.test(binPath)) {
      throw unavailable("PhanthyWork CLI 路径包含不支持的特殊字符。");
    }
    return {
      exe: win32.join(
        process.env.SystemRoot || "C:\\Windows",
        "System32",
        "cmd.exe",
      ),
      args: ["/d", "/s", "/c", `""${binPath}" ${args.join(" ")}"`],
      raw: true,
    };
  }
  return { exe: binPath, args, raw: false };
}

export function phanthyAcpUsage(raw: any): TokenUsage | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const uncachedInput =
    typeof raw.inputTokens === "number" &&
    Number.isSafeInteger(raw.inputTokens) &&
    raw.inputTokens >= 0
      ? raw.inputTokens
      : null;
  const visibleOutput =
    typeof raw.outputTokens === "number" &&
    Number.isSafeInteger(raw.outputTokens) &&
    raw.outputTokens >= 0
      ? raw.outputTokens
      : null;
  if (uncachedInput === null || visibleOutput === null) return undefined;
  const cachedRead =
    typeof raw.cachedReadTokens === "number" &&
    Number.isSafeInteger(raw.cachedReadTokens) &&
    raw.cachedReadTokens >= 0
      ? raw.cachedReadTokens
      : 0;
  const cachedWrite =
    typeof raw.cachedWriteTokens === "number" &&
    Number.isSafeInteger(raw.cachedWriteTokens) &&
    raw.cachedWriteTokens >= 0
      ? raw.cachedWriteTokens
      : 0;
  const thought =
    typeof raw.thoughtTokens === "number" &&
    Number.isSafeInteger(raw.thoughtTokens) &&
    raw.thoughtTokens >= 0
      ? raw.thoughtTokens
      : 0;
  const inputTokens = uncachedInput + cachedRead + cachedWrite;
  const outputTokens = visibleOutput + thought;
  return (
    normalizeUsage(
      {
        inputTokens,
        outputTokens,
        totalTokens: inputTokens + outputTokens,
        ...(raw.cachedReadTokens != null
          ? { cachedInputTokens: cachedRead }
          : {}),
        ...(raw.cachedWriteTokens != null
          ? { cacheWriteInputTokens: cachedWrite }
          : {}),
        ...(raw.thoughtTokens != null
          ? { reasoningOutputTokens: thought }
          : {}),
      },
      "phanthy-client",
    ) ?? undefined
  );
}

export function phanthyAcpCatalog(session: any, version = "unknown") {
  const options = Array.isArray(session?.configOptions)
    ? session.configOptions
    : [];
  const modelOpt = options.find((o: any) => o?.id === "model");
  const effortOpt = options.find((o: any) => o?.id === "effort");
  const rawModels = Array.isArray(modelOpt?.options)
    ? modelOpt.options.flatMap((o: any) =>
        Array.isArray(o?.options) ? o.options : [o],
      )
    : [];
  const rawEfforts = Array.isArray(effortOpt?.options)
    ? effortOpt.options
        .flatMap((o: any) => (Array.isArray(o?.options) ? o.options : [o]))
        .map((o: any) => (typeof o?.value === "string" ? o.value : ""))
        .filter(Boolean)
    : [];
  const seen = new Set<string>();
  const models: any[] = [];
  for (const item of rawModels) {
    const value = typeof item?.value === "string" ? item.value : "";
    const match =
      /^phanthy_launcher_(?:compatible|anthropic|openai)\/([A-Za-z0-9_.-]+)$/.exec(
        value,
      );
    if (!match) continue;
    const id = "phanthy/" + match[1];
    if (seen.has(id) && models.find((m) => m.id === id)?.wireId !== value)
      throw unavailable(
        "PCL 返回重名模型，无法确定调用渠道。",
        "phanthy_ambiguous_model",
      );
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const label =
      typeof item?.name === "string" && item.name.trim()
        ? item.name.trim()
        : id;
    models.push({
      id,
      wireId: value,
      name: label,
      inputModalities: ["text", "image"],
      supportsReasoningSummary: true,
      reasoningEfforts: rawEfforts,
      source: "client_catalog",
      catalogSource: "acp",
      verification: "declared",
      version,
    });
  }
  return models;
}

type PendingRpc = {
  id: number;
  method: string;
  resolve: (value: any) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
  onUpdate?: (update: any) => void;
  sessionId?: string;
};

function extractRpcDetail(error: any): string {
  const parts: string[] = [];
  if (typeof error?.message === "string" && error.message.trim()) {
    parts.push(error.message.trim());
  }
  if (error?.data != null) {
    if (typeof error.data === "string" && error.data.trim()) {
      parts.push(error.data.trim());
    } else if (typeof error.data === "object") {
      try {
        parts.push(JSON.stringify(error.data));
      } catch {}
    }
  }
  return parts
    .join(" | ")
    .replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]")
    .replace(/sk-[a-zA-Z0-9_-]{12,}/g, "sk-[REDACTED]")
    .slice(0, 400);
}

export function classifyPhanthyRpcError(
  method: string,
  error: any,
): { code: string; message: string; reason: string; detail: string } {
  const detail = extractRpcDetail(error);
  const slug =
    method
      .replace(/[^a-z0-9]+/gi, "_")
      .replace(/^_+|_+$/g, "")
      .toLowerCase() || "rpc";
  const errCode =
    typeof error?.code === "number" || typeof error?.code === "string"
      ? String(error.code).replace(/[^a-z0-9_-]/gi, "")
      : "";
  const httpMatch = detail.match(/\b(401|403|408|413|429|500|502|503|504)\b/);
  const httpTag = httpMatch ? `http_${httpMatch[1]}` : "";

  let code = "phanthy_rejected";
  let tag = "";
  let message = `PhanthyWork ACP (${method}) 返回错误：${detail.slice(0, 200) || `code ${errCode || "unknown"}`}`;

  if (/免费用户不支持使用\s*CLI|请升级到付费套餐/i.test(detail)) {
    code = "phanthy_plan_required";
    tag = "plan_required";
    message =
      "PhanthyWork 拒绝本次 CLI 请求，请检查当前账号与所选模型的套餐权限。";
  } else if (errCode === "402" || /\b402\b/.test(detail)) {
    code = "phanthy_payment_required";
    tag = "http_402";
    message = "PhanthyWork 返回 402，请检查当前账号的套餐和可用额度。";
  } else if (
    /\b(401|403)\b|unauthoriz|invalid.?token|login|credential/i.test(detail)
  ) {
    code = "phanthy_auth_rejected";
    tag = httpTag || "auth_rejected";
    message = "PhanthyWork CLI 登录态无效或无权访问该模型，请检查登录状态。";
  } else if (/\b429\b|rate.?limit|too many/i.test(detail)) {
    code = "phanthy_rate_limited";
    tag = httpTag || "rate_limited";
    message = "PhanthyWork 上游限流（429），请稍后重试。";
  } else if (
    /quota|credit|balance|insufficient|limit.?exceeded/i.test(detail)
  ) {
    code = "phanthy_quota_exceeded";
    tag = "quota_exceeded";
    message = "PhanthyWork 可用积分或额度不足。";
  } else if (
    /context.?length|max.?context|too.?long|too.?many.?tokens|\b413\b/i.test(
      detail,
    )
  ) {
    code = "phanthy_context_exceeded";
    tag = httpTag || "context_exceeded";
    message = "请求上下文超过 PhanthyWork 模型上限，请精简对话。";
  } else if (
    /\b(408|500|502|503|504)\b|timeout|timed.?out|econnreset|etimedout|econnrefused|fetch failed|overloaded|upstream|socket|network|bad gateway|service unavailable/i.test(
      detail,
    )
  ) {
    code = "phanthy_service_error";
    tag = httpTag || "upstream_error";
    message = `PhanthyWork 上游服务异常（${httpTag || "连接/超时"}），请稍后重试。`;
  } else if (
    /invalid|param|model|config|not.?found|unsupported/i.test(detail)
  ) {
    tag = "invalid_params";
  }

  const reason = ["phanthy_rpc", slug, errCode, tag || httpTag]
    .filter(Boolean)
    .join("_");
  return { code, message, reason, detail };
}

export class PhanthyAcpRuntime {
  cwd = "";
  version = "unknown";
  private child?: ChildProcess;
  private lines?: Interface;
  private nextId = 0;
  private pending = new Map<number, PendingRpc>();
  private activePrompts = new Map<string, PendingRpc>();
  private closed = false;
  private stopWork?: Promise<void>;

  static async open(signal?: AbortSignal): Promise<PhanthyAcpRuntime> {
    const runtime = new PhanthyAcpRuntime();
    try {
      signal?.throwIfAborted();
      const tools = pclPaths();
      const binPath = tools.pclPath;
      if (!binPath || !tools.openCodePath)
        throw unavailable(
          "请先安装 pcl 和 opencode，并确认 Cortex 能发现两个命令。",
          "phanthy_pcl_missing",
        );
      const spec = phanthySpawnSpec(binPath, "opencode");
      runtime.cwd = await realpath(
        await mkdtemp(join(tmpdir(), "cortex-phanthy-acp-")),
      );
      const xdgDir = join(runtime.cwd, ".cortex-xdg");
      const cfgDir = join(xdgDir, "opencode");
      await mkdir(cfgDir, { recursive: true });
      const denyConfig = JSON.stringify({ permission: "deny" });
      await writeFile(join(cfgDir, "opencode.json"), denyConfig, "utf8");
      signal?.throwIfAborted();

      const env = buildIsolatedHelperEnv({
        NO_PROXY: process.env.NO_PROXY,
        no_proxy: process.env.no_proxy,
        HOME: process.env.HOME,
        LANG: process.env.LANG,
        TMPDIR: process.env.TMPDIR,
        PATH: [
          dirname(process.execPath),
          dirname(tools.openCodePath!),
          dirname(binPath),
          process.env.PATH ?? process.env.Path,
        ].join(delimiter),
        XDG_DATA_HOME: join(runtime.cwd, ".data"),
        XDG_STATE_HOME: join(runtime.cwd, ".state"),
      });
      delete env.Path;
      const child = spawn(spec.exe, spec.args, {
        cwd: runtime.cwd,
        env: {
          ...env,
          XDG_CONFIG_HOME: xdgDir,
        },
        windowsHide: true,
        detached: process.platform !== "win32",
        windowsVerbatimArguments: spec.raw,
        stdio: ["pipe", "pipe", "pipe"],
      });
      runtime.child = child;
      child.stderr.resume();
      const lines = createInterface({ input: child.stdout! });
      runtime.lines = lines;

      const failAll = (err: Error) => {
        for (const entry of runtime.pending.values()) {
          clearTimeout(entry.timer);
          entry.reject(err);
        }
        runtime.pending.clear();
        runtime.activePrompts.clear();
      };

      child.on("error", (err: any) => {
        runtime.closed = true;
        const code =
          typeof err?.code === "string" ? err.code.toLowerCase() : "unknown";
        console.error(`[phanthy-acp] spawn error code=${code}`);
        failAll(
          unavailable("PhanthyWork CLI 启动失败。", `phanthy_spawn_${code}`),
        );
      });
      child.once("exit", (code, sig) => {
        runtime.closed = true;
        const tag = sig ? `sig_${sig}` : `exit_${code ?? "null"}`;
        if (runtime.pending.size > 0) {
          console.error("[phanthy-acp] unexpected exit", tag);
        }
        failAll(unavailable("PhanthyWork CLI 进程已退出。", `phanthy_${tag}`));
      });
      child.stdin?.on("error", () => {
        runtime.closed = true;
        failAll(
          unavailable("PhanthyWork CLI 通信管道中断。", "phanthy_stdin_error"),
        );
      });

      lines.on("line", (line) => {
        let msg: any;
        try {
          msg = JSON.parse(line);
        } catch {
          return;
        }
        if (msg?.jsonrpc !== "2.0" || runtime.closed) return;

        // JSON-RPC response
        if (!msg.method && msg.id != null) {
          const entry = runtime.pending.get(msg.id);
          if (!entry) return;
          runtime.pending.delete(msg.id);
          if (
            entry.sessionId &&
            runtime.activePrompts.get(entry.sessionId)?.id === msg.id
          ) {
            runtime.activePrompts.delete(entry.sessionId);
          }
          clearTimeout(entry.timer);
          if (msg.error) {
            const info = classifyPhanthyRpcError(entry.method, msg.error);
            console.error(
              `[phanthy-acp] rpc error method=${entry.method} code=${msg.error?.code ?? "?"} reason=${info.reason}`,
            );
            entry.reject(
              new BackendError(info.code, info.message, info.reason),
            );
          } else {
            entry.resolve(msg.result);
          }
          return;
        }

        // Server-initiated request (e.g. session/request_permission)
        if (msg.method && msg.id != null) {
          if (msg.method === "session/request_permission") {
            runtime.sendRaw({
              jsonrpc: "2.0",
              id: msg.id,
              result: { outcome: { outcome: "cancelled" } },
            });
            const reqSid =
              typeof msg.params?.sessionId === "string"
                ? msg.params.sessionId
                : undefined;
            const active = reqSid
              ? runtime.activePrompts.get(reqSid)
              : runtime.activePrompts.values().next().value;
            if (active) {
              runtime.pending.delete(active.id);
              if (active.sessionId)
                runtime.activePrompts.delete(active.sessionId);
              clearTimeout(active.timer);
              if (active.sessionId) {
                runtime.sendRaw({
                  jsonrpc: "2.0",
                  method: "session/cancel",
                  params: { sessionId: active.sessionId },
                });
              }
              active.reject(
                new BackendError(
                  "phanthy_rejected",
                  "PhanthyWork 尝试请求本机工具权限，已拒绝并中止。",
                  "phanthy_native_tool_attempt",
                ),
              );
            }
          } else {
            runtime.sendRaw({
              jsonrpc: "2.0",
              id: msg.id,
              error: { code: -32601, message: "Unsupported method" },
            });
          }
          return;
        }

        // Server-initiated notification (session/update)
        if (msg.method === "session/update") {
          const update = msg.params?.update;
          if (!update) return;
          const updSid =
            typeof msg.params?.sessionId === "string"
              ? msg.params.sessionId
              : undefined;
          const active = updSid
            ? runtime.activePrompts.get(updSid)
            : runtime.activePrompts.values().next().value;
          if (active) {
            if (
              update.sessionUpdate === "tool_call" ||
              update.sessionUpdate === "tool_call_update"
            ) {
              runtime.pending.delete(active.id);
              if (active.sessionId)
                runtime.activePrompts.delete(active.sessionId);
              clearTimeout(active.timer);
              if (active.sessionId) {
                runtime.sendRaw({
                  jsonrpc: "2.0",
                  method: "session/cancel",
                  params: { sessionId: active.sessionId },
                });
              }
              active.reject(
                new BackendError(
                  "phanthy_rejected",
                  "PhanthyWork 尝试调用本机内置工具，已拒绝并中止。",
                  "phanthy_native_tool_attempt",
                ),
              );
              return;
            }
            try {
              active.onUpdate?.(update);
            } catch (err) {
              runtime.pending.delete(active.id);
              if (active.sessionId)
                runtime.activePrompts.delete(active.sessionId);
              clearTimeout(active.timer);
              active.reject(
                err instanceof Error ? err : new Error(String(err)),
              );
            }
          }
        }
      });

      const init = await runtime.request(
        "initialize",
        {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: "cortex", version: "0.5.49" },
        },
        signal,
      );
      if (init?.protocolVersion !== 1) {
        throw unavailable("PhanthyWork CLI ACP 协议版本不兼容。");
      }
      if (typeof init?.agentInfo?.version === "string") {
        runtime.version = init.agentInfo.version;
      }
      return runtime;
    } catch (err) {
      await runtime.stop().catch(() => {});
      throw err instanceof BackendError ? err : unavailable();
    }
  }

  private sendRaw(payload: unknown) {
    if (this.closed || !this.child?.stdin?.writable) return;
    try {
      this.child.stdin.write(JSON.stringify(payload) + "\n");
    } catch {}
  }

  request(
    method: string,
    params: any,
    signal?: AbortSignal,
    onUpdate?: (update: any) => void,
    timeoutMs?: number,
  ): Promise<any> {
    if (this.closed || !this.child?.stdin?.writable) {
      return Promise.reject(unavailable());
    }
    if (signal?.aborted) {
      return Promise.reject(signal.reason ?? new Error("Aborted"));
    }
    const id = ++this.nextId;
    const ms = timeoutMs ?? (method === "session/prompt" ? 600_000 : 30_000);
    return new Promise((resolve, reject) => {
      const cleanupAbort = () => {
        signal?.removeEventListener("abort", onAbort);
      };
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        if (
          typeof params?.sessionId === "string" &&
          this.activePrompts.get(params.sessionId)?.id === id
        ) {
          this.activePrompts.delete(params.sessionId);
        }
        cleanupAbort();
        if (method === "session/prompt" && params?.sessionId) {
          this.sendRaw({
            jsonrpc: "2.0",
            method: "session/cancel",
            params: { sessionId: params.sessionId },
          });
        }
        reject(
          new BackendError(
            "upstream_timeout",
            "PhanthyWork ACP 请求超时，未自动重发。",
            "phanthy_rpc_timeout",
          ),
        );
      }, ms);
      timer.unref?.();

      const onAbort = () => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        if (
          typeof params?.sessionId === "string" &&
          this.activePrompts.get(params.sessionId)?.id === id
        ) {
          this.activePrompts.delete(params.sessionId);
        }
        clearTimeout(timer);
        cleanupAbort();
        if (method === "session/prompt" && params?.sessionId) {
          this.sendRaw({
            jsonrpc: "2.0",
            method: "session/cancel",
            params: { sessionId: params.sessionId },
          });
        }
        reject(signal?.reason ?? new Error("Aborted"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });

      const entry: PendingRpc = {
        id,
        method,
        resolve: (val) => {
          cleanupAbort();
          resolve(val);
        },
        reject: (err) => {
          cleanupAbort();
          reject(err);
        },
        timer,
        onUpdate,
        sessionId:
          typeof params?.sessionId === "string" ? params.sessionId : undefined,
      };
      this.pending.set(id, entry);
      if (method === "session/prompt" && entry.sessionId) {
        this.activePrompts.set(entry.sessionId, entry);
      }
      this.sendRaw({ jsonrpc: "2.0", id, method, params });
    });
  }

  async stop(): Promise<void> {
    if (!this.stopWork) {
      this.stopWork = this.stopOnce();
    }
    return this.stopWork;
  }

  private async stopOnce(): Promise<void> {
    this.closed = true;
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(unavailable("PhanthyWork ACP 会话已关闭。"));
    }
    this.pending.clear();
    this.activePrompts.clear();
    try {
      this.lines?.close();
    } catch {}
    const child = this.child;
    if (child) {
      // Keep the Windows launcher alive until taskkill has enumerated its descendants.
      if (process.platform !== "win32") {
        try {
          child.stdin?.end();
        } catch {}
      }
      const pid = child.pid;
      if (pid && child.exitCode === null && child.signalCode === null) {
        if (process.platform === "win32") {
          try {
            await execFileAsync(
              win32.join(
                process.env.SystemRoot || "C:\\Windows",
                "System32",
                "taskkill.exe",
              ),
              ["/PID", String(pid), "/T", "/F"],
              {
                timeout: 4000,
                windowsHide: true,
              },
            );
          } catch {
            try {
              child.kill("SIGKILL");
            } catch {}
          }
        } else {
          try {
            process.kill(-pid, "SIGTERM");
          } catch {}
          await new Promise<void>((resolve) => {
            if (child.exitCode !== null) return resolve();
            const t = setTimeout(() => {
              try {
                process.kill(-pid, "SIGKILL");
              } catch {}
              resolve();
            }, 1500);
            t.unref?.();
            child.once("exit", () => {
              clearTimeout(t);
              resolve();
            });
          });
        }
      }
    }
    if (this.cwd) {
      await rm(this.cwd, {
        recursive: true,
        force: true,
        maxRetries: 6,
        retryDelay: 150,
      }).catch(() => {});
    }
  }
}

export class PhanthyAcpClient {
  private catalog: any[] = [];
  private until = 0;
  private pending?: Promise<any[]>;
  private openRuntime: () => Promise<PhanthyAcpRuntime>;

  constructor(openRuntime = () => PhanthyAcpRuntime.open()) {
    this.openRuntime = openRuntime;
  }

  invalidate() {
    this.until = 0;
    this.catalog = [];
  }

  async models(refresh = false): Promise<any[]> {
    if (this.pending) return this.pending;
    if (!refresh && this.until > Date.now() && this.catalog.length) {
      return this.catalog;
    }
    this.pending = (async () => {
      const runtime = await this.openRuntime();
      try {
        const session = await runtime.request("session/new", {
          cwd: runtime.cwd,
          mcpServers: [],
        });
        const models = phanthyAcpCatalog(session, runtime.version).map(
          ({ wireId, ...model }) => model,
        );
        if (!models.length) {
          throw unavailable(
            "PCL 未返回专属模型，请检查 OpenCode 的启动状态。",
            "phanthy_catalog_unavailable",
          );
        }
        this.catalog = models;
        this.until = Date.now() + 60_000;
        return models;
      } finally {
        await runtime.stop().catch(() => {});
      }
    })();
    try {
      return await this.pending;
    } catch (err) {
      this.until = 0;
      this.catalog = [];
      throw err;
    } finally {
      this.pending = undefined;
    }
  }

  modelLimits(model: string) {
    return this.catalog.find((m) => m.id === model)?.limits ?? null;
  }
}

type CachedPhanthySession = {
  sessionKey?: string;
  acpSessionId: string;
  model: string;
  effort?: string;
  prefixHash: string;
  coreHashes: string[];
  imageHashes: string[];
};

const hashPhanthyImage = (image: any) =>
  hashValue([image?.mimeType ?? "", image?.base64 ?? ""]);

export class PhanthyAcpAdapter {
  readonly id = "phanthy-client" as const;
  readonly supportsImages = true;
  readonly supportsReasoningSummary = true;
  private open: (signal?: AbortSignal) => Promise<PhanthyAcpRuntime>;
  private reuseSessions: boolean;
  private maxSessions: number;
  private sharedRuntime?: PhanthyAcpRuntime;
  private sharedOpenPromise?: Promise<PhanthyAcpRuntime>;
  private sessions: CachedPhanthySession[] = [];

  constructor(
    open?: (signal?: AbortSignal) => Promise<PhanthyAcpRuntime>,
    options: { reuseSessions?: boolean; maxSessions?: number } = {},
  ) {
    this.open =
      open ?? ((signal?: AbortSignal) => PhanthyAcpRuntime.open(signal));
    this.reuseSessions = options.reuseSessions ?? false;
    this.maxSessions = options.maxSessions ?? 32;
  }

  modelLimits(model: string) {
    return null;
  }

  private isPrefixMatch(
    entry: CachedPhanthySession,
    model: string,
    effort: string | undefined,
    prefixHash: string,
    coreHashes: string[],
    imageHashes: string[],
  ) {
    return (
      entry.model === model &&
      entry.effort === effort &&
      entry.prefixHash === prefixHash &&
      entry.coreHashes.length > 0 &&
      isStrictPrefix(entry.coreHashes, coreHashes) &&
      isPrefix(entry.imageHashes, imageHashes)
    );
  }

  private checkoutSession(
    sessionKey: string | undefined,
    canReuse: boolean,
    model: string,
    effort: string | undefined,
    prefixHash: string,
    coreHashes: string[],
    imageHashes: string[],
  ): CachedPhanthySession | undefined {
    if (sessionKey) {
      const idx = this.sessions.findIndex((s) => s.sessionKey === sessionKey);
      if (idx !== -1) {
        const [entry] = this.sessions.splice(idx, 1);
        if (
          canReuse &&
          this.isPrefixMatch(
            entry,
            model,
            effort,
            prefixHash,
            coreHashes,
            imageHashes,
          )
        ) {
          return entry;
        }
        return undefined;
      }
    }
    if (!canReuse || coreHashes.length === 0) return undefined;
    let bestIdx = -1;
    let bestLen = 0;
    for (let i = 0; i < this.sessions.length; i++) {
      const entry = this.sessions[i];
      if (entry.sessionKey !== sessionKey) {
        continue;
      }
      if (
        entry.coreHashes.length > bestLen &&
        this.isPrefixMatch(
          entry,
          model,
          effort,
          prefixHash,
          coreHashes,
          imageHashes,
        )
      ) {
        bestIdx = i;
        bestLen = entry.coreHashes.length;
      }
    }
    if (bestIdx === -1) return undefined;
    const [entry] = this.sessions.splice(bestIdx, 1);
    return entry;
  }

  private parkSession(entry: CachedPhanthySession) {
    if (entry.sessionKey) {
      const idx = this.sessions.findIndex(
        (s) => s.sessionKey === entry.sessionKey,
      );
      if (idx !== -1) this.sessions.splice(idx, 1);
    }
    while (this.sessions.length >= this.maxSessions) {
      this.sessions.shift();
    }
    this.sessions.push(entry);
  }

  private async ensureSharedRuntime(
    signal?: AbortSignal,
  ): Promise<PhanthyAcpRuntime> {
    if (this.sharedRuntime) return this.sharedRuntime;
    if (this.sharedOpenPromise) return this.sharedOpenPromise;
    this.sharedOpenPromise = this.open(signal).then((rt) => {
      this.sharedRuntime = rt;
      return rt;
    });
    try {
      return await this.sharedOpenPromise;
    } finally {
      this.sharedOpenPromise = undefined;
    }
  }

  private async resetSharedRuntime(broken?: PhanthyAcpRuntime) {
    if (broken && this.sharedRuntime && this.sharedRuntime !== broken) return;
    const rt = this.sharedRuntime;
    this.sharedRuntime = undefined;
    this.sessions.splice(0);
    if (rt) await rt.stop().catch(() => {});
  }

  async dispose() {
    await this.resetSharedRuntime();
  }

  private active = 0;
  private retired = false;

  retire() {
    this.retired = true;
    if (!this.active) void this.dispose();
  }

  async complete(
    model: string,
    messages: any[],
    signal?: AbortSignal,
    options: any = {},
  ) {
    if (this.retired)
      throw unavailable("PhanthyWork 引擎已切换，请重新发起请求。");
    this.active++;
    try {
      return await this.run(model, messages, signal, options);
    } finally {
      if (--this.active === 0 && this.retired) await this.dispose();
    }
  }

  private async run(
    model: string,
    messages: any[],
    signal?: AbortSignal,
    options: any = {},
  ) {
    if (options.media?.length) {
      throw new BackendError(
        "unsupported_media",
        "PhanthyWork ACP 暂不支持 PDF/音频/视频二进制附件（图片与文本已支持）。",
        "binary_media_unsupported",
      );
    }
    const controller = new AbortController();
    const linked = signal
      ? AbortSignal.any([signal, controller.signal])
      : controller.signal;
    linked.throwIfAborted();
    const deadline = new GenerationDeadline();
    const watch = setInterval(() => {
      try {
        deadline.check("PhanthyWork");
      } catch (e) {
        controller.abort(e);
      }
    }, 500);
    watch.unref();

    let runtime: PhanthyAcpRuntime | undefined;
    const sessionKey =
      typeof options.execution?.taskId === "string" && options.execution.taskId
        ? options.execution.taskId
        : undefined;
    const effort =
      typeof options.effort === "string" && options.effort.trim()
        ? options.effort.trim()
        : undefined;
    const canReuse = this.reuseSessions && !options.responseProtocol?.repair;
    const coreMessages =
      options.responseProtocol && messages.length >= 2
        ? messages.slice(1, -1)
        : messages;
    const prefixHash = canReuse
      ? hashValue(options.responseProtocol?.prefixInstruction ?? "")
      : "";
    const coreHashes = canReuse ? coreMessages.map(messageHash) : [];
    const imageHashes = canReuse
      ? (options.images ?? []).map(hashPhanthyImage)
      : [];
    let matched: CachedPhanthySession | undefined;
    let activeAcpSessionId: string | undefined;
    let succeededCleanly = false;

    try {
      runtime = this.reuseSessions
        ? await this.ensureSharedRuntime(linked)
        : await this.open(linked);
      options.onStage?.("client_ready_ms");

      matched = this.reuseSessions
        ? this.checkoutSession(
            sessionKey,
            canReuse,
            model,
            effort,
            prefixHash,
            coreHashes,
            imageHashes,
          )
        : undefined;

      if (matched) {
        activeAcpSessionId = matched.acpSessionId;
      } else {
        const initSession = async (rt: PhanthyAcpRuntime) => {
          const session = await rt.request(
            "session/new",
            { cwd: rt.cwd, mcpServers: [] },
            linked,
          );
          const catalog = phanthyAcpCatalog(session, rt.version);
          const selected = catalog.find((m: any) => m.id === model);
          if (!selected) {
            throw new BackendError(
              "model_unavailable",
              "所选模型不在当前 PhanthyWork CLI 账号目录中。",
              "phanthy_model_unavailable",
            );
          }
          const wireId = selected.wireId;
          const configured = await rt.request(
            "session/set_config_option",
            { sessionId: session.sessionId, configId: "model", value: wireId },
            linked,
          );
          const currentModel = configured?.configOptions?.find(
            (c: any) => c.id === "model",
          )?.currentValue;
          if (currentModel !== wireId) {
            throw new BackendError(
              "model_mismatch",
              "PhanthyWork 未确认请求的模型，已停止调用。",
            );
          }
          if (effort) {
            const effortOpt = (
              configured?.configOptions ??
              session?.configOptions ??
              []
            ).find((c: any) => c.id === "effort");
            const allowedEfforts = Array.isArray(effortOpt?.options)
              ? effortOpt.options.map((o: any) => o?.value)
              : [];
            if (allowedEfforts.includes(effort)) {
              await rt.request(
                "session/set_config_option",
                {
                  sessionId: session.sessionId,
                  configId: "effort",
                  value: effort,
                },
                linked,
              );
            }
          }
          return session.sessionId as string;
        };
        try {
          activeAcpSessionId = await initSession(runtime);
        } catch (err) {
          if (
            !this.reuseSessions ||
            linked.aborted ||
            !(err instanceof BackendError) ||
            err.code === "model_unavailable" ||
            err.code === "model_mismatch" ||
            err.code === "phanthy_plan_required" ||
            err.code === "phanthy_payment_required" ||
            err.code === "phanthy_auth_rejected"
          ) {
            throw err;
          }
          // Shared runtime may have become stale; rebuild once before any prompt is sent.
          await this.resetSharedRuntime(runtime);
          runtime = await this.ensureSharedRuntime(linked);
          activeAcpSessionId = await initSession(runtime);
        }
      }
      options.onStage?.("model_ready_ms");

      const promptMessages = matched
        ? coreMessages.slice(matched.coreHashes.length)
        : messages;
      const turnImages = matched
        ? (options.images ?? []).slice(matched.imageHashes.length)
        : (options.images ?? []);
      const prompt = [
        {
          type: "text",
          text: formatModelPrompt(
            promptMessages,
            "",
            options.responseProtocol,
            Boolean(matched),
          ),
        },
        ...turnImages.map((image: any) => ({
          type: "image",
          data: image.base64,
          mimeType: image.mimeType,
        })),
      ];
      options.onInputStats?.({
        images_received: options.images?.length ?? 0,
        images_forwarded: turnImages.length,
        serialized_prompt_bytes: Buffer.byteLength(JSON.stringify(prompt)),
      });

      let content = "";
      let reasoning = "";
      let contentBytes = 0;
      let reasoningBytes = 0;

      const result = await runtime.request(
        "session/prompt",
        { sessionId: activeAcpSessionId, prompt },
        linked,
        (update) => {
          if (
            update.sessionUpdate === "agent_message_chunk" ||
            update.sessionUpdate === "agent_thought_chunk"
          ) {
            const block = update.content;
            if (block?.type !== "text" || typeof block.text !== "string")
              return;
            if (update.sessionUpdate === "agent_message_chunk") {
              contentBytes += Buffer.byteLength(block.text);
              if (contentBytes > resourceLimits.outputBytes) {
                throw new BackendError(
                  "upstream_too_large",
                  "PhanthyWork 正文超过本机内存保护上限。",
                );
              }
              content += block.text;
              deadline.progress("body", block.text.length);
              options.onStage?.("first_body_ms");
              options.onDelta?.(block.text);
            } else {
              reasoningBytes += Buffer.byteLength(block.text);
              if (reasoningBytes > resourceLimits.summaryBytes) {
                throw new BackendError(
                  "upstream_too_large",
                  "PhanthyWork 思考摘要超过本机内存保护上限。",
                );
              }
              deadline.progress("summary", block.text.length);
              if (options.reasoningSummary !== "none") {
                reasoning += block.text;
                options.onStage?.("first_summary_ms");
                options.onReasoning?.(block.text);
              }
            }
          }
        },
      );

      if (result?.stopReason !== "end_turn") {
        throw new BackendError(
          "phanthy_incomplete",
          "PhanthyWork 未完整结束回答，未自动重发。",
          "phanthy_incomplete_response",
        );
      }
      if (!content.trim()) {
        throw new BackendError(
          "phanthy_empty_response",
          "PhanthyWork 未返回正文。",
        );
      }
      const usage = phanthyAcpUsage(result?.usage);
      if (usage) options.onUsage?.(usage);
      options.onInputStats?.(deadline.diagnostics());
      succeededCleanly = true;
      return { content, reasoning, usage };
    } catch (e) {
      if (
        this.reuseSessions &&
        !linked.aborted &&
        (!(e instanceof BackendError) ||
          e.code === "phanthy_unavailable" ||
          e.reason === "phanthy_connection_failed" ||
          e.reason === "phanthy_native_tool_attempt")
      ) {
        await this.resetSharedRuntime(runtime);
      }
      if (linked.aborted) throw linked.reason;
      if (e instanceof BackendError) throw e;
      throw unavailable();
    } finally {
      clearInterval(watch);
      if (this.reuseSessions) {
        if (
          succeededCleanly &&
          canReuse &&
          activeAcpSessionId &&
          coreHashes.length > 0 &&
          runtime &&
          runtime === this.sharedRuntime
        ) {
          this.parkSession({
            sessionKey,
            acpSessionId: activeAcpSessionId,
            model,
            effort,
            prefixHash,
            coreHashes,
            imageHashes,
          });
        }
      } else if (runtime) {
        await runtime.stop().catch(() => {});
      }
    }
  }
}
