import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  CortexError,
  type EffortMode,
  type ModelDescriptor,
} from "@cortex/contracts";
import { getPlatformAdapter } from "@cortex/platform";
import { autoMapCellsFromWords } from "@cortex/protocol";
import type { CodeBuddyRegion } from "./cloud.ts";

const execFileAsync = promisify(execFile);

const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const EXCLUDED_MODEL_IDS = new Set([
  "auto",
  "max-model",
  "default-model",
  "fast-model",
  "balanced-model",
  "primary-model",
  "deep-model",
]);
const SAFE_MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,179}$/;

export interface DiscoveredCodeBuddyCli {
  cli: string;
  version: string;
}

const cliDiscoverCache = new Map<
  string,
  { value: DiscoveredCodeBuddyCli | null; expiresAt: number }
>();

export async function discoverCodeBuddyCli(
  overridePath?: string,
): Promise<DiscoveredCodeBuddyCli | null> {
  const cacheKey = `${overridePath?.trim() || ""}::${process.env.CORTEX_CODEBUDDY_CLI?.trim() || ""}`;
  const cached = cliDiscoverCache.get(cacheKey);
  if (cached && cached.value && Date.now() < cached.expiresAt) {
    return cached.value;
  }

  const pf = getPlatformAdapter();
  const candidates = pf.apps.workbuddy.getCliCandidates(overridePath);

  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    let version = "cli";
    try {
      const inv = pf.cli.resolveCommandInvocation(candidate, ["--version"]);
      const { stdout } = await execFileAsync(inv.command, inv.args, {
        timeout: 5_000,
        maxBuffer: 8192,
        windowsHide: inv.windowsHide,
        ...(inv.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      });
      const m = stdout.trim().match(/\d+\.\d+[^\s]*/);
      if (m) version = m[0];
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if (code === "ENOENT" || code === "EACCES") continue;
    }
    const found = { cli: candidate, version };
    cliDiscoverCache.set(cacheKey, { value: found, expiresAt: Date.now() + 5 * 60_000 });
    return found;
  }
  cliDiscoverCache.delete(cacheKey);
  return null;
}

export interface CodeBuddyAcpLike {
  readonly cwd: string;
  readonly version: string;
  readonly cliAccountName: string | null;
  isAlive?(): boolean;
  forceTerminateSync?(): void;
  request(
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    onUpdate?: (update: Record<string, unknown>) => void,
    timeoutMs?: number,
  ): Promise<Record<string, unknown>>;
  stop(): Promise<void>;
}

const DEFAULT_WORKBUDDY_INTL_OVERLAY: Record<string, unknown> = {
  productName: "WorkBuddy",
  endpoint: "https://www.workbuddy.ai",
  officialEndpoints: [
    "https://copilot.tencent.com",
    "https://staging-copilot.tencent.com",
    "https://www.workbuddy.ai",
    "https://staging-codebuddy.tencent.com",
  ],
  authentication: {
    id: "Tencent-Cloud.coding-copilot",
    type: "cli-external-link",
    label: "TencentCloud",
    attributes: {
      usernameHeader: "X-User-Id",
      usernameEncode: "URLEncode",
      tokenHeader: "Authorization",
      tokenType: "bearerToken",
      startChatAfterCompleted: true,
      prefixPath: "/plugin",
      internalDomain: [
        "copilot.tencent.com",
        "staging-copilot.tencent.com",
        "www.codebuddy.cn",
        "staging.codebuddy.cn",
        "www.workbuddy.cn",
        "staging.workbuddy.cn",
      ],
      externalDomain: ["www.workbuddy.ai", "staging-codebuddy.tencent.com"],
    },
  },
};

