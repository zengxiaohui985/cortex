import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { createConnection, type Socket } from "node:net";
import {
  mkdir,
  readFile,
  readdir,
  stat,
  mkdtemp,
  rm,
  realpath,
  writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomUUID, randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { BackendError } from "./error.ts";
import { resourceLimits } from "../core/resource-limits.ts";
import { locateClients } from "../core/locator.ts";
import {
  WorkBuddyBootstrapHost,
  workBuddyBootstrapEnabled,
} from "./workbuddy-bootstrap.ts";
const exec = promisify(execFile);
const unavailable = () =>
  new BackendError(
    "workbuddy_unavailable",
    "请启动并登录 WorkBuddy 官方客户端。",
    "workbuddy_runtime_unavailable",
  );
export const workBuddyDormantMessage =
  "WorkBuddy 已打开，但 Cortex 所需的后台模型服务尚未就绪。当前版本尚未支持自动初始化；可以浏览模型目录，暂不能调用。";
const dormant = () =>
  new BackendError(
    "workbuddy_runtime_dormant",
    workBuddyDormantMessage,
    "workbuddy_runtime_dormant",
  );
const appProcessPattern =
  /^(\d+)\s+(\d+)\s+(\d+)\s+(\/Applications\/(?:WorkBuddy\.app|\.WorkBuddy\.app\.installing\.[A-Za-z0-9.]+)\/Contents)\/MacOS\/Electron$/;
/** Only process names/PIDs/UIDs, never argv or environment. */
export function workBuddyDesktopCandidates(output: string, owner: number) {
  const rows = output.split("\n").flatMap((line) => {
    const m = line.trim().match(appProcessPattern);
    return m && Number(m[1]) === owner
      ? [{ pid: Number(m[2]), parent: Number(m[3]), app: m[4] }]
      : [];
  });
  const ids = new Set(rows.map((row) => row.pid));
  const roots = rows.filter((row) => !ids.has(row.parent));
  return roots;
}
export function workBuddyDesktopProcess(output: string, owner: number) {
  const roots = workBuddyDesktopCandidates(output, owner);
  return roots.length === 1 ? roots[0] : null;
}
async function resolveWorkBuddyProductPath(
  config: string,
  version: string,
): Promise<string> {
  const direct = join(config, "cache", "acc-product-config-v3.json");
  try {
    const info = await stat(direct);
    if (info.isFile()) return direct;
  } catch {}
  // WorkBuddy 5.12+ (including Windows) may store product snapshots under
  // product-snapshots/ or cache/conversation-product-spill/.
  const dirs = [
    join(config, "cache"),
    join(config, "product-snapshots"),
    join(config, "cache", "conversation-product-spill"),
  ];
  const candidates: { file: string; mtimeMs: number }[] = [];
  for (const dir of dirs) {
    try {
      for (const name of await readdir(dir)) {
        if (!/^acc-product-config-v3.*\.json$/i.test(name)) continue;
        const file = join(dir, name);
        try {
          const info = await stat(file);
          if (info.isFile() && info.size <= resourceLimits.upstreamBytes) {
            candidates.push({ file, mtimeMs: info.mtimeMs });
          }
        } catch {}
      }
    } catch {}
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const cand of candidates.slice(0, 20)) {
    try {
      const parsed = JSON.parse(await readFile(cand.file, "utf8"));
      validateWorkBuddyProduct(parsed, version);
      return cand.file;
    } catch {}
  }
  return direct;
}
async function discoverWorkBuddyDesktopWin32() {
  let probe: any = null;
  let port = "";
  for (const p of ["18488", "18489", "18490"]) {
    try {
      const response = await fetch(`http://127.0.0.1:${p}/workbuddy/probe`, {
        redirect: "error",
        credentials: "omit",
        signal: AbortSignal.timeout(2000),
      });
      const data = await response.json();
      if (
        response.ok &&
        data?.ok === true &&
        data.app === "workbuddy-desktop" &&
        typeof data.version === "string" &&
        data.version.trim()
      ) {
        probe = data;
        port = p;
        break;
      }
    } catch {}
  }
  if (!probe) throw unavailable();
  const version = probe.version.trim();
  const located = locateClients().find((c) => c.id === "workbuddy-client");
  const rawCandidates = [
    located?.path,
    process.env.CORTEX_WORKBUDDY_APP,
    join(
      process.env.ProgramFiles || "C:\\Program Files",
      "WorkBuddy",
      "versions",
      version,
    ),
    join(
      process.env.LOCALAPPDATA || "",
      "Programs",
      "WorkBuddy",
      "versions",
      version,
    ),
    join(process.env.LOCALAPPDATA || "", "WorkBuddy", "versions", version),
  ].filter((x): x is string => Boolean(x && x.trim()));
  let app = "";
  for (const raw of rawCandidates) {
    const base = /\.exe$/i.test(raw) ? dirname(raw) : raw;
    try {
      const exe = join(base, "WorkBuddy-app.exe");
      const cli = join(
        base,
        "resources",
        "app.asar.unpacked",
        "cli",
        "bin",
        "codebuddy",
      );
      if ((await stat(exe)).isFile() && (await stat(cli)).isFile()) {
        app = base;
        break;
      }
    } catch {}
  }
  if (!app) throw unavailable();
  const config = join(homedir(), ".workbuddy");
  const product = await resolveWorkBuddyProductPath(config, version);
  return { pid: 0, parent: 0, app, port, version, config, product };
}
export async function discoverWorkBuddyDesktop() {
  try {
    if (process.platform === "win32")
      return await discoverWorkBuddyDesktopWin32();
    if (process.platform !== "darwin") throw unavailable();
    const { stdout } = await exec(
      "/bin/ps",
      ["-axo", "uid=,pid=,ppid=,comm="],
      { timeout: 3000, maxBuffer: 1024 * 1024 },
    );
    // Our independent Electron helpers have the same executable name. The
    // official desktop is the process that owns its documented probe listener.
    const candidates = await Promise.all(
      workBuddyDesktopCandidates(stdout, process.getuid!()).map(
        async (candidate) => {
          try {
            const { stdout: listeners } = await exec(
              "/usr/sbin/lsof",
              [
                "-nP",
                "-a",
                "-p",
                String(candidate.pid),
                "-iTCP",
                "-sTCP:LISTEN",
                "-Fn",
              ],
              { timeout: 3000, maxBuffer: 65536 },
            );
            const port = listeners.match(
              /^n127\.0\.0\.1:(18488|18489|18490)$/m,
            )?.[1];
            return port ? { ...candidate, port } : null;
          } catch {
            return null;
          }
        },
      ),
    );
    const desktops = candidates.filter((candidate) => candidate !== null);
    if (desktops.length !== 1) throw unavailable();
    const desktop = desktops[0];
    const { stdout: bundle } = await exec(
      "/usr/bin/plutil",
      [
        "-extract",
        "CFBundleIdentifier",
        "raw",
        "-o",
        "-",
        join(desktop.app, "Info.plist"),
      ],
      { timeout: 3000, maxBuffer: 8192 },
    );
    if (bundle.trim() !== "com.tencent.workbuddy.mac") throw unavailable();
    const { stdout: version } = await exec(
      "/usr/bin/plutil",
      [
        "-extract",
        "CFBundleShortVersionString",
        "raw",
        "-o",
        "-",
        join(desktop.app, "Info.plist"),
      ],
      { timeout: 3000, maxBuffer: 8192 },
    );
    const response = await fetch(
      `http://127.0.0.1:${desktop.port}/workbuddy/probe`,
      {
        redirect: "error",
        credentials: "omit",
        signal: AbortSignal.timeout(2000),
      },
    );
    const probe = await response.json();
    if (
      !response.ok ||
      probe?.ok !== true ||
      probe.app !== "workbuddy-desktop" ||
      probe.version !== version.trim()
    )
      throw unavailable();
    const config = join(homedir(), ".workbuddy");
    const product = await resolveWorkBuddyProductPath(config, version.trim());
    return {
      ...desktop,
      version: version.trim(),
      config,
      product,
    };
  } catch {
    throw unavailable();
  }
}
async function readWorkBuddyProduct(endpoint: {
  product: string;
  version: string;
}) {
  const info = await stat(endpoint.product);
  if (
    !info.isFile() ||
    (process.platform !== "win32" && info.uid !== process.getuid!()) ||
    info.size > resourceLimits.upstreamBytes
  )
    throw unavailable();
  const product = JSON.parse(await readFile(endpoint.product, "utf8"));
  validateWorkBuddyProduct(product, endpoint.version);
  return product;
}
export type WorkBuddyEndpoint = {
  app: string;
  version: string;
  cli: string;
  product: string;
  socket?: string;
  config: string;
  sidecarPid?: number;
};
/** Metadata only: no environment inspection, Token files or decryption material. */
export async function discoverWorkBuddy(): Promise<WorkBuddyEndpoint> {
  try {
    if (process.platform === "win32") {
      if (workBuddyBootstrapEnabled())
        return await discoverWorkBuddyForExecution();
      await discoverWorkBuddyDesktopWin32();
      throw dormant();
    }
    if (process.platform !== "darwin") throw unavailable();
    const config = join(homedir(), ".workbuddy");
    const hash = (s: string, n: number) =>
      createHash("sha1").update(s).digest("hex").slice(0, n);
    const dir = join(
      tmpdir(),
      "wb-" + hash(String(process.getuid!()), 6),
      hash(config, 12),
    );
    const owner = process.getuid!();
    const regPath = join(dir, "sidecar.pid");
    try {
      if (
        (await stat(dir)).uid !== owner ||
        (await stat(regPath)).uid !== owner
      )
        throw unavailable();
    } catch (error: any) {
      if (error?.code === "ENOENT") {
        await discoverWorkBuddyDesktop();
        throw dormant();
      }
      throw error;
    }
    const registry = JSON.parse(await readFile(regPath, "utf8"));
    if (
      registry.version !== 6 ||
      !Number.isSafeInteger(registry.pid) ||
      registry.pid < 1 ||
      !/^[a-f0-9]{8}$/.test(registry.controlPipeUuid)
    )
      throw unavailable();
    const { stdout } = await exec(
      "/bin/ps",
      ["-p", String(registry.pid), "-o", "uid=,comm="],
      { timeout: 3000, maxBuffer: 8192 },
    );
    const match = stdout
      .trim()
      .match(
        /^(\d+)\s+(\/Applications\/(?:WorkBuddy\.app|\.WorkBuddy\.app\.installing\.[A-Za-z0-9.]+)\/Contents)\/MacOS\/Electron$/,
      );
    if (!match || Number(match[1]) !== owner) throw unavailable();
    const app = match[2];
    const { stdout: bundle } = await exec(
      "/usr/bin/plutil",
      [
        "-extract",
        "CFBundleIdentifier",
        "raw",
        "-o",
        "-",
        join(app, "Info.plist"),
      ],
      { timeout: 3000, maxBuffer: 8192 },
    );
    if (bundle.trim() !== "com.tencent.workbuddy.mac") throw unavailable();
    const { stdout: ver } = await exec(
      "/usr/bin/plutil",
      [
        "-extract",
        "CFBundleShortVersionString",
        "raw",
        "-o",
        "-",
        join(app, "Info.plist"),
      ],
      { timeout: 3000, maxBuffer: 8192 },
    );
    const socket = join(dir, "sidecar-" + registry.controlPipeUuid + ".sock");
    const socketStat = await stat(socket);
    if (!socketStat.isSocket() || socketStat.uid !== owner) throw unavailable();
    const { stdout: sockets } = await exec(
      "/usr/sbin/lsof",
      ["-nP", "-a", "-p", String(registry.pid), "-U", "-Fn"],
      { timeout: 3000, maxBuffer: 65536 },
    );
    if (!sockets.split("\n").includes("n" + socket)) throw unavailable();
    const cli = join(app, "Resources/app.asar.unpacked/cli/bin/codebuddy");
    const product = await resolveWorkBuddyProductPath(config, ver.trim());
    await stat(cli);
    await readWorkBuddyProduct({ product, version: ver.trim() });
    return {
      app,
      version: ver.trim(),
      cli,
      product,
      socket,
      config,
      sidecarPid: registry.pid,
    };
  } catch (error) {
    if (error instanceof BackendError) throw error;
    throw unavailable();
  }
}
export async function discoverWorkBuddyForExecution(): Promise<WorkBuddyEndpoint> {
  if (!workBuddyBootstrapEnabled()) return discoverWorkBuddy();
  const desktop = await discoverWorkBuddyDesktop();
  await readWorkBuddyProduct(desktop);
  return {
    app: desktop.app,
    version: desktop.version,
    config: desktop.config,
    product: desktop.product,
    cli: join(
      desktop.app,
      process.platform === "win32"
        ? "resources/app.asar.unpacked/cli/bin/codebuddy"
        : "Resources/app.asar.unpacked/cli/bin/codebuddy",
    ),
  };
}
export function validateWorkBuddyProduct(value: any, version: string) {
  if (
    value?.productName !== "WorkBuddy" ||
    value.genieVersion !== version ||
    !Array.isArray(value.models) ||
    !value.models.length ||
    !value.agents?.some(
      (agent: any) =>
        agent.name === "cli" &&
        Array.isArray(agent.models) &&
        agent.models.length > 0,
    )
  )
    throw new BackendError(
      "workbuddy_catalog_unavailable",
      "WorkBuddy 当前桌面模型配置尚未就绪，请在官方客户端刷新模型列表。",
      "workbuddy_desktop_catalog_unavailable",
    );
}
export class WorkBuddySidecar {
  private socket: Socket;
  private next = 0;
  private buffer = "";
  private pending = new Map<
    number,
    {
      resolve: (v: any) => void;
      reject: (e: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  constructor(path: string) {
    this.socket = createConnection(path);
    this.socket.on("error", () => this.fail());
    this.socket.on("close", () => this.fail());
    this.socket.on("data", (chunk) => {
      this.buffer += chunk.toString("utf8");
      if (Buffer.byteLength(this.buffer) > resourceLimits.upstreamBytes) {
        this.fail();
        this.close();
        return;
      }
      let i: number;
      while ((i = this.buffer.indexOf("\n")) >= 0) {
        const raw = this.buffer.slice(0, i);
        this.buffer = this.buffer.slice(i + 1);
        let msg: any;
        try {
          msg = JSON.parse(raw);
        } catch {
          this.fail();
          this.close();
          return;
        }
        const p = this.pending.get(msg.id);
        if (!p) continue;
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error)
          p.reject(
            new BackendError(
              "workbuddy_runtime_failed",
              "WorkBuddy 官方运行进程操作失败，未自动重发。",
              "workbuddy_sidecar_rejected",
            ),
          );
        else p.resolve(msg.result);
      }
    });
  }
  request(
    method: "session.create" | "session.kill",
    params: any,
    timeout = 90000,
  ): Promise<any> {
    return new Promise((resolve, reject) => {
      if (this.socket.destroyed) {
        reject(unavailable());
        return;
      }
      const id = ++this.next;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new BackendError(
            "upstream_timeout",
            "WorkBuddy 运行进程操作超时，未自动重发。",
            "workbuddy_sidecar_timeout",
          ),
        );
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      this.socket.write(
        JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n",
      );
    });
  }
  private fail() {
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(unavailable());
    }
    this.pending.clear();
  }
  close() {
    this.socket.destroy();
    this.fail();
  }
}
export function workBuddyLaunch(
  endpoint: WorkBuddyEndpoint,
  password: string,
  cwd: string,
  sessionId: string,
) {
  return {
    sessionId,
    command: join(
      endpoint.app,
      process.platform === "win32" ? "WorkBuddy-app.exe" : "MacOS/Electron",
    ),
    cwd,
    port: 0,
    args: [
      endpoint.cli,
      "--serve",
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
    ],
    env: {
      ELECTRON_RUN_AS_NODE: "1",
      CODEBUDDY_CONFIG_DIR: endpoint.config,
      WORKBUDDY_CONFIG_DIR: endpoint.config,
      ACC_PRODUCT_CONFIG_PATH: endpoint.product,
      CODEBUDDY_FORCE_LITE_WB_BUNDLE: "1",
      CODEBUDDY_FORCE_HEADLESS_BUNDLE: "1",
      CODEBUDDY_DISABLE_PRODUCT_CACHE: "1",
      CODEBUDDY_DISABLE_CUSTOM_MODELS_FILE: "1",
      CODEBUDDY_HOST: "workbuddy-desktop",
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
      CLIENT_INFO_PRODUCT_VERSION: endpoint.version,
    },
  };
}
export function validateWorkBuddyRuntime(value: any) {
  let url: URL;
  try {
    url = new URL(value?.acpEndpoint);
  } catch {
    throw unavailable();
  }
  if (
    url.protocol !== "http:" ||
    url.hostname !== "127.0.0.1" ||
    !/^\d+$/.test(url.port) ||
    Number(url.port) < 1 ||
    url.pathname !== "/api/v1/acp" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !Number.isSafeInteger(value.pid) ||
    value.pid < 1 ||
    typeof value.runtimeId !== "string"
  )
    throw unavailable();
  return url.origin;
}
function gone(pid: number) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (e: any) {
    return e.code === "ESRCH";
  }
}
/** Dedicated official child. Account bootstrap travels sidecar -> child, never through Aether. */
const ownedRuntimes = new Set<WorkBuddyRuntime>();
export async function disposeWorkBuddyRuntimes() {
  await Promise.allSettled([...ownedRuntimes].map((runtime) => runtime.stop()));
}
export function isStandaloneCodeBuddyCliPath(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (/\.app(?:[\\/]|$)/i.test(trimmed)) return false;
  if (/workbuddy(?:-app)?\.exe$/i.test(trimmed)) return false;
  const base = (trimmed.split(/[\\/]/).pop() ?? "").toLowerCase();
  return /^(?:codebuddy(?:-code)?|cbc)(?:\.(?:cmd|exe|bat))?$/.test(base);
}
export async function discoverCodeBuddyCli(
  region: "cn" | "intl" = "cn",
): Promise<{
  cli: string;
  version: string;
  config: string;
} | null> {
  if (process.env.CORTEX_WORKBUDDY_DISABLE_STANDALONE_CLI === "1") return null;
  const locatedAll = locateClients();
  const locatedCn = locatedAll.find((c) => c.id === "workbuddy-client");
  const locatedIntl = locatedAll.find((c) => c.id === "codebuddy-intl-client");
  const candidates = (
    region === "intl"
      ? [
          process.env.CORTEX_CODEBUDDY_INTL_CLI?.trim(),
          locatedIntl?.path,
          process.env.CORTEX_CODEBUDDY_CLI?.trim(),
          locatedCn?.path,
        ]
      : [
          process.env.CORTEX_CODEBUDDY_CLI?.trim(),
          locatedCn?.path,
        ]
  ).filter((x): x is string => Boolean(x && isStandaloneCodeBuddyCliPath(x)));
  for (const candidate of candidates) {
    try {
      const info = await stat(candidate);
      if (!info.isFile()) continue;
      let version = "cli";
      try {
        const isCmd = process.platform === "win32" && /\.(?:cmd|bat)$/i.test(candidate);
        const { stdout } = isCmd
          ? await exec(
              process.env.ComSpec || "cmd.exe",
              ["/d", "/s", "/c", candidate, "--version"],
              { timeout: 5000, maxBuffer: 8192, windowsHide: true },
            )
          : await exec(candidate, ["--version"], {
              timeout: 5000,
              maxBuffer: 8192,
              windowsHide: true,
            });
        const matched = stdout.trim().match(/\d+\.\d+[^\s]*/);
        if (matched) version = matched[0];
      } catch {}
      return {
        cli: candidate,
        version,
        config: join(homedir(), ".codebuddy"),
      };
    } catch {}
  }
  return null;
}
export async function ensureCodeBuddyIntlProductConfig(
  cliPath: string,
): Promise<string | null> {
  const intlDir = join(homedir(), ".codebuddy-intl");
  const outPath = join(intlDir, "product-intl.json");
  const candidates: string[] = [];
  try {
    const real = await realpath(cliPath);
    candidates.push(join(dirname(real), "..", "product.json"));
    candidates.push(join(dirname(real), "product.json"));
  } catch {}
  candidates.push(
    join(dirname(cliPath), "..", "product.json"),
    join(dirname(cliPath), "node_modules", "@tencent-ai", "codebuddy-code", "product.json"),
  );
  for (const cand of candidates) {
    try {
      const raw = await readFile(cand, "utf8");
      if (!raw.includes("codebuddy.ai") && !raw.includes("workbuddy.ai")) continue;
      const patched = raw.replace(/www\.codebuddy\.ai/g, "www.workbuddy.ai");
      await mkdir(intlDir, { recursive: true });
      await writeFile(outPath, patched, "utf8");
      return outPath;
    } catch {}
  }
  try {
    if ((await stat(outPath)).isFile()) return outPath;
  } catch {}
  return null;
}
function spawnStandaloneCodeBuddyServe(
  cli: string,
  password: string,
  cwd: string,
  signal?: AbortSignal,
  extraEnv: Record<string, string> = {},
): Promise<{ child: ChildProcess; pid: number; port: number; origin: string }> {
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
    const isCmd = process.platform === "win32" && /\.(?:cmd|bat)$/i.test(cli);
    const child = isCmd
      ? spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", cli, ...args], {
          cwd,
          env,
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        })
      : spawn(cli, args, {
          cwd,
          env,
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        });
    let settled = false;
    const finish = (err: Error | null, value?: { child: ChildProcess; pid: number; port: number; origin: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (err) {
        try {
          child.kill("SIGTERM");
        } catch {}
        reject(err);
      } else {
        resolve(value!);
      }
    };
    const onAbort = () => {
      finish(
        signal?.reason instanceof Error
          ? signal.reason
          : new BackendError("aborted", "请求已取消。"),
      );
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => {
      finish(
        new BackendError(
          "upstream_timeout",
          "CodeBuddy CLI 启动超时，请检查本机 codebuddy 命令和登录状态。",
          "workbuddy_cli_start_timeout",
        ),
      );
    }, 25000);
    const onChunk = (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      const m = text.match(/https?:\/\/127\.0\.0\.1:(\d+)/);
      if (m && child.pid) {
        const port = Number(m[1]);
        if (port > 0) {
          finish(null, {
            child,
            pid: child.pid,
            port,
            origin: `http://127.0.0.1:${port}`,
          });
        }
      }
    };
    child.stdout?.on("data", onChunk);
    child.stderr?.on("data", onChunk);
    child.once("error", () => finish(unavailable()));
    child.once("exit", () => {
      if (!settled) {
        finish(
          new BackendError(
            "workbuddy_unavailable",
            "CodeBuddy CLI 启动异常退出，请检查安装和登录状态。",
            "workbuddy_cli_early_exit",
          ),
        );
      }
    });
  });
}
export class WorkBuddyRuntime {
  readonly sessionId = "cortex-" + randomUUID();
  readonly password = randomBytes(32).toString("base64url");
  region: "cn" | "intl" = "cn";
  endpoint!: WorkBuddyEndpoint;
  cwd = "";
  base = "";
  pid?: number;
  private runtimeId?: string;
  private sidecar?: WorkBuddySidecar;
  private bootstrapHost?: WorkBuddyBootstrapHost;
  private cliChild?: ChildProcess;
  private connectionHeaders: Record<string, string> = {};
  private next = 0;
  private closed = false;
  private stopWork?: Promise<void>;
  static async open(
    signal?: AbortSignal,
    accountOnly = false,
    region: "cn" | "intl" = "cn",
  ) {
    const runtime = new WorkBuddyRuntime();
    runtime.region = region;
    try {
      signal?.throwIfAborted();
      const standaloneCli = !accountOnly
        ? await discoverCodeBuddyCli(region)
        : null;
      if (region === "intl" && !standaloneCli) {
        throw new BackendError(
          "workbuddy_unavailable",
          "请先安装独立 CodeBuddy CLI（npm i -g @tencent-ai/codebuddy-code）。",
          "workbuddy_runtime_unavailable",
        );
      }
      if (standaloneCli) {
        const intlDir = join(homedir(), ".codebuddy-intl");
        const extraEnv: Record<string, string> = {};
        if (region === "intl") {
          await mkdir(intlDir, { recursive: true });
          extraEnv.CODEBUDDY_CONFIG_DIR = intlDir;
          extraEnv.CODEBUDDY_AUTH_FILE_PATH = join(intlDir, "auth.info");
          extraEnv.CODEBUDDY_DISABLE_PRODUCT_CACHE = "1";
          const intlProduct = await ensureCodeBuddyIntlProductConfig(
            standaloneCli.cli,
          );
          if (intlProduct) extraEnv.ACC_PRODUCT_CONFIG_PATH = intlProduct;
        }
        runtime.endpoint = {
          app: dirname(standaloneCli.cli),
          version: standaloneCli.version,
          cli: standaloneCli.cli,
          product: "",
          config: region === "intl" ? intlDir : standaloneCli.config,
        };
        runtime.cwd = await realpath(
          await mkdtemp(
            join(
              tmpdir(),
              region === "intl"
                ? "cortex-codebuddy-intl-"
                : "cortex-codebuddy-cli-",
            ),
          ),
        );
        ownedRuntimes.add(runtime);
        signal?.throwIfAborted();
        const started = await spawnStandaloneCodeBuddyServe(
          standaloneCli.cli,
          runtime.password,
          runtime.cwd,
          signal,
          extraEnv,
        );
        runtime.cliChild = started.child;
        runtime.pid = started.pid;
        runtime.base = started.origin;
        signal?.throwIfAborted();
        const health = await runtime.json(
          "/api/v1/health",
          "GET",
          undefined,
          signal,
        );
        if (health?.data?.status !== "ok") throw unavailable();
        if (Number.isSafeInteger(health?.data?.pid) && health.data.pid > 0) {
          runtime.pid = health.data.pid;
        }
        const authStatus = await runtime
          .json("/api/v1/auth/account/status", "GET", undefined, signal)
          .catch(() => null);
        if (authStatus && authStatus?.data?.authenticated === false) {
          throw new BackendError(
            "workbuddy_login_required",
            "CodeBuddy CLI 尚未登录，请先在终端运行 codebuddy 完成登录。",
            "workbuddy_login_required",
          );
        }
        const con = await runtime.json(
          "/api/v1/acp/connect",
          "POST",
          undefined,
          signal,
        );
        if (
          typeof con.connectionId !== "string" ||
          !con.connectionId ||
          typeof con.sessionToken !== "string" ||
          !con.sessionToken
        )
          throw unavailable();
        runtime.connectionHeaders = {
          "acp-connection-id": con.connectionId,
          "acp-session-token": con.sessionToken,
        };
        await runtime.request(
          "initialize",
          {
            protocolVersion: 1,
            clientCapabilities: {
              fs: { readTextFile: false, writeTextFile: false },
              terminal: false,
            },
            clientInfo: { name: "cortex", version: "0.5.53" },
          },
          signal,
        );
        return runtime;
      }
      const independent = workBuddyBootstrapEnabled();
      runtime.endpoint = await discoverWorkBuddyForExecution();
      runtime.cwd = await realpath(
        await mkdtemp(
          join(tmpdir(), independent ? "cortex-wb-init-" : "cortex-workbuddy-"),
        ),
      );
      if (!independent) {
        if (!runtime.endpoint.socket) throw unavailable();
        runtime.sidecar = new WorkBuddySidecar(runtime.endpoint.socket);
      }
      ownedRuntimes.add(runtime);
      signal?.throwIfAborted();
      const launch = workBuddyLaunch(
        runtime.endpoint,
        runtime.password,
        runtime.cwd,
        runtime.sessionId,
      );
      if (accountOnly) {
        launch.args = [
          fileURLToPath(
            new URL("./workbuddy-account-helper.cjs", import.meta.url),
          ),
          join(runtime.endpoint.app, "Resources/app.asar/main"),
        ];
      }
      let value;
      if (independent) {
        runtime.bootstrapHost = new WorkBuddyBootstrapHost(
          runtime.endpoint,
          launch.env,
          runtime.cwd,
          accountOnly,
        );
        value = await runtime.bootstrapHost.open(signal);
      } else value = await runtime.sidecar!.request("session.create", launch);
      runtime.pid = value.pid;
      runtime.runtimeId = value.runtimeId;
      runtime.base = validateWorkBuddyRuntime(value);
      signal?.throwIfAborted();
      const health = await runtime.json(
        "/api/v1/health",
        "GET",
        undefined,
        signal,
      );
      if (health?.data?.pid !== runtime.pid || health?.data?.status !== "ok")
        throw unavailable();
      if (accountOnly) return runtime;
      const con = await runtime.json(
        "/api/v1/acp/connect",
        "POST",
        undefined,
        signal,
      );
      if (
        typeof con.connectionId !== "string" ||
        !con.connectionId ||
        typeof con.sessionToken !== "string" ||
        !con.sessionToken
      )
        throw unavailable();
      runtime.connectionHeaders = {
        "acp-connection-id": con.connectionId,
        "acp-session-token": con.sessionToken,
      };
      await runtime.request(
        "initialize",
        {
          protocolVersion: 1,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
          clientInfo: { name: "cortex", version: "0.5.53" },
        },
        signal,
      );
      return runtime;
    } catch (e) {
      await runtime.stop();
      throw e instanceof BackendError ? e : unavailable();
    }
  }
  async accountCheckin(
    action: "status" | "claim",
    input: { salt: string; expectedAccount?: string; expectedDay?: string },
    signal?: AbortSignal,
  ) {
    if (!["status", "claim"].includes(action)) throw unavailable();
    return this.json("/account/checkin/" + action, "POST", input, signal);
  }
  async accountCredits() {
    return this.json("/account/credits", "GET");
  }
  private headers() {
    return {
      authorization: "Bearer " + this.password,
      "X-CodeBuddy-Request": "1",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...this.connectionHeaders,
    };
  }
  private async json(
    path: string,
    method: string,
    body?: any,
    signal?: AbortSignal,
  ) {
    const response = await fetch(this.base + path, {
      method,
      headers: this.headers(),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: "error",
      credentials: "omit",
      signal: signal
        ? AbortSignal.any([
            signal,
            AbortSignal.timeout(path.startsWith("/account/") ? 35000 : 15000),
          ])
        : AbortSignal.timeout(path.startsWith("/account/") ? 35000 : 15000),
    });
    const text = await response.text();
    if (!response.ok || Buffer.byteLength(text) > resourceLimits.upstreamBytes)
      throw unavailable();
    try {
      return JSON.parse(text);
    } catch {
      throw unavailable();
    }
  }
  async request(
    method: string,
    params: any,
    signal?: AbortSignal,
    onUpdate?: (update: any) => void,
    timeoutMs?: number,
  ): Promise<any> {
    if (this.closed) throw unavailable();
    const id = ++this.next;
    const controller = new AbortController();
    const linked = signal
      ? AbortSignal.any([signal, controller.signal])
      : controller.signal;
    const timer = setTimeout(
      () =>
        controller.abort(
          new BackendError(
            "upstream_timeout",
            "WorkBuddy 协议请求超时，未自动重发。",
            "workbuddy_rpc_timeout",
          ),
        ),
      timeoutMs ?? (method === "session/prompt" ? 600000 : 30000),
    );
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const response = await fetch(this.base + "/api/v1/acp", {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        redirect: "error",
        credentials: "omit",
        signal: linked,
      });
      if (
        !response.ok ||
        !response.headers.get("content-type")?.includes("text/event-stream")
      ) {
        await response.body?.cancel();
        throw new BackendError(
          "workbuddy_rejected",
          `WorkBuddy 协议请求失败（HTTP ${response.status}），未自动重发。`,
          "workbuddy_http_rejected",
        );
      }
      reader = response.body?.getReader();
      if (!reader) throw unavailable();
      const decoder = new TextDecoder("utf-8", { fatal: true });
      let buffer = "",
        bytes = 0;
      while (true) {
        const item = await reader.read();
        if (item.done) break;
        bytes += item.value.byteLength;
        if (bytes > resourceLimits.upstreamBytes)
          throw new BackendError(
            "upstream_too_large",
            "WorkBuddy 响应超过本机内存保护上限。",
          );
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
          let message: any;
          try {
            message = JSON.parse(data);
          } catch {
            throw new BackendError(
              "invalid_upstream_response",
              "WorkBuddy 返回了无效协议帧。",
            );
          }
          if (message.method && message.id !== undefined)
            throw new BackendError(
              "workbuddy_native_tool_blocked",
              "WorkBuddy 请求了本机工具或权限，已中止本轮。工具应由调用方客户端执行。",
              "workbuddy_native_tool_blocked",
            );
          if (message.id === id && !message.method) {
            if (message.error) {
              const err = message.error;
              const dataCode = err?.data?.code;
              const rpcCode = err?.code;
              const detailText = `${typeof err?.message === "string" ? err.message : ""} ${typeof err?.data?.message === "string" ? err.data.message : ""}`.trim();
              if (dataCode === 11158) {
                throw new BackendError(
                  "workbuddy_model_unavailable",
                  "当前账号类型暂不支持该模型（可能需要 Pro 订阅）。",
                  "workbuddy_model_unavailable",
                );
              }
              if (
                /session[\s_-]*(?:not\s*found|invalid|unknown|expired|closed|busy)|already\s+running/i.test(
                  detailText,
                )
              ) {
                throw new BackendError(
                  "workbuddy_turn_failed",
                  "WorkBuddy 会话已失效或正忙。",
                  "workbuddy_session_invalid",
                );
              }
              if (
                /context[\s_-]*length|token[\s_-]*limit|too\s+long|maximum\s+context|exceed\w*\s+context|prompt\s+too\s+large/i.test(
                  detailText,
                )
              ) {
                throw new BackendError(
                  "context_length_exceeded",
                  "请求上下文超过 WorkBuddy 模型上限，请开启新会话或精简历史消息。",
                  "workbuddy_context_exceeded",
                );
              }
              if (
                /quota|credit|insufficient|balance|limit\s+exceeded|rate\s+limit|\b429\b/i.test(
                  detailText,
                )
              ) {
                throw new BackendError(
                  "rate_limited",
                  "WorkBuddy 额度不足或触发限流，请检查账号积分。",
                  "workbuddy_quota_or_rate_limited",
                );
              }
              if (
                /unauth|auth(?:entication|orization)?[\s_-]*(?:fail|error|invalid|expired)|login\s+required|token\s+expired|\b401\b|\b403\b/i.test(
                  detailText,
                )
              ) {
                throw new BackendError(
                  "workbuddy_auth_required",
                  "WorkBuddy 登录态已失效，请重新登录官方客户端。",
                  "workbuddy_auth_rejected",
                );
              }
              const codeSuffix =
                typeof dataCode === "number" || (typeof dataCode === "string" && /^[\w-]+$/.test(dataCode))
                  ? `workbuddy_rpc_error_${dataCode}`
                  : typeof rpcCode === "number"
                    ? `workbuddy_rpc_error_${rpcCode}`
                    : "workbuddy_rpc_rejected";
              throw new BackendError(
                "workbuddy_turn_failed",
                "WorkBuddy 未完成请求，请检查官方客户端登录、模型和额度；未自动重发。",
                codeSuffix,
              );
            }
            return message.result;
          }
          if (message.method === "session/update") {
            if (message.params?.sessionId !== params.sessionId) continue;
            const update = message.params.update;
            if (typeof update?.sessionUpdate !== "string")
              throw new BackendError(
                "invalid_upstream_response",
                "WorkBuddy 返回了无效会话事件。",
              );
            if (
              ["tool_call", "tool_call_update"].includes(update.sessionUpdate)
            )
              throw new BackendError(
                "workbuddy_native_tool_blocked",
                "WorkBuddy 原生工具事件已拦截，本轮已中止。",
                "workbuddy_native_tool_blocked",
              );
            onUpdate?.(update);
          }
        }
      }
      throw new BackendError(
        "workbuddy_stream_incomplete",
        "WorkBuddy 响应中断，未自动重发。",
        "workbuddy_missing_result",
      );
    } catch (e) {
      if (linked.aborted) throw linked.reason;
      if (e instanceof BackendError) throw e;
      throw new BackendError(
        "workbuddy_unavailable",
        "WorkBuddy 连接失败，未自动重发。",
        "workbuddy_connection_failed",
      );
    } finally {
      clearTimeout(timer);
      await reader?.cancel().catch(() => {});
    }
  }
  stop() {
    return (this.stopWork ??= this.stopOnce());
  }
  private async stopOnce() {
    this.closed = true;
    try {
      if (this.cliChild) {
        const child = this.cliChild;
        this.cliChild = undefined;
        const pids = [...new Set([child.pid, this.pid].filter((p): p is number => Number.isSafeInteger(p) && p! > 0))];
        if (process.platform === "win32") {
          for (const pid of pids) {
            await exec("taskkill", ["/PID", String(pid), "/T", "/F"], {
              timeout: 5000,
              windowsHide: true,
            }).catch(() => {});
          }
        } else {
          try {
            if (child.exitCode === null) child.kill("SIGTERM");
          } catch {}
          for (const pid of pids) {
            if (!gone(pid)) {
              try {
                process.kill(pid, "SIGTERM");
              } catch {}
            }
          }
        }
        const until = Date.now() + 4000;
        while (pids.some((pid) => !gone(pid)) && Date.now() < until) {
          await delay(80);
        }
        for (const pid of pids) {
          if (!gone(pid)) {
            try {
              process.kill(pid, "SIGKILL");
            } catch {}
          }
        }
        const killUntil = Date.now() + 1500;
        while (pids.some((pid) => !gone(pid)) && Date.now() < killUntil) {
          await delay(80);
        }
      }
      if (this.bootstrapHost) {
        try {
          await this.bootstrapHost.stop();
        } catch (error) {
          if (error instanceof BackendError && error.cleanupPending) {
            const cleanup = error.cleanupPending;
            error.cleanupPending = cleanup.then(async () => {
              await rm(this.cwd, { recursive: true, force: true });
              ownedRuntimes.delete(this);
            });
          }
          throw error;
        }
      }
      if (this.sidecar) {
        const killAcknowledged = await this.sidecar
          .request(
            "session.kill",
            {
              sessionId: this.sessionId,
              ...(this.runtimeId ? { expectedRuntimeId: this.runtimeId } : {}),
            },
            10000,
          )
          .then(
            () => true,
            () => false,
          );
        if (!this.pid && !killAcknowledged) {
          throw new BackendError(
            "workbuddy_cleanup_failed",
            "WorkBuddy 启动结果未知，且未确认专用执行器已清理；未自动重发。",
            "workbuddy_executor_exit_unconfirmed",
          );
        }
        if (this.pid) {
          const pid = this.pid;
          const until = Date.now() + 5000;
          while (!gone(pid) && Date.now() < until) await delay(100);
          if (!gone(pid)) {
            const error = new BackendError(
              "workbuddy_cleanup_failed",
              "尚未确认 WorkBuddy 独立执行器退出；未自动重发。",
              "workbuddy_executor_exit_unconfirmed",
            );
            error.cleanupPending = (async () => {
              while (!gone(pid)) await delay(1000, undefined, { ref: false });
              await rm(this.cwd, { recursive: true, force: true });
              ownedRuntimes.delete(this);
            })();
            throw error;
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
      ownedRuntimes.delete(this);
    } finally {
      this.sidecar?.close();
      this.connectionHeaders = {};
    }
  }
}
export function workBuddyCatalog(
  session: any,
  product: any,
  version: string,
  source: "acp" | "desktop" = "acp",
) {
  const selectedIds = product?.agents?.find(
    (agent: any) => agent.name === "cli",
  )?.models;
  if (Array.isArray(selectedIds)) {
    const selected = new Set(selectedIds);
    if (
      (session?.models?.availableModels ?? []).some(
        (m: any) =>
          typeof m?.modelId === "string" &&
          !m.modelId.startsWith("custom-") &&
          m.modelId !== "auto" &&
          !selected.has(m.modelId),
      )
    )
      throw new BackendError(
        "workbuddy_catalog_mismatch",
        "WorkBuddy ACP 目录与当前桌面配置不一致，已拒绝使用旧型号。",
        "workbuddy_catalog_mismatch",
      );
  }
  const official = new Map(
    (Array.isArray(product?.models) ? product.models : []).map((m: any) => [
      m.id,
      m,
    ]),
  );
  return (session?.models?.availableModels ?? []).flatMap((m: any) => {
    const known: any = official.get(m?.modelId);
    if (
      typeof m?.modelId !== "string" ||
      [
        "auto",
        "default-model",
        "fast-model",
        "balanced-model",
        "primary-model",
        "deep-model",
      ].includes(m.modelId) ||
      m.modelId.startsWith("custom-") ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,179}$/.test(m.modelId)
    )
      return [];
    const meta = m._meta ?? {},
      positive = (n: any) => Number.isSafeInteger(n) && n > 0;
    const context = meta.maxInputTokens,
      output = known?.maxOutputTokens ?? meta.maxOutputTokens ?? (product ? undefined : 65536);
    return [
      {
        id: m.modelId,
        name: typeof m.name === "string" ? m.name : m.modelId,
        inputModalities:
          meta.supportsImages === true && m.modelId !== "glm-5.0-turbo"
            ? ["text", "image"]
            : ["text"],
        reasoning: meta.supportsReasoning === true,
        reasoningEfforts: [],
        source: "client_catalog",
        catalogSource: source === "desktop" ? "desktop_export" : "acp",
        verification: "declared",
        ...(positive(context) && positive(output)
          ? {
              limits: {
                limit: { context, output },
                publishedContext: context,
                publishedSource: "https://www.workbuddy.ai/docs/cli/models",
                runtimeSource:
                  source === "desktop"
                    ? `WorkBuddy ${version} current desktop exported model declarations; runtime not yet connected`
                    : `WorkBuddy ${version} ACP account catalog maxInputTokens; current desktop exported maxOutputTokens`,
                verifiedAt: new Date().toISOString().slice(0, 10),
              },
            }
          : {}),
      },
    ];
  });
}
/** Catalog declarations are useful before the lazily started sidecar exists.
 * They never count as a successful runtime/authentication preflight. */
export function workBuddyDesktopCatalog(product: any, version: string) {
  validateWorkBuddyProduct(product, version);
  const selected = new Set(
    product.agents.find((a: any) => a.name === "cli").models,
  );
  return workBuddyCatalog(
    {
      models: {
        availableModels: product.models
          .filter((m: any) => selected.has(m.id))
          .map((m: any) => ({ modelId: m.id, name: m.name, _meta: m })),
      },
    },
    product,
    version,
    "desktop",
  );
}
export class WorkBuddyClient {
  private catalog: any[] = [];
  private until = 0;
  private pending?: Promise<any[]>;
  private dependencies: {
    open: () => Promise<WorkBuddyRuntime>;
    desktop: typeof discoverWorkBuddyDesktop;
    product: typeof readWorkBuddyProduct;
  };
  constructor(
    dependencies = {
      open: () => WorkBuddyRuntime.open(),
      desktop: discoverWorkBuddyDesktop,
      product: readWorkBuddyProduct,
    },
  ) {
    this.dependencies = dependencies;
  }
  // Admin preview only. Never cache a failed runtime as callable.
  async adminModels(refresh = false) {
    try {
      return await this.models(refresh);
    } catch (error) {
      if (
        !(error instanceof BackendError) ||
        error.code !== "workbuddy_initialization_failed"
      )
        throw error;
      try {
        const desktop = await this.dependencies.desktop();
        const models = workBuddyDesktopCatalog(
          await this.dependencies.product(desktop),
          desktop.version,
        );
        if (!models.length) throw error;
        return models.map((model: any) => ({
          ...model,
          runtimeError: error.code,
          runtimeReason: error.reason ?? error.code,
        }));
      } catch {
        throw error;
      }
    }
  }
  async models(refresh = false) {
    if (this.pending) return this.pending;
    if (!refresh && this.until > Date.now()) return this.catalog;
    this.pending = (async () => {
      let runtime: WorkBuddyRuntime;
      try {
        runtime = await this.dependencies.open();
      } catch (error) {
        if (
          !(error instanceof BackendError) ||
          error.code !== "workbuddy_runtime_dormant"
        )
          throw error;
        const desktop = await this.dependencies.desktop();
        const models = workBuddyDesktopCatalog(
          await this.dependencies.product(desktop),
          desktop.version,
        );
        if (!models.length) throw error;
        this.catalog = models;
        // Check again quickly after the user activates the desktop input.
        this.until = Date.now() + 2000;
        return models;
      }
      try {
        const isIntl = runtime.region === "intl";
        let session: any;
        try {
          session = await runtime.request(
            "session/new",
            {
              cwd: runtime.cwd,
              mcpServers: [],
            },
            undefined,
            undefined,
            isIntl ? 8000 : undefined,
          );
        } catch (err) {
          if (
            !isIntl ||
            !(err instanceof BackendError) ||
            err.reason !== "workbuddy_rpc_timeout"
          ) {
            throw err;
          }
          // Cold-start intl CLI may drop the first session/new while switching
          // ProductEnvService to external; restarting immediately hits the 30s
          // auth-refresh cooldown and succeeds cleanly.
          await runtime.stop().catch(() => {});
          runtime = await this.dependencies.open();
          session = await runtime.request("session/new", {
            cwd: runtime.cwd,
            mcpServers: [],
          });
        }
        const product = runtime.endpoint.product
          ? JSON.parse(await readFile(runtime.endpoint.product, "utf8"))
          : null;
        const models = workBuddyCatalog(
          session,
          product,
          runtime.endpoint.version,
        );
        if (!models.length) throw unavailable();
        this.catalog = models;
        this.until = Date.now() + 60000;
        return models;
      } finally {
        await runtime.stop();
      }
    })();
    try {
      return await this.pending;
    } catch (error) {
      this.until = 0;
      this.catalog = [];
      throw error;
    } finally {
      this.pending = undefined;
    }
  }
  modelLimits(model: string) {
    return this.catalog.find((m) => m.id === model)?.limits ?? null;
  }
}
export const workBuddyClient = new WorkBuddyClient();
export const workBuddyModels = () => workBuddyClient.models(true);
export const inspectWorkBuddy = async () => {
  const cli = await discoverCodeBuddyCli();
  if (!cli) await discoverWorkBuddyForExecution();
  return { models: await workBuddyClient.models() };
};
export const codeBuddyIntlClient = new WorkBuddyClient({
  open: () => WorkBuddyRuntime.open(undefined, false, "intl"),
  desktop: discoverWorkBuddyDesktop,
  product: readWorkBuddyProduct,
});
export const codeBuddyIntlModels = () => codeBuddyIntlClient.models(true);
export const inspectCodeBuddyIntl = async () => {
  const cli = await discoverCodeBuddyCli("intl");
  if (!cli) {
    throw new BackendError(
      "workbuddy_unavailable",
      "请先安装独立 CodeBuddy CLI（npm i -g @tencent-ai/codebuddy-code）。",
      "workbuddy_runtime_unavailable",
    );
  }
  return { models: await codeBuddyIntlClient.models() };
};
