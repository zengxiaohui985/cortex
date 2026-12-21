import { spawn } from "node:child_process";
import { delimiter, dirname, win32 } from "node:path";
import { pclPaths, type PhanthyEngine } from "../core/phanthy-codeo.ts";
import { buildIsolatedHelperEnv } from "../core/platform.ts";
import { BackendError } from "./error.ts";
import {
  CodexAdapter,
  CodexRpc,
  CodexSharedServer,
  readCodexModels,
} from "./codex.ts";
import {
  PhanthyAcpAdapter,
  PhanthyAcpClient,
  phanthySpawnSpec,
  classifyPhanthyRpcError,
} from "./phanthy-acp.ts";

function mapError(error: unknown) {
  const { code, reason, message } = classifyPhanthyRpcError("codex", {
    data: error,
  });
  if (
    [
      "phanthy_plan_required",
      "phanthy_payment_required",
      "phanthy_auth_rejected",
    ].includes(code)
  )
    return new BackendError(code, message, reason);
}

function createClient() {
  const { pclPath, codexPath } = pclPaths();
  if (!pclPath || !codexPath)
    throw new BackendError(
      "phanthy_unavailable",
      "请安装 PCL 和 Codex CLI。",
      "phanthy_pcl_missing",
    );
  const spec = phanthySpawnSpec(pclPath, "codex");
  const env = buildIsolatedHelperEnv({
    HOME: process.env.HOME,
    LANG: process.env.LANG,
    TMPDIR: process.env.TMPDIR,
    NO_PROXY: process.env.NO_PROXY,
    no_proxy: process.env.no_proxy,
    PATH: [
      dirname(process.execPath),
      dirname(codexPath),
      dirname(pclPath),
      process.env.PATH ?? process.env.Path,
    ].join(delimiter),
  });
  delete env.Path;
  return new CodexRpc(spawn, undefined, {
    command: spec.exe,
    args: spec.args,
    raw: spec.raw,
    env,
    mapError,
    terminateTree(pid, signal) {
      if (process.platform !== "win32") return void process.kill(-pid, signal);
      const killer = spawn(
        win32.join(
          process.env.SystemRoot || "C:\\Windows",
          "System32",
          "taskkill.exe",
        ),
        ["/PID", String(pid), "/T", "/F"],
        { windowsHide: true, stdio: "ignore", timeout: 3500 },
      );
      killer.once("error", () => {
        try {
          process.kill(pid, signal);
        } catch {}
      });
    },
  });
}

export class PhanthyCodex {
  readonly id = "phanthy-client";
  readonly supportsImages = true;
  readonly supportsReasoningSummary = true;
  private server: CodexSharedServer;
  private delegate: CodexAdapter;
  private active = 0;
  private retired = false;
  private snapshot?: {
    client: CodexRpc;
    until: number;
    models: Promise<any[]>;
  };

  constructor(factory = createClient) {
    this.server = new CodexSharedServer({ factory });
    this.delegate = new CodexAdapter(undefined, {
      server: this.server,
      reuseThreads: true,
      provider: "phanthy_launcher",
      mapError,
    });
  }
  invalidate() {
    this.snapshot = undefined;
  }
  retire() {
    this.retired = true;
    this.invalidate();
    if (!this.active) void this.server.dispose();
  }
  private async run<T>(fn: () => Promise<T>) {
    if (this.retired)
      throw new BackendError("phanthy_unavailable", "PhanthyWork 引擎已切换。");
    this.active++;
    try {
      return await fn();
    } finally {
      if (--this.active === 0 && this.retired) await this.server.dispose();
    }
  }
  private async catalog(refresh: boolean) {
    const client = await this.server.ensureClient();
    const snapshot = this.snapshot;
    if (
      snapshot?.client === client &&
      (!refresh || snapshot.until === Infinity) &&
      snapshot.until > Date.now()
    )
      return snapshot.models;
    const models = readCodexModels(client, false).then((rows) => {
      const result = rows
        .filter(
          (row) =>
            typeof row.id === "string" && /^[a-zA-Z0-9_.-]+$/.test(row.id),
        )
        .map((row) => ({
          ...row,
          id: "phanthy/" + row.id,
          catalogSource: "pcl-codex",
          supportsReasoningSummary: true,
        }));
      if (!result.length)
        throw new BackendError(
          "phanthy_unavailable",
          "PCL 未返回 Codex 模型。",
          "phanthy_catalog_unavailable",
        );
      return result;
    });
    const next = { client, until: Infinity, models };
    this.snapshot = next;
    try {
      const result = await models;
      next.until = Date.now() + 60000;
      return result;
    } catch (err) {
      if (this.snapshot === next) this.invalidate();
      throw err;
    }
  }
  models(refresh = false) {
    return this.run(() => this.catalog(refresh));
  }
  complete(
    model: string,
    messages: any[],
    signal?: AbortSignal,
    options: any = {},
  ) {
    return this.run(async () => {
      signal?.throwIfAborted();
      if (!(await this.catalog(false)).some((row) => row.id === model))
        throw new BackendError(
          "model_unavailable",
          "模型不在 PCL 的 Codex 目录中。",
          "phanthy_model_unavailable",
        );
      const result = await this.delegate.complete(
        model.slice("phanthy/".length),
        messages,
        signal,
        {
          ...options,
          onUsage: (usage: any) =>
            options.onUsage?.({ ...usage, source: "phanthy-client" }),
        },
      );
      return {
        ...result,
        usage: result.usage
          ? { ...result.usage, source: "phanthy-client" }
          : null,
      };
    });
  }
  async dispose() {
    this.invalidate();
    await this.server.dispose();
  }
}

export function createPhanthyBackend(engine: PhanthyEngine = "codex") {
  if (engine === "opencode")
    return {
      engine,
      client: new PhanthyAcpClient(),
      adapter: new PhanthyAcpAdapter(undefined, { reuseSessions: true }),
    };
  const codex = new PhanthyCodex();
  return { engine, client: codex, adapter: codex };
}

export async function inspectPhanthy(refresh = false) {
  const backend = createPhanthyBackend();
  try {
    return { models: await backend.client.models(refresh) };
  } finally {
    await backend.adapter.dispose();
  }
}