function writeOverlayFileAtomic(outDir: string, outPath: string, patched: string): string {
  if (existsSync(outPath)) {
    try {
      if (readFileSync(outPath, "utf8") === patched) {
        return outPath;
      }
    } catch {
      // rewrite below
    }
  }
  mkdirSync(outDir, { recursive: true });
  const tmpPath = `${outPath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmpPath, patched, "utf8");
  getPlatformAdapter().fs.replaceFileAtomicSync(tmpPath, outPath, patched);
  return outPath;
}

export function ensureCodeBuddyIntlProductConfig(
  cliPath: string,
  outDir: string = path.join(os.homedir(), ".codebuddy-intl"),
): string | null {
  const outPath = path.join(outDir, "product-intl.json");
  const candidates = getPlatformAdapter().apps.workbuddy.getProductJsonCandidates(cliPath);
  const patchDomain = (val: unknown): unknown =>
    JSON.parse(JSON.stringify(val).replace(/www\.codebuddy\.ai/g, "www.workbuddy.ai"));

  for (const cand of candidates) {
    if (!existsSync(cand)) continue;
    try {
      const raw = readFileSync(cand, "utf8");
      if (!raw.includes("codebuddy.ai") && !raw.includes("workbuddy.ai")) continue;
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      // Minimal brand/domain overlay ONLY — omit static models & agents so ENV priority
      // never overrides the live cloud catalog fetched from www.workbuddy.ai/v3/config.
      const overlay: Record<string, unknown> = { productName: "WorkBuddy" };
      for (const key of ["endpoint", "officialEndpoints", "authentication", "config", "links"]) {
        if (parsed[key] !== undefined) {
          overlay[key] = patchDomain(parsed[key]);
        }
      }
      return writeOverlayFileAtomic(outDir, outPath, `${JSON.stringify(overlay, null, 2)}\n`);
    } catch {
      // try next
    }
  }
  // Always emit a clean domain-only overlay even when product.json cannot be located via wrapper shims.
  return writeOverlayFileAtomic(
    outDir,
    outPath,
    `${JSON.stringify(DEFAULT_WORKBUDDY_INTL_OVERLAY, null, 2)}\n`,
  );
}

function spawnCodeBuddyServe(
  cli: string,
  password: string,
  cwd: string,
  signal?: AbortSignal,
  extraEnv: Record<string, string> = {},
): Promise<{ child: ChildProcess; origin: string }> {
  return new Promise((resolve, reject) => {
    const args = [
      "--serve",
      "--host",
      "127.0.0.1",
      "--port",
      "0",
      "--auth",
      "password",
      "--no-session-persistence",
      "--tools",
      "",
      "--strict-mcp-config",
      "--mcp-config",
      '{"mcpServers":{}}',
      "--setting-sources",
      "",
      "--settings",
      '{"disableAllHooks":true}',
      "--system-prompt",
      "Continue the supplied conversation as a model. Local tools are disabled. Functions described in the conversation belong to the external client; output their requested text protocol without executing them.",
    ];
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CODEBUDDY_GATEWAY_AUTH: "password",
      CODEBUDDY_GATEWAY_PASSWORD: password,
      CODEBUDDY_GATEWAY_DISABLE_API_DOCS: "1",
      DISABLE_TELEMETRY: "1",
      DISABLE_AUTOUPDATER: "1",
      CODEBUDDY_DISABLE_CRON: "1",
      CODEBUDDY_DISABLE_AUTO_MEMORY: "1",
      CODEBUDDY_DISABLE_SYSTEM_REMINDER_MD: "1",
      CODEBUDDY_CODE_DISABLE_SESSION_SUMMARY: "1",
      CODEBUDDY_DISABLE_IDE: "1",
      ...extraEnv,
    };
    if (signal?.aborted) {
      reject(
        signal.reason instanceof Error
          ? signal.reason
          : new CortexError("cancelled", "请求已取消", { httpStatus: 499 }),
      );
      return;
    }
    const inv = getPlatformAdapter().cli.resolveCommandInvocation(cli, args);
    const child = spawn(inv.command, inv.args, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: inv.windowsHide,
      ...(inv.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });

    let settled = false;
    let lineBufOut = "";
    let lineBufErr = "";
    let timer: ReturnType<typeof setTimeout> | null = null;

    const tryMatchLine = (line: string) => {
      const m = /https?:\/\/127\.0\.0\.1:(\d+)(?![0-9])/.exec(line);
      if (m) {
        const port = Number(m[1]);
        if (port > 0 && port <= 65535) {
          finish(null, { child, origin: `http://127.0.0.1:${port}` });
        }
      }
    };
    const feedChunk = (isOut: boolean, chunk: Buffer) => {
      const text = chunk.toString("utf8");
      if (isOut) lineBufOut += text;
      else lineBufErr += text;
      const buf = isOut ? lineBufOut : lineBufErr;
      const parts = buf.split(/\r?\n/);
      const tail = parts.pop() ?? "";
      if (isOut) lineBufOut = tail;
      else lineBufErr = tail;
      for (const line of parts) tryMatchLine(line);
      if (tail.includes("127.0.0.1:") && /https?:\/\/127\.0\.0\.1:\d+[/\s]/.test(tail)) {
        tryMatchLine(tail);
      }
    };
    const onStdout = (chunk: Buffer) => feedChunk(true, chunk);
    const onStderr = (chunk: Buffer) => feedChunk(false, chunk);
    const onStdoutEnd = () => {
      if (lineBufOut) tryMatchLine(lineBufOut);
    };
    const onStderrEnd = () => {
      if (lineBufErr) tryMatchLine(lineBufErr);
    };
    const onAbort = () => {
      finish(
        signal?.reason instanceof Error
          ? signal.reason
          : new CortexError("cancelled", "请求已取消", { httpStatus: 499 }),
      );
    };
    const finish = (err: Error | null, val?: { child: ChildProcess; origin: string }) => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      signal?.removeEventListener("abort", onAbort);
      child.stdout?.off("data", onStdout);
      child.stdout?.off("end", onStdoutEnd);
      child.stderr?.off("data", onStderr);
      child.stderr?.off("end", onStderrEnd);
      if (err) {
        try {
          if (child.pid) getPlatformAdapter().process.killProcessTree(child.pid, "SIGKILL");
          else child.kill("SIGKILL");
        } catch {
          // ignore
        }
        reject(err);
      } else {
        resolve(val!);
      }
    };

    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => {
      finish(
        new CortexError("timeout", "CodeBuddy CLI 启动超时，请检查本机 codebuddy 命令和登录状态", {
          httpStatus: 504,
        }),
      );
    }, 25_000);
    timer.unref?.();

    child.stdout?.on("data", onStdout);
    child.stdout?.once("end", onStdoutEnd);
    child.stderr?.on("data", onStderr);
    child.stderr?.once("end", onStderrEnd);
    child.once("error", () => {
      finish(
        new CortexError("channel_unavailable", "无法启动 codebuddy CLI", {
          httpStatus: 503,
        }),
      );
    });
    child.once("exit", () => {
      if (!settled) {
        finish(
          new CortexError("channel_unavailable", "CodeBuddy CLI 启动异常退出，请检查安装和登录状态", {
            httpStatus: 503,
          }),
        );
      }
    });
  });
}

