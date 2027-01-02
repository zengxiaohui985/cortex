import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type {
  ListeningProcessPort,
  PlatformAdapter,
  ServiceContext,
  SilentDesktopSessionOptions,
  SilentDesktopSessionResult,
} from "./types.ts";

const execFileAsync = promisify(execFile);

const KEYCHAIN_SERVICE = "local.cortex.gateway";
const KEYCHAIN_ACCOUNT = "vault-master-key";
const DARWIN_LABEL = "com.cortex.gateway";

function darwinPlistPath(): string {
  return path.posix.join(os.homedir(), "Library", "LaunchAgents", `${DARWIN_LABEL}.plist`);
}

function xmlEscape(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function isKeychainNotFoundError(err: unknown): boolean {
  const e = err as { code?: unknown; stderr?: unknown; message?: unknown };
  const code = Number(e?.code);
  const text = `${String(e?.stderr || "")} ${String(e?.message || "")}`.toLowerCase();
  return code === 44 || text.includes("could not be found") || text.includes("errsecitemnotfound");
}

function vaultAccountForPath(keyFilePath: string): string {
  const resolved = path.posix.resolve(keyFilePath);
  return `vault-${createHash("sha256").update(resolved).digest("hex").slice(0, 12)}`;
}

function runSecurityStdin(cmdLine: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn("/usr/bin/security", ["-i"], { stdio: ["pipe", "pipe", "pipe"] });
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("macOS Keychain command timed out"));
    }, 5_000);
    child.stderr.on("data", (d: Buffer) => {
      stderr += d.toString("utf8");
    });
    child.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      const errText = stderr.trim();
      if (code === 0 && !/error|secerr|fail/i.test(errText)) {
        resolve();
      } else {
        reject(new Error(errText || `security exited with code ${code}`));
      }
    });
    child.stdin.end(`${cmdLine}\n`, "utf8");
  });
}

function darwinUid(): string {
  return String(typeof process.getuid === "function" ? process.getuid() : 501);
}

function runCmd(cmd: string, args: string[], allowFail = false): { ok: boolean; out: string } {
  try {
    const out = execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return { ok: true, out: out.trim() };
  } catch (err: unknown) {
    const e = err as { stderr?: unknown; stdout?: unknown; message?: unknown };
    if (!allowFail) {
      const msg = String(e?.stderr || e?.stdout || e?.message || err).trim();
      throw new Error(`${cmd} ${args.join(" ")} failed: ${msg}`);
    }
    return { ok: false, out: String(e?.stdout || e?.stderr || "").trim() };
  }
}

function isTransientPath(p: string): boolean {
  return (
    /[/\\]var[/\\]folders[/\\]/i.test(p) ||
    /agy-plugin-cli/i.test(p) ||
    /node_modules[/\\]\.bin/i.test(p) ||
    /[/\\]fnm_multishells[/\\]/i.test(p) ||
    /local-ai-gateway/i.test(p)
  );
}

function findExecutableInPosixPath(
  baseNames: string[],
  env: NodeJS.ProcessEnv = process.env,
  exists: (p: string) => boolean = existsSync,
): string | undefined {
  const pathVal = env.PATH || env.Path || "";
  for (const dir of pathVal.split(":").filter(Boolean)) {
    for (const name of baseNames) {
      const full = path.posix.join(dir, name);
      if (exists(full)) return full;
    }
  }
  return undefined;
}

async function listDarwinListeningPortsByProcess(
  commandMatch: RegExp,
): Promise<ListeningProcessPort[]> {
  const uid = typeof process.getuid === "function" ? String(process.getuid()) : "";
  if (!uid) return [];
  let lsofOut = "";
  try {
    const res = await execFileAsync(
      "/usr/sbin/lsof",
      ["-nP", "-a", "-u", uid, "-iTCP", "-sTCP:LISTEN", "-Fpn"],
      { timeout: 4_000, maxBuffer: 2 * 1024 * 1024 },
    );
    lsofOut = res.stdout;
  } catch {
    return [];
  }
  const rawEntries: Array<{ pid: number; address: string; port: number }> = [];
  let currentPid = 0;
  for (const line of lsofOut.split("\n")) {
    if (line.startsWith("p")) {
      currentPid = Number(line.slice(1));
    } else if (line.startsWith("n") && currentPid > 0) {
      const spec = line.slice(1);
      const colon = spec.lastIndexOf(":");
      if (colon <= 0) continue;
      const addr = spec.slice(0, colon);
      const port = Number(spec.slice(colon + 1));
      if (Number.isInteger(port) && port > 0 && port <= 65535) {
        rawEntries.push({ pid: currentPid, address: addr, port });
      }
    }
  }
  if (rawEntries.length === 0) return [];
  const pids = [...new Set(rawEntries.map((e) => e.pid))];
  const commByPid = new Map<number, string>();
  try {
    const psRes = await execFileAsync("/bin/ps", ["-p", pids.join(","), "-o", "pid=,comm="], {
      timeout: 3_000,
      maxBuffer: 1024 * 1024,
    });
    for (const line of psRes.stdout.split("\n")) {
      const m = /^\s*(\d+)\s+(.+)$/.exec(line);
      if (m) commByPid.set(Number(m[1]), m[2].trim());
    }
  } catch {
    return [];
  }
  const out: ListeningProcessPort[] = [];
  for (const e of rawEntries) {
    const comm = commByPid.get(e.pid) || "";
    if (commandMatch.test(comm)) {
      out.push({ pid: e.pid, comm, address: e.address, port: e.port });
    }
  }
  return out;
}

