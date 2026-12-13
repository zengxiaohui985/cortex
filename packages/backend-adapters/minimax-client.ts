import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { StringDecoder } from "node:string_decoder";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { locateClients } from "../core/locator.ts";
import { resourceLimits } from "../core/resource-limits.ts";
import { BackendError } from "./error.ts";
import { verifyMiniMaxPackage } from "./minimax-runtime.mjs";
const exec = promisify(execFile);
export type MiniMaxSnapshot = {
  ok: boolean;
  version: string;
  loginRequired: boolean;
  checkedAt: string;
  quotaState: string | null;
  credits: {
    total: number | string;
    purchased?: number | string;
    free?: number | string;
  } | null;
  models: {
    id: string;
    name: string;
    enabled: boolean;
    inputModalities: string[];
    reasoningEfforts: any[];
    contextLimit: number | null;
    maxOutputTokens: number | null;
  }[];
};
let proxyCache: { until: number; value: Record<string, string> } | undefined;
/** Use current environment first, then the actual macOS system proxy. No fixed port or URL rewriting. */
export async function miniMaxEnvironment(
  source = process.env,
): Promise<NodeJS.ProcessEnv> {
  const keys = [
    "HOME",
    "USERPROFILE",
    "PATH",
    "Path",
    "TMPDIR",
    "TMP",
    "TEMP",
    "LANG",
    "LC_ALL",
    "TERM",
    "SYSTEMROOT",
    "SystemRoot",
    "APPDATA",
    "LOCALAPPDATA",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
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
    "MINIMAX_DATA_DIR",
    "MAVIS_REGION",
    "MAVIS_BUILD_ENV",
  ];
  const env = Object.fromEntries(
    keys.filter((k) => source[k] !== undefined).map((k) => [k, source[k]]),
  );
  if (source.CORTEX_MINIMAX_DATA_DIR)
    env.MINIMAX_DATA_DIR = source.CORTEX_MINIMAX_DATA_DIR;
  if (source.CORTEX_MINIMAX_REGION) {
    if (!["en", "cn"].includes(source.CORTEX_MINIMAX_REGION))
      throw new BackendError(
        "invalid_config",
        "CORTEX_MINIMAX_REGION 必须是 en 或 cn。",
      );
    env.MAVIS_REGION = source.CORTEX_MINIMAX_REGION;
  }
  if (
    !env.HTTP_PROXY &&
    !env.HTTPS_PROXY &&
    !env.http_proxy &&
    !env.https_proxy &&
    process.platform === "darwin"
  ) {
    if (!proxyCache || proxyCache.until <= Date.now()) {
      const value: Record<string, string> = {};
      try {
        const { stdout } = await exec("/usr/sbin/scutil", ["--proxy"], {
          timeout: 2000,
          maxBuffer: 16384,
        });
        const field = (key: string) =>
          stdout.match(new RegExp(`^\\s*${key}\\s*:\\s*(\\S+)`, "m"))?.[1];
        for (const scheme of ["HTTP", "HTTPS"]) {
          const host = field(`${scheme}Proxy`),
            port = Number(field(`${scheme}Port`));
          if (
            field(`${scheme}Enable`) === "1" &&
            host &&
            /^[A-Za-z0-9.:-]+$/.test(host) &&
            Number.isInteger(port) &&
            port > 0 &&
            port <= 65535
          ) {
            const safeHost =
              host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
            value[`${scheme}_PROXY`] = `http://${safeHost}:${port}`;
          }
        }
      } catch {
        /* CLI will report its own connection failure; do not invent a proxy. */
      }
      proxyCache = { until: Date.now() + 5000, value };
    }
    Object.assign(env, proxyCache.value);
  }
  if (process.allowedNodeEnvironmentFlags.has("--use-env-proxy"))
    env.NODE_USE_ENV_PROXY = "1";
  return { ...env, MCODE_DISABLE_TELEMETRY: "1", DO_NOT_TRACK: "1" };
}
export function miniMaxError(value: unknown): BackendError {
  if (value instanceof BackendError) return value;
  const text =
    typeof value === "string"
      ? value
      : value instanceof Error
        ? value.message
        : JSON.stringify(value ?? {});
  if (
    /401|not.authenticated|login.required|sign.in|invalid.access.token/i.test(
      text,
    )
  )
    return new BackendError(
      "minimax_login_required",
      "MiniMax Code 尚未登录或登录已失效，请运行 mcode 登录后重试。",
    );
  if (/429|rate.limit|too.many.requests/i.test(text))
    return new BackendError(
      "rate_limited",
      "MiniMax 官方正在限流，请稍后再试。",
    );
  if (
    /402|quota.exceed|insufficient.credit|credit.*exhaust|usage.limit/i.test(
      text,
    )
  )
    return new BackendError(
      "quota_exceeded",
      "MiniMax 官方额度不足，请检查账号积分或套餐。",
    );
  return new BackendError(
    "minimax_unavailable",
    "MiniMax CLI 未能完成请求，请检查登录、网络和 CLI 版本。",
    "minimax_process_failed",
  );
}
type ProcessOptions = {
  command: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  input?: string;
  signal?: AbortSignal;
  onEvent: (event: any) => void;
};
/** Settle only after close: an aborted child must relinquish execution before its lease is released. */
export function runMiniMaxProcess(options: ProcessOptions): Promise<void> {
  options.signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(options.command, options.args, {
      cwd: options.cwd,
      env: options.env,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const decoder = new StringDecoder("utf8");
    let buffer = "",
      stderr = "",
      received = 0,
      failure: unknown;
    let killTimer: NodeJS.Timeout | undefined;
    const stop = (error: unknown) => {
      failure ??= error;
      child.kill("SIGTERM");
      killTimer ??= setTimeout(() => child.kill("SIGKILL"), 5000);
      killTimer.unref();
    };
    const abort = () =>
      stop(
        options.signal?.reason ??
          new BackendError("cancelled", "Request cancelled"),
      );
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) abort();
    const line = (value: string) => {
      if (!value.trim() || failure) return;
      try {
        options.onEvent(JSON.parse(value));
      } catch (error) {
        stop(
          error instanceof SyntaxError
            ? new BackendError(
                "invalid_upstream_response",
                "MiniMax CLI 返回了无效的 JSON 事件。",
              )
            : error,
        );
      }
    };
    child.stdout.on("data", (data) => {
      if (failure) return;
      received += data.length;
      if (received > resourceLimits.upstreamBytes)
        return stop(
          new BackendError(
            "upstream_too_large",
            "MiniMax CLI 事件流超过本机内存保护上限。",
          ),
        );
      buffer += decoder.write(data);
      let at;
      while ((at = buffer.indexOf("\n")) >= 0 && !failure) {
        line(buffer.slice(0, at));
        buffer = buffer.slice(at + 1);
      }
    });
    child.stderr.on("data", (data) => {
      stderr = (stderr + data.toString("utf8")).slice(-16384);
    });
    child.stdin.on("error", (error) => {
      if ((error as NodeJS.ErrnoException).code !== "EPIPE")
        stop(miniMaxError(error));
    });
    child.on("error", (error) => {
      failure ??= miniMaxError(error);
    });
    child.on("close", (code) => {
      options.signal?.removeEventListener("abort", abort);
      clearTimeout(killTimer);
      buffer += decoder.end();
      if (!failure && buffer.trim()) line(buffer);
      // line() may have installed a kill timer after the child already closed.
      clearTimeout(killTimer);
      if (failure) reject(failure);
      else if (code !== 0) reject(miniMaxError(stderr));
      else resolve();
    });
    child.stdin.end(options.input ?? "");
  });
}
async function locateMiniMaxArtifact() {
  const location = locateClients(
    {},
    { rootDir: fileURLToPath(new URL("../../", import.meta.url)) },
  ).find((c) => c.id === "minimax-client");
  if (!location?.found || !location.path)
    throw new BackendError(
      "client_not_found",
      "未检测到 MiniMax CLI。请自行安装官方 CLI 并登录，然后重新扫描；Cortex 不会自动安装。",
    );
  try {
    return await verifyMiniMaxPackage(location.path);
  } catch {
    throw new BackendError(
      "minimax_unavailable",
      "MiniMax CLI 的程序身份或所需模块接口不可用，请检查安装；Cortex 不限制客户端版本，也不会自动安装、更新或降级。",
    );
  }
}
export async function verifyMiniMaxBinary() {
  return (await locateMiniMaxArtifact()).version;
}
export class MiniMaxClient {
  private cached?: {
    until: number;
    staleUntil: number;
    value: MiniMaxSnapshot;
  };
  private pending?: Promise<MiniMaxSnapshot>;
  private workspace?: Promise<string>;
  private running = new Set<{
    controller: AbortController;
    done: Promise<unknown>;
  }>();
  private async context() {
    const artifact = await locateMiniMaxArtifact();
    this.workspace ??= mkdtemp(join(tmpdir(), "cortex-minimax-"));
    return {
      artifact,
      cwd: await this.workspace,
      env: await miniMaxEnvironment(),
    };
  }
  private async owned<T>(
    signal: AbortSignal | undefined,
    work: (s: AbortSignal) => Promise<T>,
  ) {
    const controller = new AbortController();
    const linked = signal
      ? AbortSignal.any([controller.signal, signal])
      : controller.signal;
    const done = Promise.resolve().then(() => {
      linked.throwIfAborted();
      return work(linked);
    });
    const active = { controller, done };
    this.running.add(active);
    try {
      return await done;
    } finally {
      this.running.delete(active);
    }
  }
  async inspect(refresh = false): Promise<MiniMaxSnapshot> {
    const now = Date.now();
    if (!refresh && this.cached) {
      if (this.cached.until > now) return this.cached.value;
      if (!this.cached.value.loginRequired && this.cached.staleUntil > now) {
        if (!this.pending) void this.inspect(true).catch(() => {});
        return this.cached.value;
      }
    }
    if (this.pending) return this.pending;
    const pending = this.owned(AbortSignal.timeout(30000), async (signal) => {
      const ctx = await this.context();
      let value: MiniMaxSnapshot | undefined;
      await runMiniMaxProcess({
        command: process.execPath,
        args: [
          fileURLToPath(
            new URL("./minimax-inspect-helper.mjs", import.meta.url),
          ),
          ctx.artifact.cli,
        ],
        ...ctx,
        signal,
        onEvent: (event) => {
          if (value) throw new Error("duplicate snapshot");
          value = event;
        },
      });
      if (!value?.ok || !Array.isArray(value.models))
        throw new BackendError(
          "minimax_unavailable",
          "暂时无法读取 MiniMax 官方账号信息，请检查登录与网络。",
        );
      const doneAt = Date.now();
      this.cached = {
        until: doneAt + 60_000,
        staleUntil: doneAt + 15 * 60_000,
        value,
      };
      return value;
    });
    this.pending = pending;
    try {
      return await pending;
    } finally {
      this.pending = undefined;
    }
  }
  invalidate() {
    this.cached = undefined;
  }
  async models(refresh = false) {
    const snapshot = await this.inspect(refresh);
    if (snapshot.loginRequired)
      throw new BackendError(
        "minimax_login_required",
        "请先登录 MiniMax Code CLI。",
      );
    return snapshot.models
      .filter((m) => m.enabled)
      .map((m) => ({ ...m, limits: this.modelLimits(m.id) }));
  }
  modelLimits(model: string) {
    const m = this.cached?.value.models.find((m) => m.id === model);
    return m?.contextLimit && m.maxOutputTokens
      ? {
          limit: { context: m.contextLimit, output: m.maxOutputTokens },
          publishedContext: m.contextLimit,
          publishedSource: "https://github.com/MiniMax-AI/minimax-code",
          runtimeSource: "MiniMax CLI 0.8.2 runtime.adapter.listModels",
          verifiedAt: this.cached!.value.checkedAt,
        }
      : null;
  }
  async run(
    model: string,
    prompt: string,
    sessionId: string | undefined,
    onEvent: (event: any) => void,
    signal?: AbortSignal,
    effort?: string,
  ) {
    return this.owned(signal, async (linked) => {
      const ctx = await this.context();
      linked.throwIfAborted();
      const args = [
        ctx.artifact.cli,
        "exec",
        "--output-format",
        "stream-json",
        "--input",
        "-",
        "--input-format",
        "json",
        "--model",
        `minimax/${model}`,
        ...(effort ? ["--effort", effort] : []),
        ...(sessionId ? ["--session", sessionId] : ["--mode", "lightweight"]),
      ];
      let result: any;
      await runMiniMaxProcess({
        command: process.execPath,
        args,
        ...ctx,
        signal: linked,
        input: JSON.stringify({ prompt }) + "\n",
        onEvent: (event) => {
          if (event?.schemaVersion !== 1 || typeof event.type !== "string")
            throw new BackendError(
              "invalid_upstream_response",
              "MiniMax CLI 事件协议不兼容。",
            );
          if (result)
            throw new BackendError(
              "invalid_upstream_response",
              "MiniMax CLI 在完成后继续返回事件。",
            );
          onEvent(event);
          if (event.type === "exec.completed") result = event.result;
        },
      });
      if (result?.status !== "succeeded") {
        const error = miniMaxError(result?.error);
        if (error.code === "minimax_unavailable")
          error.code = "minimax_turn_failed";
        throw error;
      }
      if (
        result.model?.providerId !== "minimax" ||
        result.model?.modelId !== model ||
        result.modelReplacement
      )
        throw new BackendError(
          "model_unavailable",
          "MiniMax 官方实际返回模型与所选模型不同，本轮未复用会话。",
          "minimax_model_replaced",
        );
      if (
        typeof result.sessionId !== "string" ||
        !/^[A-Za-z0-9_-]{1,180}$/.test(result.sessionId) ||
        (sessionId && result.sessionId !== sessionId)
      )
        throw new BackendError(
          "invalid_upstream_response",
          "MiniMax 返回的会话与请求不一致。",
        );
      return result;
    });
  }
  async dispose() {
    const running = [...this.running];
    for (const r of running)
      r.controller.abort(new BackendError("cancelled", "Cortex stopping"));
    await Promise.allSettled(running.map((r) => r.done));
    const workspace = this.workspace;
    this.workspace = undefined;
    if (workspace) await rm(await workspace, { recursive: true, force: true });
    this.cached = undefined;
  }
}
export const miniMaxClient = new MiniMaxClient();
export const miniMaxModels = (refresh = false) => miniMaxClient.models(refresh);
export const inspectMiniMax = (refresh = false) =>
  miniMaxClient.inspect(refresh);