function mapAcpRpcError(err: Record<string, unknown>): CortexError {
  const errData = (err.data && typeof err.data === "object"
    ? err.data
    : {}) as Record<string, unknown>;
  const dataCode = errData.code;
  const detailText = `${typeof err.message === "string" ? err.message : ""} ${
    typeof errData.message === "string" ? errData.message : ""
  }`.trim();

  if (dataCode === 11158) {
    return new CortexError(
      "upstream_error",
      "当前账号类型暂不支持该模型（可能需要 Pro 订阅）",
      { httpStatus: 403 },
    );
  }
  if (
    dataCode === "ACP_CONNECTION_NOT_FOUND" ||
    /connection\s+not\s+found/i.test(detailText)
  ) {
    return new CortexError("upstream_error", "WorkBuddy ACP 连接已失效", {
      httpStatus: 409,
      retryable: true,
    });
  }
  if (/session[\s_-]*(?:not\s*found|invalid|unknown|expired|closed|busy)|already\s+running/i.test(detailText)) {
    return new CortexError("upstream_error", "WorkBuddy 会话已失效或正忙", {
      httpStatus: 409,
      retryable: true,
    });
  }
  if (/context[\s_-]*length|token[\s_-]*limit|too\s+long|maximum\s+context|exceed\w*\s+context|prompt\s+too\s+large/i.test(detailText)) {
    return new CortexError("context_length_exceeded", "请求上下文超过 WorkBuddy 模型上限", {
      httpStatus: 400,
    });
  }
  if (/quota|credit|insufficient|balance|limit\s+exceeded|rate\s+limit|\b429\b/i.test(detailText)) {
    return new CortexError("rate_limited", "WorkBuddy 额度不足或触发限流", {
      httpStatus: 429,
      retryable: true,
    });
  }
  if (/unauth|auth(?:entication|orization)?[\s_-]*(?:fail|error|invalid|expired)|login\s+required|token\s+expired|\b401\b|\b403\b/i.test(detailText)) {
    return new CortexError("auth_required", "CodeBuddy CLI 登录态已失效，请重新登录", {
      httpStatus: 401,
    });
  }
  return new CortexError(
    "upstream_error",
    detailText ? `WorkBuddy ACP 错误: ${detailText.slice(0, 200)}` : "WorkBuddy ACP 未完成请求",
    { httpStatus: 502 },
  );
}