function renderDarwinPlist(ctx: ServiceContext): string {
  const envEntries: Array<[string, string]> = [
    ["HOME", os.homedir()],
    ["PATH", ctx.pathEnv],
  ];
  const rawPort = process.env.CORTEX_PORT?.trim();
  if (rawPort) {
    const parsed = Number(rawPort);
    if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) {
      envEntries.push(["CORTEX_PORT", String(parsed)]);
    }
  }
  const envXml = envEntries
    .map(([k, v]) => `    <key>${xmlEscape(k)}</key>\n    <string>${xmlEscape(v)}</string>`)
    .join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xmlEscape(DARWIN_LABEL)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlEscape(ctx.nodeBin)}</string>
    <string>--env-file-if-exists=.env</string>
    <string>${xmlEscape(ctx.entry)}</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${xmlEscape(ctx.root)}</string>
  <key>EnvironmentVariables</key>
  <dict>
${envXml}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>3</integer>
  <key>StandardOutPath</key>
  <string>${xmlEscape(ctx.logPath)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(ctx.logPath)}</string>
</dict>
</plist>
`;
}

function getHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.HOME || os.homedir();
}

export const darwinPlatformAdapter: PlatformAdapter = {
  id: "darwin",
  displayName: "macOS",
  traeOsInfo: "mac",
  lobsterPlatform: "darwin",
  keyVaultLabel: "macOS Keychain",

  fs: {
    pathsEqual(a: string, b: string): boolean {
      return a === b;
    },
    assertFileOwner(stat: { uid?: number }, filePath: string): void {
      if (typeof process.getuid === "function" && stat.uid !== undefined && stat.uid !== process.getuid()) {
        throw new Error(`拒绝读取非当前用户拥有的文件: ${filePath}`);
      }
    },
    async replaceFileAtomic(tmpPath: string, targetPath: string): Promise<void> {
      try {
        await fs.rename(tmpPath, targetPath);
      } catch (err) {
        await fs.rm(tmpPath, { force: true }).catch(() => {});
        throw err;
      }
    },
    replaceFileAtomicSync(tmpPath: string, targetPath: string, fallbackContent?: string): void {
      try {
        renameSync(tmpPath, targetPath);
      } catch (err) {
        try {
          rmSync(tmpPath, { force: true });
        } catch {
          // ignore
        }
        if (fallbackContent !== undefined) {
          writeFileSync(targetPath, fallbackContent, { encoding: "utf8", mode: 0o600 });
          return;
        }
        throw err;
      }
    },
  },

  workspace: {
    pathSep: "/",
    normalizePath(p: string): string {
      return path.posix.resolve(p).replace(/\/+$/, "") || "/";
    },
    isBlockedExact(normalizedPath: string): boolean {
      return normalizedPath === "/";
    },
    getBlockedPrefixes(homeDir: string): string[] {
      return [
        "/System",
        "/Library",
        "/etc",
        "/private/etc",
        "/usr",
        "/bin",
        "/sbin",
        "/var/root",
        "/private/var/root",
        "/private/var/db",
        path.posix.join(homeDir, ".ssh"),
        path.posix.join(homeDir, ".aws"),
        path.posix.join(homeDir, ".gnupg"),
        path.posix.join(homeDir, ".kube"),
        path.posix.join(homeDir, ".docker"),
        path.posix.join(homeDir, ".codex"),
        path.posix.join(homeDir, ".phanthy-code"),
        path.posix.join(homeDir, ".gemini"),
        path.posix.join(homeDir, ".codebuddy-intl"),
        path.posix.join(homeDir, ".config", "opencode"),
        path.posix.join(homeDir, "Library", "Keychains"),
        path.posix.join(homeDir, "Library", "Application Support"),
      ];
    },
  },

  keyVault: {
    async readMasterKey(keyFilePath: string, env: NodeJS.ProcessEnv = process.env): Promise<Buffer | null> {
      if (env.CORTEX_DISABLE_KEYCHAIN) return null;
      const resolved = path.posix.resolve(keyFilePath);
      const accounts = [vaultAccountForPath(resolved)];
      const inTmp =
        resolved.startsWith("/tmp/") ||
        resolved.startsWith("/private/tmp/") ||
        resolved.startsWith("/var/folders/") ||
        resolved.startsWith("/private/var/folders/") ||
        resolved.startsWith(os.tmpdir());
      if (!inTmp) accounts.push(KEYCHAIN_ACCOUNT);

      for (const account of accounts) {
        try {
          const { stdout } = await execFileAsync("/usr/bin/security", [
            "find-generic-password",
            "-s",
            KEYCHAIN_SERVICE,
            "-a",
            account,
            "-w",
          ], { timeout: 5_000 });
          const hex = stdout.trim();
          if (/^[0-9a-f]{64}$/i.test(hex)) {
            return Buffer.from(hex, "hex");
          }
          throw new Error("macOS Keychain 返回的主密钥格式无效");
        } catch (err) {
          if (isKeychainNotFoundError(err)) continue;
          throw err;
        }
      }
      return null;
    },
    async writeMasterKey(
      keyFilePath: string,
      key: Buffer,
      env: NodeJS.ProcessEnv = process.env,
    ): Promise<boolean> {
      if (env.CORTEX_DISABLE_KEYCHAIN) return false;
      const account = vaultAccountForPath(keyFilePath);
      try {
        await runSecurityStdin(
          `add-generic-password -U -s "${KEYCHAIN_SERVICE}" -a "${account}" -w "${key.toString("hex")}"`,
        );
        return true;
      } catch {
        return false;
      }
    },
  },

  cli: {
    resolveCommandInvocation(bin: string, args: string[]) {
      return { command: bin, args, windowsHide: false };
    },
    findExecutableInPath: findExecutableInPosixPath,
    resolveNodeBinary(
      _env: NodeJS.ProcessEnv = process.env,
      exists: (p: string) => boolean = existsSync,
    ): string {
      const candidates = [
        "/opt/homebrew/opt/node@22/bin/node",
        "/usr/local/opt/node@22/bin/node",
      ];
      for (const candidate of candidates) {
        if (exists(candidate)) return candidate;
      }
      return process.execPath;
    },
    buildServicePathEnv(nodeBin: string, env: NodeJS.ProcessEnv = process.env): string {
      const parts: string[] = [];
      const add = (p: string | undefined) => {
        if (p && !parts.includes(p)) parts.push(p);
      };
      add(path.posix.dirname(nodeBin));
      add("/opt/homebrew/opt/node@22/bin");
      add("/opt/homebrew/bin");
      add("/usr/local/bin");
      add("/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS");
      add(path.posix.join(getHome(env), ".local", "bin"));
      for (const p of (env.PATH || "").split(":")) {
        if (!p || isTransientPath(p)) continue;
        add(p);
      }
      add("/usr/bin");
      add("/bin");
      add("/usr/sbin");
      add("/sbin");
      return parts.join(":");
    },
  },

  process: {
    guiSpawnOptions: { detached: true, windowsHide: false },
    baseSystemEnvKeys: [
      "PATH",
      "HOME",
      "TMPDIR",
      "LANG",
      "LC_ALL",
      "LC_CTYPE",
      "TERM",
      "XDG_CONFIG_HOME",
      "XDG_DATA_HOME",
      "XDG_CACHE_HOME",
    ],
    async listLoopbackListeningPorts(): Promise<number[]> {
      const tryLsof = (cmd: string) =>
        new Promise<string>((resolve) => {
          execFile(
            cmd,
            ["-nP", "-iTCP", "-sTCP:LISTEN"],
            { timeout: 4_000, maxBuffer: 4 * 1024 * 1024 },
            (err, out) => resolve(err ? "" : String(out)),
          );
        });
      let out = await tryLsof("/usr/sbin/lsof");
      if (!out) out = await tryLsof("lsof");
      const ports: number[] = [];
      for (const m of out.matchAll(/127\.0\.0\.1:(\d+)\s+\(LISTEN\)/g)) {
        const p = Number(m[1]);
        if (Number.isInteger(p) && p > 0 && p <= 65535 && !ports.includes(p)) {
          ports.push(p);
        }
      }
      return ports;
    },
    killProcessTree(pid: number, signal: NodeJS.Signals = "SIGTERM"): void {
      if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) return;
      try {
        process.kill(-pid, signal);
      } catch {
        try {
          process.kill(pid, signal);
        } catch {
          // ignore
        }
      }
    },
    buildIsolatedHomeEnv(
      baseEnv: NodeJS.ProcessEnv,
      homeDir: string,
      opts?: { ensureDirs?: boolean },
    ): NodeJS.ProcessEnv {
      const isoEnv: NodeJS.ProcessEnv = {
        ...baseEnv,
        HOME: homeDir,
      };
      if (opts?.ensureDirs) {
        const keychainsDir = path.posix.join(homeDir, "Library", "Keychains");
        const prefsDir = path.posix.join(homeDir, "Library", "Preferences");
        const keychainPath = path.posix.join(keychainsDir, "login.keychain-db");
        try {
          mkdirSync(keychainsDir, { recursive: true, mode: 0o700 });
          mkdirSync(prefsDir, { recursive: true, mode: 0o700 });
          if (!existsSync(keychainPath)) {
            execFileSync("/usr/bin/security", ["create-keychain", "-p", "", keychainPath], {
              env: isoEnv,
              stdio: "ignore",
              timeout: 4_000,
            });
            execFileSync("/usr/bin/security", ["set-keychain-settings", keychainPath], {
              env: isoEnv,
              stdio: "ignore",
              timeout: 4_000,
            });
            execFileSync("/usr/bin/security", ["list-keychains", "-d", "user", "-s", keychainPath], {
              env: isoEnv,
              stdio: "ignore",
              timeout: 4_000,
            });
            execFileSync("/usr/bin/security", ["default-keychain", "-d", "user", "-s", keychainPath], {
              env: isoEnv,
              stdio: "ignore",
              timeout: 4_000,
            });
          }
          execFileSync("/usr/bin/security", ["unlock-keychain", "-p", "", keychainPath], {
            env: isoEnv,
            stdio: "ignore",
            timeout: 4_000,
          });
        } catch {
          // best-effort; never block spawn
        }
      }
      return isoEnv;
    },
    spawnGuiApp(
      binPath: string,
      args: string[],
      opts: {
        env: NodeJS.ProcessEnv;
        cwd: string;
        stdoutPath: string;
        stderrPath: string;
        mode: "background" | "visible";
      },
    ): { child: ChildProcess; directPid: boolean } {
      const appMatch = /^(.+\.app)\/Contents\/MacOS\/[^/]+$/.exec(binPath);
      if (opts.mode === "background" && appMatch) {
        const appBundle = appMatch[1];
        const openArgs = ["-n", "-j", "-g", "-W", "-a", appBundle];
        for (const [k, v] of Object.entries(opts.env)) {
          if (v === undefined || k === "ELECTRON_RUN_AS_NODE") continue;
          if (k === "HOME" || k === "HARNESS_LISTEN_ADDR" || process.env[k] !== v) {
            openArgs.push("--env", `${k}=${v}`);
          }
        }
        openArgs.push("-o", opts.stdoutPath, "--stderr", opts.stderrPath, "--args", ...args);
        const child = spawn("/usr/bin/open", openArgs, {
          cwd: opts.cwd,
          stdio: "ignore",
          detached: true,
        });
        return { child, directPid: false };
      }
      const outFd = openSync(opts.stdoutPath, "a", 0o600);
      const errFd = openSync(opts.stderrPath, "a", 0o600);
      try {
        const child = spawn(binPath, args, {
          env: opts.env,
          cwd: opts.cwd,
          stdio: ["ignore", outFd, errFd],
          detached: true,
          windowsHide: false,
        });
        return { child, directPid: true };
      } finally {
        closeSync(outFd);
        closeSync(errFd);
      }
    },
    async findProcessPidByArg(
      requiredArg: string,
      excludeArg: string = "--type=",
    ): Promise<number | null> {
      if (!requiredArg) return null;
      const out = await new Promise<string>((resolve) => {
        execFile(
          "/bin/ps",
          ["-x", "-o", "pid=,command="],
          { timeout: 4_000, maxBuffer: 4 * 1024 * 1024 },
          (err, stdout) => resolve(err ? "" : String(stdout)),
        );
      });
      for (const line of out.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || !trimmed.includes(requiredArg)) continue;
        if (excludeArg && trimmed.includes(excludeArg)) continue;
        if (/\/usr\/bin\/open\s/.test(trimmed) || /crashpad/i.test(trimmed)) continue;
        const m = /^(\d+)\s+/.exec(trimmed);
        if (!m) continue;
        const pid = Number(m[1]);
        if (Number.isInteger(pid) && pid > 1 && pid !== process.pid) return pid;
      }
      return null;
    },
    async setProcessWindowVisibility(
      pid: number,
      visibility: "hidden" | "visible",
    ): Promise<boolean> {
      if (!Number.isInteger(pid) || pid <= 0) return false;
      const script =
        visibility === "hidden"
          ? [
              'ObjC.import("AppKit");',
              `var app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(${pid});`,
              "if (app && !app.isNil()) {",
              '  if (app.isHidden) { "already"; }',
              '  else { var h = app.hide; var r = (typeof h === "function") ? Boolean(h.call(app)) : Boolean(h); r ? "ok" : (app.isHidden ? "ok" : "fail"); }',
              '} else { "miss"; }',
            ].join(" ")
          : [
              'ObjC.import("AppKit");',
              `var app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(${pid});`,
              "if (app && !app.isNil()) {",
              '  var u = app.unhide; if (typeof u === "function") u.call(app);',
              "  app.activateWithOptions(3);",
              '  "ok";',
              '} else { "miss"; }',
            ].join(" ");
      try {
        const { stdout } = await execFileAsync("/usr/bin/osascript", ["-l", "JavaScript", "-e", script], {
          timeout: 4_000,
        });
        const out = stdout.trim();
        return out === "ok" || out === "already";
      } catch {
        return false;
      }
    },
  },

  desktop: {
    async launchApp(appName: string): Promise<{ launched: boolean; detail: string }> {
      try {
        await execFileAsync("open", ["-a", appName]);
        return { launched: true, detail: `已调用 open -a ${appName}` };
      } catch (err) {
        return {
          launched: false,
          detail: err instanceof Error ? err.message : String(err),
        };
      }
    },
    async runSilentDesktopSession(
      opts: SilentDesktopSessionOptions,
    ): Promise<SilentDesktopSessionResult> {
      const appPath = opts.candidatePaths?.find((p) => existsSync(p));
      if (!appPath) {
        return { status: "missing", detail: `未找到 ${opts.appName} 安装路径` };
      }
      const closeAfterSec = Math.max(1, Math.round((opts.closeAfterMs ?? 60_000) / 1000));
      const jxa = [
        'ObjC.import("AppKit");',
        "function run(argv) {",
        "  var appPath = argv[0];",
        '  var expectedId = argv[1] || "";',
        "  var waitSec = Math.max(1, Number(argv[2]) || 60);",
        "  var url = $.NSURL.fileURLWithPath(appPath);",
        "  var bundle = $.NSBundle.bundleWithURL(url);",
        '  var actualId = bundle && !bundle.isNil() ? ObjC.unwrap(bundle.bundleIdentifier) : "";',
        "  var checkId = expectedId || actualId;",
        "  if (expectedId && actualId && actualId !== expectedId) {",
        '    $.NSFileHandle.fileHandleWithStandardOutput.writeData($("failed:bundle_mismatch\\n").dataUsingEncoding($.NSUTF8StringEncoding));',
        "    return;",
        "  }",
        "  if (checkId && Number($.NSRunningApplication.runningApplicationsWithBundleIdentifier(checkId).count) > 0) {",
        '    $.NSFileHandle.fileHandleWithStandardOutput.writeData($("already_running\\n").dataUsingEncoding($.NSUTF8StringEncoding));',
        "    return;",
        "  }",
        "  var before = Date.now();",
        "  var app = $.NSWorkspace.sharedWorkspace.launchApplicationAtURLOptionsConfigurationError(",
        "    url,",
        "    $.NSWorkspaceLaunchWithoutActivation | $.NSWorkspaceLaunchAndHide,",
        "    $.NSDictionary.dictionary,",
        "    Ref()",
        "  );",
        "  if (!app || app.isNil() || !Number(app.processIdentifier)) {",
        '    $.NSFileHandle.fileHandleWithStandardOutput.writeData($("failed:launch\\n").dataUsingEncoding($.NSUTF8StringEncoding));',
        "    return;",
        "  }",
        "  var ld = app.launchDate;",
        "  var startedMs = ld && !ld.isNil() ? Number(ld.timeIntervalSince1970) * 1000 : before;",
        '  var launchedPath = app.bundleURL && !app.bundleURL.isNil() ? ObjC.unwrap(app.bundleURL.path) : "";',
        '  var normApp = appPath.replace(/\\/+$/, "");',
        '  var normLaunched = launchedPath.replace(/\\/+$/, "");',
        "  if (!(startedMs >= before - 2000) || (normLaunched && normLaunched !== normApp)) {",
        '    $.NSFileHandle.fileHandleWithStandardOutput.writeData($("already_running\\n").dataUsingEncoding($.NSUTF8StringEncoding));',
        "    return;",
        "  }",
        '  $.NSFileHandle.fileHandleWithStandardOutput.writeData($("started\\n").dataUsingEncoding($.NSUTF8StringEncoding));',
        "  delay(waitSec);",
        "  if (!app.terminated) {",
        "    var t = app.terminate;",
        '    if (typeof t === "function") t.call(app);',
        "  }",
        "}",
      ].join("\n");
      return new Promise<SilentDesktopSessionResult>((resolve) => {
        const child = spawn(
          "/usr/bin/osascript",
          ["-l", "JavaScript", "-e", jxa, appPath, opts.bundleId ?? "", String(closeAfterSec)],
          {
            detached: true,
            stdio: ["ignore", "pipe", "ignore"],
          },
        );
        let output = "";
        let settled = false;
        const finish = (fallbackErr?: string) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          child.stdout?.destroy();
          child.unref();
          const line = output.split(/\r?\n/)[0]?.trim() ?? "";
          if (line === "already_running") {
            resolve({ status: "already_running", detail: "桌面端已在运行，已跳过" });
          } else if (line === "started") {
            resolve({
              status: "started_and_scheduled_close",
              detail: `已后台静默唤起 ${opts.appName}，${closeAfterSec} 秒后自动关闭`,
            });
          } else {
            resolve({
              status: "failed",
              detail: line || fallbackErr || "静默唤起失败",
            });
          }
        };
        const timer = setTimeout(() => finish("timeout"), 15_000);
        child.once("error", (err) => finish(err.message));
        child.stdout?.on("data", (chunk: Buffer | string) => {
          output += String(chunk);
          if (output.includes("\n")) finish();
        });
        child.once("close", () => finish());
      });
    },
  },

  apps: {
    trae: {
      findResourcesDir(
        env: NodeJS.ProcessEnv = process.env,
        exists: (p: string) => boolean = existsSync,
      ): string | null {
        const candidates: string[] = [];
        if (env.CORTEX_TRAE_APP) candidates.push(env.CORTEX_TRAE_APP);
        const home = getHome(env);
        candidates.push(
          "/Applications/Trae CN.app",
          "/Applications/Trae.app",
          path.posix.join(home, "Applications", "Trae CN.app"),
          path.posix.join(home, "Applications", "Trae.app"),
        );
        for (const c of candidates) {
          const resDir = path.posix.join(c, "Contents", "Resources");
          if (exists(path.posix.join(resDir, "app", "product.json"))) return resDir;
          if (exists(path.posix.join(c, "app", "product.json"))) return c;
        }
        return null;
      },
      findDataDir(
        env: NodeJS.ProcessEnv = process.env,
        exists: (p: string) => boolean = existsSync,
      ): string | null {
        if (env.CORTEX_TRAE_DATA_DIR && exists(env.CORTEX_TRAE_DATA_DIR)) {
          return env.CORTEX_TRAE_DATA_DIR;
        }
        const home = getHome(env);
        const candidates = [
          path.posix.join(home, "Library", "Application Support", "Trae CN"),
          path.posix.join(home, "Library", "Application Support", "Trae"),
        ];
        for (const dir of candidates) {
          if (exists(path.posix.join(dir, "User", "globalStorage", "storage.json"))) return dir;
        }
        return candidates.find((d) => exists(d)) ?? null;
      },
      findElectronBin(
        env: NodeJS.ProcessEnv = process.env,
        exists: (p: string) => boolean = existsSync,
      ): string | null {
        if (env.CORTEX_TRAE_ELECTRON_BIN && exists(env.CORTEX_TRAE_ELECTRON_BIN)) {
          return env.CORTEX_TRAE_ELECTRON_BIN;
        }
        const home = getHome(env);
        const candidates = [
          "/Applications/Trae CN.app/Contents/MacOS/Electron",
          "/Applications/Trae.app/Contents/MacOS/Electron",
          path.posix.join(home, "Applications", "Trae CN.app", "Contents", "MacOS", "Electron"),
          path.posix.join(home, "Applications", "Trae.app", "Contents", "MacOS", "Electron"),
        ];
        return candidates.find((p) => exists(p)) ?? null;
      },
    },

    phanthy: {
      getCodeoBinCandidates(env: NodeJS.ProcessEnv = process.env): string[] {
        const home = getHome(env);
        return [
          "/Applications/PhanthyWork.app/Contents/MacOS/phanthy-codeo",
          path.posix.join(home, "Applications", "PhanthyWork.app", "Contents", "MacOS", "phanthy-codeo"),
          path.posix.join(home, ".bun", "bin", "phanthy-codeo"),
          "/opt/homebrew/bin/phanthy-codeo",
          "/usr/local/bin/phanthy-codeo",
          "phanthy-codeo",
        ];
      },
      resolveCodeoInApp(appRoot: string): string {
        return path.posix.join(appRoot, "Contents", "MacOS", "phanthy-codeo");
      },
      getDesktopAppCandidates(env: NodeJS.ProcessEnv = process.env): string[] {
        const home = getHome(env);
        return [
          env.CORTEX_PHANTHY_APP?.trim() || "",
          "/Applications/PhanthyWork.app",
          path.posix.join(home, "Applications", "PhanthyWork.app"),
        ].filter(Boolean);
      },
      defaultMirrorDbPath(env: NodeJS.ProcessEnv = process.env): string {
        const custom = env.CORTEX_PHANTHY_CODEO_DB?.trim();
        if (custom) return custom;
        const dataHome = env.XDG_DATA_HOME?.trim() || path.posix.join(getHome(env), ".local", "share");
        return path.posix.join(dataHome, "phanthy-codeo", "opencode.db");
      },
      async readSystemCredentialPayloads(
        configDir: string,
        opts?: { skipKeychain?: boolean },
      ): Promise<string[]> {
        if (opts?.skipKeychain) return [];
        const hash = createHash("sha256").update(configDir).digest("hex").slice(0, 8);
        const services = process.env.PHANTHY_CONFIG_DIR
          ? [`phanthy code-credentials-${hash}`]
          : [`phanthy code-credentials-${hash}`, "phanthy code-credentials"];
        const account =
          process.env.USER ||
          (() => {
            try {
              return os.userInfo().username;
            } catch {
              return process.env.USERNAME || "claude-code-user";
            }
          })();
        const out: string[] = [];
        for (const service of services) {
          try {
            const { stdout } = await execFileAsync(
              "/usr/bin/security",
              ["find-generic-password", "-a", account, "-w", "-s", service],
              { timeout: 5_000 },
            );
            if (stdout.trim()) out.push(stdout);
          } catch {
            // try next
          }
        }
        return out;
      },
      listSidecarListeningPorts(): Promise<ListeningProcessPort[]> {
        return listDarwinListeningPortsByProcess(
          /\/PhanthyWork\.app\/Contents\/MacOS\/claude-sidecar$/,
        );
      },
    },

    lobsterai: {
      getDataDir(env: NodeJS.ProcessEnv = process.env): string | null {
        if (env.CORTEX_LOBSTERAI_DATA_DIR) return env.CORTEX_LOBSTERAI_DATA_DIR;
        return path.posix.join(getHome(env), "Library", "Application Support", "LobsterAI");
      },
      readDesktopVersion(
        loopbackAppVersion?: string,
        exists: (p: string) => boolean = existsSync,
      ): string {
        if (loopbackAppVersion && loopbackAppVersion.trim()) {
          return loopbackAppVersion.trim().slice(0, 64);
        }
        for (const app of [
          "/Applications/LobsterAI.app",
          path.posix.join(os.homedir(), "Applications", "LobsterAI.app"),
        ]) {
          const plist = path.posix.join(app, "Contents", "Info.plist");
          if (!exists(plist)) continue;
          try {
            const xml = readFileSync(plist, "utf8");
            const m = /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/.exec(
              xml,
            );
            if (m?.[1]) return m[1].trim();
          } catch {
            // continue
          }
        }
        return "0.0.0";
      },
      listDesktopListeningPorts(): Promise<ListeningProcessPort[]> {
        return listDarwinListeningPortsByProcess(/\/LobsterAI\.app\//i);
      },
      listDshListeningPorts(): Promise<ListeningProcessPort[]> {
        return listDarwinListeningPortsByProcess(/lobsterai|dsh/i);
      },
    },

    workbuddy: {
      getCliCandidates(overridePath?: string, env: NodeJS.ProcessEnv = process.env): string[] {
        const home = getHome(env);
        const candidates = new Set<string>();
        const add = (p?: string) => {
          const t = p?.trim();
          if (t) candidates.add(t);
        };
        add(overridePath);
        add(env.CORTEX_CODEBUDDY_CLI);
        add("/opt/homebrew/bin/codebuddy");
        add("/usr/local/bin/codebuddy");
        add(path.posix.join(home, ".npm-global", "bin", "codebuddy"));
        add(path.posix.join(home, ".local", "bin", "codebuddy"));
        for (const dir of (env.PATH || "").split(":")) {
          if (!dir) continue;
          add(path.posix.join(dir, "codebuddy"));
        }
        return [...candidates];
      },
      getProductJsonCandidates(cliPath: string): string[] {
        const candidates: string[] = [];
        try {
          const real = realpathSync(cliPath);
          candidates.push(path.posix.join(path.posix.dirname(real), "..", "product.json"));
          candidates.push(path.posix.join(path.posix.dirname(real), "product.json"));
        } catch {
          // ignore
        }
        candidates.push(
          path.posix.join(path.posix.dirname(cliPath), "..", "product.json"),
          path.posix.join(
            path.posix.dirname(cliPath),
            "node_modules",
            "@tencent-ai",
            "codebuddy-code",
            "product.json",
          ),
        );
        return candidates;
      },
    },

    antigravity: {
      locateBinary(
        override?: string,
        env: NodeJS.ProcessEnv = process.env,
        exists: (p: string) => boolean = existsSync,
      ): string | undefined {
        const explicit = override?.trim() || env.CORTEX_ANTIGRAVITY_BIN?.trim();
        if (explicit) return exists(explicit) ? explicit : undefined;
        const fromPath = findExecutableInPosixPath(["agy"], env, exists);
        if (fromPath) return fromPath;
        const home = getHome(env);
        const candidates = [
          home ? path.posix.join(home, ".local", "bin", "agy") : "",
          "/opt/homebrew/bin/agy",
          "/usr/local/bin/agy",
          "/usr/bin/agy",
        ].filter(Boolean);
        return candidates.find((c) => exists(c));
      },
    },

    codex: {
      locateBinary(
        override?: string,
        env: NodeJS.ProcessEnv = process.env,
        exists: (p: string) => boolean = existsSync,
      ): string {
        if (override?.trim()) return override.trim();
        const fromPath = findExecutableInPosixPath(["codex"], env, exists);
        if (fromPath) return fromPath;
        const candidates = [
          "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
          "/opt/homebrew/bin/codex",
          "/usr/local/bin/codex",
        ];
        return candidates.find((c) => exists(c)) ?? "codex";
      },
    },
  },

  service: {
    async install(ctx: ServiceContext): Promise<void> {
      const plistPath = darwinPlistPath();
      mkdirSync(path.posix.dirname(plistPath), { recursive: true });
      writeFileSync(plistPath, renderDarwinPlist(ctx), "utf8");
      const domain = `gui/${darwinUid()}`;
      runCmd("launchctl", ["bootout", `${domain}/${DARWIN_LABEL}`], true);
      runCmd("launchctl", ["enable", `${domain}/${DARWIN_LABEL}`], true);
      runCmd("launchctl", ["bootstrap", domain, plistPath]);
      runCmd("launchctl", ["kickstart", "-k", `${domain}/${DARWIN_LABEL}`]);
      const ok = await ctx.waitHealthy(ctx.port);
      console.log(`Installed macOS LaunchAgent: ${plistPath}`);
      console.log(`Log file: ${ctx.logPath}`);
      console.log(
        ok
          ? `Status: running (http://127.0.0.1:${ctx.port}/admin)`
          : `Status: started (check ${ctx.logPath})`,
      );
    },
    async uninstall(): Promise<void> {
      const plistPath = darwinPlistPath();
      const domain = `gui/${darwinUid()}`;
      runCmd("launchctl", ["bootout", `${domain}/${DARWIN_LABEL}`], true);
      if (existsSync(plistPath)) unlinkSync(plistPath);
      console.log(`Uninstalled macOS LaunchAgent: ${DARWIN_LABEL}`);
    },
    async stop(): Promise<void> {
      const domain = `gui/${darwinUid()}`;
      runCmd("launchctl", ["bootout", `${domain}/${DARWIN_LABEL}`], true);
      console.log(`Stopped macOS LaunchAgent: ${DARWIN_LABEL}`);
    },
    async restart(ctx: ServiceContext): Promise<void> {
      const plistPath = darwinPlistPath();
      const domain = `gui/${darwinUid()}`;
      if (!existsSync(plistPath)) {
        throw new Error("Service is not installed. Run `npm run service:install` first.");
      }
      const res = runCmd("launchctl", ["kickstart", "-k", `${domain}/${DARWIN_LABEL}`], true);
      if (!res.ok) {
        runCmd("launchctl", ["enable", `${domain}/${DARWIN_LABEL}`], true);
        runCmd("launchctl", ["bootstrap", domain, plistPath]);
        runCmd("launchctl", ["kickstart", "-k", `${domain}/${DARWIN_LABEL}`]);
      }
      const ok = await ctx.waitHealthy(ctx.port);
      console.log(
        ok ? `Restarted Cortex (http://127.0.0.1:${ctx.port}/admin)` : `Restarted; check ${ctx.logPath}`,
      );
    },
    async status(ctx: ServiceContext): Promise<void> {
      const plistPath = darwinPlistPath();
      const healthy = await ctx.probeHealth(ctx.port);
      const installed = existsSync(plistPath);
      const domain = `gui/${darwinUid()}`;
      const info = runCmd("launchctl", ["print", `${domain}/${DARWIN_LABEL}`], true);
      const pidMatch = info.out.match(/\bpid = (\d+)/);
      const stateMatch = info.out.match(/\bstate = ([^\n]+)/);
      console.log("Platform: macOS (launchd)");
      console.log(`Installed: ${installed ? "yes" : "no"} (${plistPath})`);
      console.log(
        `Service state: ${info.ok ? `${stateMatch?.[1]?.trim() || "loaded"}${pidMatch ? ` (pid ${pidMatch[1]})` : ""}` : "not loaded"}`,
      );
      console.log(`Healthz (:${ctx.port}): ${healthy ? "ok" : "unreachable"}`);
      console.log(`Log file: ${ctx.logPath}`);
    },
  },
};