function abortErrorOf(linked: AbortSignal, timeoutSignal: AbortSignal): unknown {
  if (timeoutSignal.aborted && timeoutSignal.reason instanceof CortexError) {
    return timeoutSignal.reason;
  }
  return linked.reason instanceof Error
    ? linked.reason
    : new CortexError("cancelled", "请求已取消", { httpStatus: 499 });
}

export async function readChunkWithAbort(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  linked: AbortSignal,
  timeoutSignal: AbortSignal,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (linked.aborted) {
    void reader.cancel().catch(() => {});
    throw abortErrorOf(linked, timeoutSignal);
  }
  let onAbort: (() => void) | null = null;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      // Reject BEFORE cancelling reader because Web Streams resolve pending read() with { done: true } on cancel().
      reject(abortErrorOf(linked, timeoutSignal));
      void reader.cancel().catch(() => {});
    };
    linked.addEventListener("abort", onAbort, { once: true });
  });
  try {
    const result = await Promise.race([reader.read(), abortPromise]);
    if (linked.aborted) {
      throw abortErrorOf(linked, timeoutSignal);
    }
    return result;
  } finally {
    if (onAbort) linked.removeEventListener("abort", onAbort);
  }
}

export class CodeBuddyAcpRuntime implements CodeBuddyAcpLike {
  readonly cwd: string;
  readonly version: string;
  readonly cliAccountName: string | null;
  private readonly child: ChildProcess;
  private readonly origin: string;
  private readonly password: string;
  private readonly fetchImpl: typeof fetch;
  private readonly connectionHeaders: Record<string, string>;
  private nextId = 0;
  private closed = false;
  private stopPromise: Promise<void> | null = null;

  private constructor(init: {
    child: ChildProcess;
    origin: string;
    cwd: string;
    version: string;
    password: string;
    fetchImpl: typeof fetch;
    connectionHeaders: Record<string, string>;
    cliAccountName: string | null;
  }) {
    this.child = init.child;
    this.origin = init.origin;
    this.cwd = init.cwd;
    this.version = init.version;
    this.password = init.password;
    this.fetchImpl = init.fetchImpl;
    this.connectionHeaders = init.connectionHeaders;
    this.cliAccountName = init.cliAccountName;
  }

  private headers(): Record<string, string> {
    return {
      authorization: `Bearer ${this.password}`,
      "X-CodeBuddy-Request": "1",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...this.connectionHeaders,
    };
  }

  private isDead(): boolean {
    return this.closed || this.child.exitCode !== null || this.child.signalCode !== null;
  }

  isAlive(): boolean {
    return !this.isDead();
  }

  static async open(opts?: {
    region?: CodeBuddyRegion;
    cliPath?: string;
    fetchImpl?: typeof fetch;
    signal?: AbortSignal;
  }): Promise<CodeBuddyAcpRuntime> {
    const found = await discoverCodeBuddyCli(opts?.cliPath);
    if (!found) {
      throw new CortexError(
        "channel_unavailable",
        "未检测到本机 codebuddy CLI，请先安装 @tencent-ai/codebuddy-code",
        { httpStatus: 503 },
      );
    }
    const region = opts?.region ?? "cn";
    const extraEnv: Record<string, string> = {};
    if (region === "intl") {
      const intlDir = path.join(os.homedir(), ".codebuddy-intl");
      mkdirSync(intlDir, { recursive: true });
      extraEnv.CODEBUDDY_CONFIG_DIR = intlDir;
      extraEnv.CODEBUDDY_AUTH_FILE_PATH = path.join(intlDir, "auth.info");
      extraEnv.CODEBUDDY_INTERNET_ENVIRONMENT = "external";
      extraEnv.CLIENT_INFO_PRODUCT_NAME = "WorkBuddy";
      const prodPath = ensureCodeBuddyIntlProductConfig(found.cli, intlDir);
      if (prodPath) extraEnv.ACC_PRODUCT_CONFIG_PATH = prodPath;
    }

    const fetchImpl = opts?.fetchImpl ?? fetch;
    const tmpPrefix = region === "intl" ? "cortex-codebuddy-intl-" : "cortex-codebuddy-cli-";
    const rawTmp = mkdtempSync(path.join(os.tmpdir(), tmpPrefix));
    const cwd = realpathSync(rawTmp);
    const password = randomBytes(32).toString("base64url");

    let child: ChildProcess | null = null;
    try {
      const started = await spawnCodeBuddyServe(found.cli, password, cwd, opts?.signal, extraEnv);
      child = started.child;
      const baseHeaders = {
        authorization: `Bearer ${password}`,
        "X-CodeBuddy-Request": "1",
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      };
      const reqJson = async (urlPath: string, method: "GET" | "POST") => {
        const res = await fetchImpl(`${started.origin}${urlPath}`, {
          method,
          headers: baseHeaders,
          redirect: "error",
          credentials: "omit",
          signal: opts?.signal
            ? AbortSignal.any([opts.signal, AbortSignal.timeout(15_000)])
            : AbortSignal.timeout(15_000),
        });
        if (!res.ok) {
          throw new CortexError("channel_unavailable", `CodeBuddy CLI HTTP ${res.status}`, {
            httpStatus: 503,
          });
        }
        return (await res.json()) as Record<string, unknown>;
      };

      const health = await reqJson("/api/v1/health", "GET");
      const hData = health.data as { status?: string } | undefined;
      if (hData?.status !== "ok") {
        throw new CortexError("channel_unavailable", "CodeBuddy CLI 健康检查失败", {
          httpStatus: 503,
        });
      }

      let cliAccountName: string | null = null;
      const authStatus = await reqJson("/api/v1/auth/account/status", "GET").catch(() => null);
      const aData = (authStatus?.data && typeof authStatus.data === "object"
        ? authStatus.data
        : null) as Record<string, unknown> | null;
      if (aData && aData.authenticated === false) {
        throw new CortexError(
          "auth_required",
          "CodeBuddy CLI 尚未登录，请先在终端运行 codebuddy 完成登录",
          { httpStatus: 401 },
        );
      }
      if (aData) {
        const acc = (aData.account && typeof aData.account === "object"
          ? aData.account
          : aData) as Record<string, unknown>;
        const nameCandidate = [acc.nickname, acc.displayName, acc.username, acc.name, acc.email].find(
          (v): v is string => typeof v === "string" && v.trim().length > 0,
        );
        if (nameCandidate) cliAccountName = nameCandidate.trim();
      }

      const con = await reqJson("/api/v1/acp/connect", "POST");
      const connectionId = typeof con.connectionId === "string" ? con.connectionId : "";
      const sessionToken = typeof con.sessionToken === "string" ? con.sessionToken : "";
      if (!connectionId || !sessionToken) {
        throw new CortexError("channel_unavailable", "CodeBuddy CLI ACP 握手缺少连接凭据", {
          httpStatus: 503,
          retryable: true,
        });
      }

      const runtime = new CodeBuddyAcpRuntime({
        child,
        origin: started.origin,
        cwd,
        version: found.version,
        password,
        fetchImpl,
        connectionHeaders: {
          "acp-connection-id": connectionId,
          "acp-session-token": sessionToken,
        },
        cliAccountName,
      });

      await runtime.request(
        "initialize",
        {
          protocolVersion: 1,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
          clientInfo: { name: "cortex", version: "2.0.0" },
        },
        opts?.signal,
        undefined,
        20_000,
      );
      return runtime;
    } catch (err) {
      if (child && child.exitCode === null && child.signalCode === null) {
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 500);
          t.unref?.();
          child!.once("close", () => {
            clearTimeout(t);
            resolve();
          });
          try {
            if (child!.pid) getPlatformAdapter().process.killProcessTree(child!.pid, "SIGKILL");
            else child!.kill("SIGKILL");
          } catch {
            clearTimeout(t);
            resolve();
          }
        });
      }
      try {
        rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        // ignore
      }
      throw err;
    }
  }

  async request(
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    onUpdate?: (update: Record<string, unknown>) => void,
    timeoutMs?: number,
  ): Promise<Record<string, unknown>> {
    if (this.isDead()) {
      this.closed = true;
      throw new CortexError("channel_unavailable", "CodeBuddy CLI 进程已退出", {
        httpStatus: 503,
        retryable: true,
      });
    }
    const id = ++this.nextId;
    const controller = new AbortController();
    const linked = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const timer = setTimeout(() => {
      controller.abort(
        new CortexError("timeout", "WorkBuddy ACP 请求超时", { httpStatus: 504 }),
      );
    }, timeoutMs ?? (method === "session/prompt" ? 300_000 : 30_000));
    timer.unref?.();

    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      let res: Response;
      try {
        res = await this.fetchImpl(`${this.origin}/api/v1/acp`, {
          method: "POST",
          headers: this.headers(),
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
          redirect: "error",
          credentials: "omit",
          signal: linked,
        });
      } catch (err) {
        if (controller.signal.aborted && controller.signal.reason instanceof CortexError) {
          throw controller.signal.reason;
        }
        if (this.isDead()) {
          this.closed = true;
          throw new CortexError("channel_unavailable", "CodeBuddy CLI 进程已退出", {
            httpStatus: 503,
            retryable: true,
          });
        }
        throw err;
      }
      if (!res.ok || !res.headers.get("content-type")?.includes("text/event-stream")) {
        const snippet = (await res.text().catch(() => "")).slice(0, 1024);
        if (
          res.status === 404 ||
          /ACP_CONNECTION_NOT_FOUND|connection\s+not\s+found/i.test(snippet)
        ) {
          throw new CortexError("upstream_error", "WorkBuddy ACP 连接已失效", {
            httpStatus: 409,
            retryable: true,
          });
        }
        throw new CortexError("upstream_error", `WorkBuddy ACP 返回 HTTP ${res.status}`, {
          httpStatus: res.status === 401 ? 401 : 502,
        });
      }
      reader = res.body?.getReader();
      if (!reader) {
        throw new CortexError("channel_unavailable", "WorkBuddy ACP 无响应流", { httpStatus: 502 });
      }

      const decoder = new TextDecoder("utf-8", { fatal: false });
      let buffer = "";
      let bytes = 0;
      while (true) {
        const item = await readChunkWithAbort(reader, linked, controller.signal);
        if (item.done) break;
        bytes += item.value.byteLength;
        if (bytes > MAX_RESPONSE_BYTES) {
          throw new CortexError("upstream_error", "WorkBuddy 响应超过内存保护上限", {
            httpStatus: 502,
          });
        }
        buffer += decoder.decode(item.value, { stream: true });
        let frame: RegExpExecArray | null;
        while ((frame = /\r?\n\r?\n/.exec(buffer))) {
          const raw = buffer.slice(0, frame.index);
          buffer = buffer.slice(frame.index + frame[0].length);
          const data = raw
            .split(/\r?\n/)
            .filter((l) => l.startsWith("data:"))
            .map((l) => l.slice(5).trimStart())
            .join("\n");
          if (!data) continue;
          let message: Record<string, unknown>;
          try {
            message = JSON.parse(data) as Record<string, unknown>;
          } catch {
            throw new CortexError("upstream_error", "WorkBuddy ACP 返回无效 JSON 帧", {
              httpStatus: 502,
            });
          }
          if (message.method && message.id !== undefined) {
            throw new CortexError(
              "upstream_error",
              "WorkBuddy 请求了本机工具或权限，已中止本轮",
              { httpStatus: 502 },
            );
          }
          if (message.id === id && !message.method) {
            if (message.error && typeof message.error === "object") {
              throw mapAcpRpcError(message.error as Record<string, unknown>);
            }
            return (message.result && typeof message.result === "object"
              ? message.result
              : {}) as Record<string, unknown>;
          }
          if (message.method === "session/update") {
            const p = (message.params && typeof message.params === "object"
              ? message.params
              : {}) as Record<string, unknown>;
            if (p.sessionId !== params.sessionId) continue;
            const update = (p.update && typeof p.update === "object"
              ? p.update
              : null) as Record<string, unknown> | null;
            if (!update || typeof update.sessionUpdate !== "string") continue;
            if (
              update.sessionUpdate === "tool_call" ||
              update.sessionUpdate === "tool_call_update"
            ) {
              throw new CortexError(
                "upstream_error",
                "WorkBuddy 原生工具事件已拦截，本轮已中止",
                { httpStatus: 502 },
              );
            }
            onUpdate?.(update);
          }
        }
      }
      if (this.isDead()) {
        this.closed = true;
        throw new CortexError("channel_unavailable", "CodeBuddy CLI 进程已退出", {
          httpStatus: 503,
          retryable: true,
        });
      }
      throw new CortexError("upstream_error", "WorkBuddy ACP 响应流提前结束", {
        httpStatus: 502,
      });
    } finally {
      clearTimeout(timer);
      void reader?.cancel().catch(() => {});
    }
  }

  forceTerminateSync(): void {
    this.closed = true;
    try {
      if (this.child.exitCode === null && this.child.signalCode === null) {
        if (this.child.pid) {
          getPlatformAdapter().process.killProcessTree(this.child.pid, "SIGKILL");
        } else {
          this.child.kill("SIGKILL");
        }
      }
    } catch {
      // ignore
    }
    try {
      rmSync(this.cwd, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }

  stop(): Promise<void> {
    if (!this.stopPromise) {
      this.stopPromise = this.stopOnce();
    }
    return this.stopPromise;
  }

  private async stopOnce(): Promise<void> {
    const wasDead = this.isDead();
    this.closed = true;
    if (!wasDead) {
      await this.fetchImpl(`${this.origin}/api/v1/acp`, {
        method: "DELETE",
        headers: {
          authorization: `Bearer ${this.password}`,
          "X-CodeBuddy-Request": "1",
          ...this.connectionHeaders,
        },
        redirect: "error",
        credentials: "omit",
        signal: AbortSignal.timeout(2_000),
      }).catch(() => {});
    }
    try {
      if (this.child.exitCode === null && this.child.signalCode === null) {
        const exited = new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            if (this.child.exitCode === null && this.child.signalCode === null) {
              if (this.child.pid) {
                getPlatformAdapter().process.killProcessTree(this.child.pid, "SIGKILL");
              } else {
                try {
                  this.child.kill("SIGKILL");
                } catch {
                  // ignore
                }
              }
            }
            resolve();
          }, 3_000);
          timer.unref?.();
          this.child.once("exit", () => {
            clearTimeout(timer);
            resolve();
          });
        });
        if (this.child.pid) {
          getPlatformAdapter().process.killProcessTree(this.child.pid, "SIGTERM");
        } else {
          this.child.kill("SIGTERM");
        }
        await exited;
      }
    } catch {
      // ignore
    }
    try {
      rmSync(this.cwd, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

export function parseCodeBuddyAcpCatalog(
  sessionResult: Record<string, unknown>,
  backendId: string,
): ModelDescriptor[] {
  const modelsObj = (sessionResult.models && typeof sessionResult.models === "object"
    ? sessionResult.models
    : {}) as Record<string, unknown>;
  const available = Array.isArray(modelsObj.availableModels) ? modelsObj.availableModels : [];
  const seen = new Set<string>();
  const out: ModelDescriptor[] = [];

  for (const item of available) {
    if (!item || typeof item !== "object") continue;
    const m = item as Record<string, unknown>;
    const id = typeof m.modelId === "string" ? m.modelId.trim() : "";
    if (
      !id ||
      seen.has(id) ||
      EXCLUDED_MODEL_IDS.has(id) ||
      id.startsWith("custom-") ||
      !SAFE_MODEL_ID_RE.test(id)
    ) {
      continue;
    }
    seen.add(id);
    const meta = (m._meta && typeof m._meta === "object" ? m._meta : {}) as Record<string, unknown>;
    const ctxRaw = Number(meta.maxInputTokens);
    const contextTokens = Number.isSafeInteger(ctxRaw) && ctxRaw > 0 ? ctxRaw : null;
    const outRaw = Number(meta.maxOutputTokens);
    const maxOutputTokens =
      Number.isSafeInteger(outRaw) && outRaw > 0 ? outRaw : contextTokens ? 65536 : null;
    const isReasoning = meta.supportsReasoning === true;
    const rawEfforts = Array.isArray(meta.effortOptions) ? meta.effortOptions : [];
    const seenWords = new Set<string>();
    const nativeWords: string[] = [];
    for (const opt of rawEfforts) {
      const val =
        opt && typeof opt === "object" && typeof (opt as { value?: unknown }).value === "string"
          ? (opt as { value: string }).value.trim()
          : "";
      if (val && val.length <= 32 && !seenWords.has(val)) {
        seenWords.add(val);
        nativeWords.push(val);
      }
    }
    const mode: EffortMode = nativeWords.length > 0 ? "mapped" : isReasoning ? "fixed" : "none";
    const rawCredits =
      typeof meta.credits === "string"
        ? meta.credits
        : typeof m.description === "string"
          ? m.description
          : "";
    const creditsMatch = /x\s*(\d+(?:\.\d+)?)/i.exec(rawCredits);
    let creditBadge: string | undefined;
    if (creditsMatch) {
      const rate = Number(creditsMatch[1]);
      if (Number.isFinite(rate)) {
        creditBadge = rate === 0 ? "免费" : `x${creditsMatch[1]}`;
      }
    }
    const isPaidVariant = /-paid$/i.test(id);

    out.push({
      id,
      backendId,
      context: {
        contextTokens,
        maxOutputTokens,
        source: contextTokens ? "catalog" : "unknown",
      },
      toolsHttp: false,
      ...(isPaidVariant
        ? {
            paidOnly: true,
            paidLabel: "付费",
            paidHint: "WorkBuddy 付费积分版模型",
          }
        : {}),
      ...(creditBadge ? { creditBadge } : {}),
      effort: {
        mode,
        nativeWords,
        cells: autoMapCellsFromWords(nativeWords, mode),
      },
      source: "catalog",
    });
  }
  return out;
}
