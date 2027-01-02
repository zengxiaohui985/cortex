import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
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

const WIN_TASK_NAME = "CortexGateway";
const WIN_STOP_FLAG = "cortex-service.stop";
let lastKnownPhanthyDir: string | null = null;

function getWinHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.USERPROFILE || env.HOME || os.homedir();
}

function getLocalAppData(env: NodeJS.ProcessEnv = process.env): string {
  return env.LOCALAPPDATA || path.win32.join(getWinHome(env), "AppData", "Local");
}

function getAppData(env: NodeJS.ProcessEnv = process.env): string {
  return env.APPDATA || path.win32.join(getWinHome(env), "AppData", "Roaming");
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

function findExecutableInWinPath(
  baseNames: string[],
  env: NodeJS.ProcessEnv = process.env,
  exists: (p: string) => boolean = existsSync,
): string | undefined {
  const pathVal = env.PATH || env.Path || "";
  for (const dir of pathVal.split(";").filter(Boolean)) {
    for (const name of baseNames) {
      const full = path.win32.join(dir, name);
      if (exists(full)) return full;
    }
  }
  return undefined;
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function resolveNpmCmdShimTarget(binPath: string): string | null {
  if (!/\.(?:cmd|bat)$/i.test(binPath) || !existsSync(binPath)) return null;
  try {
    const raw = readFileSync(binPath, "utf8");
    const m = /"(?:%~dp0|%dp0%)\\([^"\r\n]+?\.(?:mjs|cjs|js))"/i.exec(raw);
    if (!m?.[1]) return null;
    const rel = m[1].replaceAll("/", "\\");
    const candidate = path.win32.resolve(path.win32.dirname(binPath), rel);
    return existsSync(candidate) ? candidate : null;
  } catch {
    return null;
  }
}

function quoteWinCmdArg(arg: string, isExecutable: boolean): string {
  if (isExecutable) {
    if (/[%"\r\n\0]/.test(arg)) {
      throw new Error("Windows batch 可执行路径包含非法字符");
    }
    return arg.length === 0 || /[ \t&|<>^()!]/.test(arg) ? `"${arg}"` : arg;
  }
  if (arg.length > 0 && /^[A-Za-z0-9._:/\\=@,+~-]+$/.test(arg)) {
    return arg;
  }
  if (arg.length === 0) {
    return '""';
  }
  if (!/[%"!]/.test(arg)) {
    return `"${arg.replace(/(\\*)$/, "$1$1")}"`;
  }
  // Neutralize %, !, " outside double quotes while keeping spaces and &|<>^() safely quoted.
  let out = "";
  let chunk = "";
  const flushChunk = () => {
    if (!chunk) return;
    out += `"${chunk.replace(/(\\*)$/, "$1$1")}"`;
    chunk = "";
  };
  let i = 0;
  while (i < arg.length) {
    const ch = arg[i];
    if (ch === "%" || ch === "!") {
      flushChunk();
      out += `^${ch}`;
      i += 1;
      continue;
    }
    if (ch === '"') {
      // Pull any trailing backslashes out of `chunk` so CRT gets 2k+1 backslashes before `"`.
      let bsCount = 0;
      while (bsCount < chunk.length && chunk[chunk.length - 1 - bsCount] === "\\") {
        bsCount += 1;
      }
      if (bsCount > 0) chunk = chunk.slice(0, -bsCount);
      flushChunk();
      out += `${"\\".repeat(bsCount * 2)}\\^"`;
      i += 1;
      continue;
    }
    chunk += ch;
    i += 1;
  }
  flushChunk();
  return out || '""';
}

function resolveWinSystemExe(exeName: string, env: NodeJS.ProcessEnv = process.env): string {
  const sysRoot = env.SystemRoot || env.windir || "C:\\Windows";
  const candidates =
    exeName.toLowerCase() === "powershell.exe"
      ? [path.win32.join(sysRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")]
      : [path.win32.join(sysRoot, "System32", exeName)];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return exeName;
}

function encodePowerShellUtf8(script: string): string {
  const full = [
    "[Console]::InputEncoding = [System.Text.Encoding]::UTF8;",
    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8;",
    "$OutputEncoding = [System.Text.Encoding]::UTF8;",
    script,
  ].join("\n");
  return Buffer.from(full, "utf16le").toString("base64");
}

function runCmd(
  cmd: string,
  args: string[],
  allowFail = false,
  timeout = 8_000,
): { ok: boolean; out: string } {
  try {
    const out = execFileSync(cmd, args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      timeout,
      killSignal: "SIGKILL",
    });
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

function runPowerShellWithStdin(script: string, stdinData: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const encoded = encodePowerShellUtf8(script);
    const child = spawn(
      resolveWinSystemExe("powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
      {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      },
    );
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore
      }
      reject(new Error("PowerShell DPAPI timed out"));
    }, 8_000);
    child.stdout.on("data", (c: Buffer) => {
      stdout += c.toString("utf8");
    });
    child.stderr.on("data", (c: Buffer) => {
      stderr += c.toString("utf8");
    });
    child.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve(stdout.trim());
      } else {
        reject(new Error(stderr.trim() || `powershell exited with code ${code}`));
      }
    });
    child.stdin.end(stdinData, "utf8");
  });
}

async function listWinListeningPortsByProcessNames(
  processNames: string[],
  pathMatch?: RegExp,
): Promise<ListeningProcessPort[]> {
  if (processNames.length === 0) return [];
  // 1. Enumerate LISTENING sockets first (~30ms) so PowerShell only inspects active listener PIDs.
  let netOut = "";
  try {
    const r = await execFileAsync("netstat.exe", ["-ano", "-p", "tcp"], {
      timeout: 4_000,
      windowsHide: true,
    });
    netOut = r.stdout;
  } catch {
    return [];
  }
  const rawEntries: Array<{ pid: number; address: string; port: number }> = [];
  for (const line of netOut.split(/\r?\n/)) {
    if (!/LISTENING/i.test(line)) continue;
    const parts = line.trim().split(/\s+/);
    if (parts.length < 5) continue;
    const pid = Number(parts[parts.length - 1]);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    const local = parts[1];
    const colon = local.lastIndexOf(":");
    if (colon <= 0) continue;
    const address = local.slice(0, colon);
    const port = Number(local.slice(colon + 1));
    if (Number.isInteger(port) && port > 0 && port <= 65535) {
      rawEntries.push({ pid, address, port });
    }
  }
  if (rawEntries.length === 0) return [];
  const listeningPids = [...new Set(rawEntries.map((e) => e.pid))];
  const namesExpr = processNames
    .map((n) => `'${n.replaceAll("'", "''")}'`)
    .join(", ");
  const filterExpr = listeningPids.map((id) => `ProcessId=${id}`).join(" OR ");
  const psScript = `
    $me = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $names = @(${namesExpr})
    $cims = @(Get-CimInstance Win32_Process -Filter "${filterExpr}" -ErrorAction SilentlyContinue)
    foreach ($cim in $cims) {
      try {
        $base = [System.IO.Path]::GetFileNameWithoutExtension([string]$cim.Name)
        if ($names -notcontains $base) { continue }
        $owner = Invoke-CimMethod -InputObject $cim -MethodName GetOwnerSid -ErrorAction Stop
        if ($owner.Sid -eq $me -and $cim.ExecutablePath) { "$($cim.ProcessId)|$($cim.ExecutablePath)" }
      } catch {}
    }
  `;
  let procOut = "";
  try {
    const r = await execFileAsync(
      resolveWinSystemExe("powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", encodePowerShellUtf8(psScript)],
      {
        timeout: 8_000,
        windowsHide: true,
      },
    );
    procOut = r.stdout;
  } catch {
    return [];
  }
  const pathByPid = new Map<number, string>();
  for (const line of procOut.split(/\r?\n/)) {
    const idx = line.indexOf("|");
    if (idx <= 0) continue;
    const pid = Number(line.slice(0, idx).trim());
    const p = line.slice(idx + 1).trim();
    if (pid > 0 && (!pathMatch || pathMatch.test(p))) {
      pathByPid.set(pid, p);
    }
  }
  if (pathByPid.size === 0) return [];
  const out: ListeningProcessPort[] = [];
  for (const e of rawEntries) {
    const comm = pathByPid.get(e.pid);
    if (comm) {
      out.push({ pid: e.pid, comm, address: e.address, port: e.port });
    }
  }
  return out;
}

function getWinStartupVbsPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.win32.join(
    getAppData(env),
    "Microsoft",
    "Windows",
    "Start Menu",
    "Programs",
    "Startup",
    `${WIN_TASK_NAME}.vbs`,
  );
}

function launchWindowsServiceHidden(vbsPath: string): void {
  const child = spawn(resolveWinSystemExe("wscript.exe"), [vbsPath], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.unref();
}

function renderWindowsServiceScripts(ctx: ServiceContext): {
  cmdPath: string;
  vbsPath: string;
  startupVbsPath: string;
  stopFlagPath: string;
} {
  const cmdPath = path.join(ctx.dataDir, "cortex-service.cmd");
  const vbsPath = path.join(ctx.dataDir, "cortex-service.vbs");
  const startupVbsPath = getWinStartupVbsPath();
  const stopFlagPath = path.join(ctx.dataDir, WIN_STOP_FLAG);
  const rawPort = process.env.CORTEX_PORT?.trim();
  const portLine = rawPort && /^\d+$/.test(rawPort) ? `set CORTEX_PORT=${rawPort}\r\n` : "";
  const cmdContent = [
    "@echo off",
    "setlocal",
    `cd /d "${ctx.root}"`,
    portLine.trimEnd(),
    `if exist "${stopFlagPath}" del /f /q "${stopFlagPath}"`,
    ":loop",
    `"${ctx.nodeBin}" --env-file-if-exists=.env "${ctx.entry}" >> "${ctx.logPath}" 2>&1`,
    `set "EXIT_CODE=%ERRORLEVEL%"`,
    `if exist "${stopFlagPath}" goto done`,
    `if "%EXIT_CODE%"=="0" goto done`,
    `echo [%DATE% %TIME%] Cortex exited with code %EXIT_CODE%; restarting in 3s... >> "${ctx.logPath}"`,
    "timeout /t 3 /nobreak > nul",
    "goto loop",
    ":done",
    `if exist "${stopFlagPath}" del /f /q "${stopFlagPath}"`,
    "exit /b 0",
  ]
    .filter(Boolean)
    .join("\r\n");

  const vbsContent = `Set WshShell = CreateObject("WScript.Shell")\r\nWshShell.Run "cmd.exe /d /c """ & "${cmdPath}" & """", 0, False\r\n`;
  writeFileSync(cmdPath, cmdContent + "\r\n", "utf8");
  writeFileSync(vbsPath, vbsContent, "utf8");
  mkdirSync(path.dirname(startupVbsPath), { recursive: true });
  writeFileSync(startupVbsPath, vbsContent, "utf8");
  return { cmdPath, vbsPath, startupVbsPath, stopFlagPath };
}

function listWinPortListenerPids(port: number): number[] {
  const res = runCmd(resolveWinSystemExe("netstat.exe"), ["-ano", "-p", "tcp"], true, 4_000);
  if (!res.out) return [];
  const pids = new Set<number>();
  const portSuffixRe = new RegExp(`:${port}$`);
  for (const line of res.out.split(/\r?\n/)) {
    if (!/LISTENING/i.test(line)) continue;
    const parts = line.trim().split(/\s+/);
    if (parts.length < 5) continue;
    if (!portSuffixRe.test(parts[1])) continue;
    const pid = Number(parts[parts.length - 1]);
    if (Number.isInteger(pid) && pid > 0) pids.add(pid);
  }
  return [...pids];
}

function stopWindowsGatewayProcesses(dataDir: string, port: number): void {
  const stopFlagPath = path.join(dataDir, WIN_STOP_FLAG);
  const cmdPath = path.win32.resolve(dataDir, "cortex-service.cmd").toLowerCase();
  try {
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(stopFlagPath, "stop\n", "utf8");
  } catch {
    // ignore
  }
  const listenerPids = listWinPortListenerPids(port);
  const pidFilter = listenerPids.map((id) => `ProcessId=${id}`).join(" OR ");
  const cmdLiteral = cmdPath.replaceAll("'", "''");
  const psLines = [
    "$ErrorActionPreference = 'SilentlyContinue';",
    ...(pidFilter
      ? [
          `$listeners = @(Get-CimInstance Win32_Process -Filter "${pidFilter}");`,
          `foreach ($proc in $listeners) {`,
          `  if ($proc.ProcessId -ne $PID -and $proc.ProcessId -ne ${process.pid} -and $proc.CommandLine -match 'apps[/\\\\]gateway[/\\\\]src[/\\\\]main\\.ts') {`,
          `    Stop-Process -Id $proc.ProcessId -Force;`,
          `  }`,
          `}`,
        ]
      : []),
    `$targetCmd = '${cmdLiteral}';`,
    `Get-CimInstance Win32_Process -Filter "Name='cmd.exe'" |`,
    `  Where-Object { $_.CommandLine -and $_.CommandLine.ToLowerInvariant().Contains($targetCmd) } |`,
    `  ForEach-Object { Stop-Process -Id $_.ProcessId -Force };`,
  ];
  const psRes = runCmd(
    resolveWinSystemExe("powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", encodePowerShellUtf8(psLines.join("\n"))],
    true,
    6_000,
  );
  if (!psRes.ok && listenerPids.length > 0) {
    for (const pid of listenerPids) {
      if (pid === process.pid) continue;
      runCmd(resolveWinSystemExe("taskkill.exe"), ["/PID", String(pid), "/T", "/F"], true, 3_000);
    }
  }
}

export const win32PlatformAdapter: PlatformAdapter = {
  id: "win32",
  displayName: "Windows",
  traeOsInfo: "windows",
  lobsterPlatform: "win32",
  keyVaultLabel: "Windows DPAPI",

  fs: {
    pathsEqual(a: string, b: string): boolean {
      return a.toLowerCase() === b.toLowerCase();
    },
    assertFileOwner(): void {
      // NTFS ACLs are enforced by Windows; POSIX numeric uid checks do not apply.
    },
    async replaceFileAtomic(tmpPath: string, targetPath: string): Promise<void> {
      const delays = [20, 50, 120];
      for (let i = 0; ; i += 1) {
        try {
          await fs.rename(tmpPath, targetPath);
          return;
        } catch (err) {
          const code = (err as { code?: string })?.code;
          if ((code === "EPERM" || code === "EACCES" || code === "EBUSY") && i < delays.length) {
            await new Promise((r) => setTimeout(r, delays[i]));
            continue;
          }
          await fs.rm(tmpPath, { force: true }).catch(() => {});
          throw err;
        }
      }
    },
    replaceFileAtomicSync(tmpPath: string, targetPath: string, fallbackContent?: string): void {
      const delays = [15, 40, 100];
      for (let i = 0; i <= delays.length; i += 1) {
        try {
          renameSync(tmpPath, targetPath);
          return;
        } catch (err) {
          const code = (err as { code?: string })?.code;
          if ((code === "EPERM" || code === "EACCES" || code === "EBUSY") && i < delays.length) {
            sleepSync(delays[i]);
            continue;
          }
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
      }
    },
  },

  workspace: {
    pathSep: "\\",
    normalizePath(p: string): string {
      const stripped = p.trim().replace(/^\\\\\?\\(?:UNC\\)?/i, (m) => (m.toUpperCase().endsWith("UNC\\") ? "\\\\" : ""));
      return path.win32.resolve(stripped).replace(/[\\/]+$/, "").toLowerCase();
    },
    isBlockedExact(normalizedPath: string): boolean {
      return /^([a-z]:)\\?$/i.test(normalizedPath) || normalizedPath.startsWith("\\\\");
    },
    getBlockedPrefixes(homeDir: string, env: NodeJS.ProcessEnv = process.env): string[] {
      const appData = env.APPDATA || path.win32.join(homeDir, "AppData", "Roaming");
      const localAppData = env.LOCALAPPDATA || path.win32.join(homeDir, "AppData", "Local");
      const winDir = env.SystemRoot || env.WINDIR || "C:\\Windows";
      const pfDir = env.ProgramFiles || "C:\\Program Files";
      const pf86Dir = env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
      const progData = env.ProgramData || "C:\\ProgramData";
      return [
        ...new Set([
          "C:\\Windows",
          "C:\\Program Files",
          "C:\\Program Files (x86)",
          winDir,
          pfDir,
          pf86Dir,
          progData,
          appData,
          localAppData,
          path.win32.join(homeDir, ".ssh"),
          path.win32.join(homeDir, ".aws"),
          path.win32.join(homeDir, ".gnupg"),
          path.win32.join(homeDir, ".kube"),
          path.win32.join(homeDir, ".docker"),
          path.win32.join(homeDir, ".codex"),
          path.win32.join(homeDir, ".phanthy-code"),
          path.win32.join(homeDir, ".gemini"),
          path.win32.join(homeDir, ".codebuddy-intl"),
          path.win32.join(appData, "Microsoft", "Protect"),
        ]),
      ];
    },
  },

  keyVault: {
    async readMasterKey(
      keyFilePath: string,
      env: NodeJS.ProcessEnv = process.env,
    ): Promise<Buffer | null> {
      if (env.CORTEX_DISABLE_KEYCHAIN) return null;
      const dpapiPath = `${keyFilePath}.dpapi`;
      if (!existsSync(dpapiPath)) return null;
      const cipherB64 = (await fs.readFile(dpapiPath, "utf8")).trim();
      if (!cipherB64) {
        throw new Error(`Windows DPAPI 密钥文件为空或已损坏: ${dpapiPath}`);
      }
      // Pass ciphertext via stdin (never argv).
      const script = [
        "Add-Type -AssemblyName System.Security;",
        "$in = [Console]::In.ReadToEnd().Trim();",
        "$bytes = [Convert]::FromBase64String($in);",
        "$plain = [System.Security.Cryptography.ProtectedData]::Unprotect($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser);",
        "[Console]::Out.Write([System.Text.Encoding]::UTF8.GetString($plain));",
      ].join(" ");
      const hex = await runPowerShellWithStdin(script, cipherB64);
      if (/^[0-9a-f]{64}$/i.test(hex)) {
        return Buffer.from(hex, "hex");
      }
      throw new Error(`Windows DPAPI 解密返回非法主密钥: ${dpapiPath}`);
    },
    async writeMasterKey(
      keyFilePath: string,
      key: Buffer,
      env: NodeJS.ProcessEnv = process.env,
    ): Promise<boolean> {
      if (env.CORTEX_DISABLE_KEYCHAIN) return false;
      const dpapiPath = `${keyFilePath}.dpapi`;
      try {
        // Pass plaintext hex via stdin (never argv).
        const script = [
          "Add-Type -AssemblyName System.Security;",
          "$in = [Console]::In.ReadToEnd().Trim();",
          "$bytes = [System.Text.Encoding]::UTF8.GetBytes($in);",
          "$enc = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser);",
          "[Console]::Out.Write([Convert]::ToBase64String($enc));",
        ].join(" ");
        const cipherB64 = await runPowerShellWithStdin(script, key.toString("hex"));
        if (!cipherB64) return false;
        await fs.mkdir(path.dirname(dpapiPath), { recursive: true });
        await fs.writeFile(dpapiPath, cipherB64, "utf8");
        return true;
      } catch {
        return false;
      }
    },
  },

  cli: {
    resolveCommandInvocation(
      bin: string,
      args: string[],
      env: NodeJS.ProcessEnv = process.env,
    ) {
      for (const arg of args) {
        if (/[\r\n\0]/.test(arg)) {
          throw new Error("CLI 参数包含非法控制字符");
        }
      }
      if (/\.(?:cmd|bat)$/i.test(bin)) {
        const directTarget = resolveNpmCmdShimTarget(bin);
        if (directTarget) {
          return {
            command: process.execPath,
            args: [directTarget, ...args],
            windowsHide: true,
          };
        }
        const cmdLine = [quoteWinCmdArg(bin, true), ...args.map((a) => quoteWinCmdArg(a, false))].join(
          " ",
        );
        return {
          command: env.ComSpec || env.COMSPEC || "cmd.exe",
          args: ["/d", "/s", "/c", `"${cmdLine}"`],
          windowsHide: true,
          windowsVerbatimArguments: true,
        };
      }
      return { command: bin, args, windowsHide: true };
    },
    findExecutableInPath: findExecutableInWinPath,
    resolveNodeBinary(): string {
      return process.execPath;
    },
    buildServicePathEnv(nodeBin: string, env: NodeJS.ProcessEnv = process.env): string {
      const parts: string[] = [];
      const add = (p: string | undefined) => {
        if (p && !parts.includes(p)) parts.push(p);
      };
      add(path.dirname(nodeBin));
      for (const p of (env.PATH || env.Path || "").split(";")) {
        if (!p || isTransientPath(p)) continue;
        add(p);
      }
      return parts.join(";");
    },
  },

  process: {
    guiSpawnOptions: { detached: false, windowsHide: false },
    baseSystemEnvKeys: [
      "PATH",
      "Path",
      "HOME",
      "USERPROFILE",
      "HOMEDRIVE",
      "HOMEPATH",
      "APPDATA",
      "LOCALAPPDATA",
      "TEMP",
      "TMP",
      "SYSTEMROOT",
      "SystemRoot",
      "WINDIR",
      "COMSPEC",
      "ComSpec",
      "PATHEXT",
      "XDG_CONFIG_HOME",
      "XDG_DATA_HOME",
      "XDG_CACHE_HOME",
    ],
    async listLoopbackListeningPorts(): Promise<number[]> {
      let netOut = "";
      try {
        const r = await execFileAsync("netstat.exe", ["-ano", "-p", "tcp"], {
          timeout: 4_000,
          windowsHide: true,
        });
        netOut = r.stdout;
      } catch {
        return [];
      }
      const ports: number[] = [];
      for (const line of netOut.split(/\r?\n/)) {
        if (!/LISTENING/i.test(line)) continue;
        const m = /\b127\.0\.0\.1:(\d+)\b/.exec(line);
        if (!m) continue;
        const p = Number(m[1]);
        if (Number.isInteger(p) && p > 0 && p <= 65535 && !ports.includes(p)) {
          ports.push(p);
        }
      }
      return ports;
    },
    killProcessTree(pid: number): void {
      if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) return;
      try {
        execFileSync(resolveWinSystemExe("taskkill.exe"), ["/PID", String(pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
        });
      } catch {
        try {
          process.kill(pid, "SIGKILL");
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
      const appData = path.win32.join(homeDir, "AppData", "Roaming");
      const localAppData = path.win32.join(homeDir, "AppData", "Local");
      if (opts?.ensureDirs) {
        mkdirSync(appData, { recursive: true });
        mkdirSync(localAppData, { recursive: true });
      }
      return {
        ...baseEnv,
        HOME: homeDir,
        USERPROFILE: homeDir,
        APPDATA: appData,
        LOCALAPPDATA: localAppData,
      };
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
      const outFd = openSync(opts.stdoutPath, "a", 0o600);
      const errFd = openSync(opts.stderrPath, "a", 0o600);
      try {
        const child = spawn(binPath, args, {
          env: opts.env,
          cwd: opts.cwd,
          stdio: ["ignore", outFd, errFd],
          detached: false,
          windowsHide: opts.mode === "background",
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
      const reqEsc = requiredArg.replaceAll("'", "''");
      const excEsc = excludeArg.replaceAll("'", "''");
      const ps = [
        `$req = '${reqEsc}'.ToLowerInvariant();`,
        `$exc = '${excEsc}'.ToLowerInvariant();`,
        "$p = Get-CimInstance Win32_Process | Where-Object {",
        `  if ($_.ProcessId -eq $PID -or $_.ProcessId -eq ${process.pid}) { return $false }`,
        "  $c = [string]$_.CommandLine;",
        "  if (-not $c) { return $false }",
        "  $cl = $c.ToLowerInvariant();",
        "  return $cl.Contains($req) -and ($exc -eq '' -or -not $cl.Contains($exc)) -and -not $cl.Contains('crashpad');",
        "} | Select-Object -First 1 -ExpandProperty ProcessId;",
        "if ($p) { Write-Output $p }",
      ].join("\n");
      try {
        const { stdout } = await execFileAsync(
          resolveWinSystemExe("powershell.exe"),
          ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand", encodePowerShellUtf8(ps)],
          { timeout: 5_000, windowsHide: true },
        );
        const pid = Number(stdout.trim());
        return Number.isInteger(pid) && pid > 0 ? pid : null;
      } catch {
        return null;
      }
    },
    async setProcessWindowVisibility(
      pid: number,
      visibility: "hidden" | "visible",
    ): Promise<boolean> {
      if (!Number.isInteger(pid) || pid <= 0) return false;
      const dllDir = path.win32.join(getLocalAppData(), "cortex", "cache");
      const dllPath = path.win32.join(dllDir, "cortex-win-v1.dll").replaceAll("'", "''");
      const bodyLines =
        visibility === "hidden"
          ? [
              "    if ([CortexWin]::IsWindowVisible($h)) {",
              "      [void][CortexWin]::ShowWindow($h, 0);",
              "      $script:hits++;",
              "    } elseif ($cls -eq 'Chrome_WidgetWin_1') {",
              "      $script:alreadyHidden++;",
              "    }",
            ]
          : [
              "    $isUiWindow = ($cls -eq 'Chrome_WidgetWin_1') -or ([CortexWin]::GetWindowTextLength($h) -gt 0);",
              "    if ($isUiWindow) {",
              "      [void][CortexWin]::ShowWindow($h, 9);",
              "      [void][CortexWin]::ShowWindow($h, 5);",
              "      [void][CortexWin]::SetForegroundWindow($h);",
              "      $script:hits++;",
              "    }",
            ];
      const resultLine =
        visibility === "hidden"
          ? "if ($script:hits -gt 0 -or $script:alreadyHidden -gt 0) { 'ok' } else { 'miss' }"
          : "if ($script:hits -gt 0) { 'ok' } else { 'miss' }";
      const typeDef = [
        "using System;",
        "using System.Text;",
        "using System.Runtime.InteropServices;",
        "public class CortexWin {",
        "  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);",
        '  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lParam);',
        '  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);',
        '  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);',
        '  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);',
        '  [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr hWnd, uint uCmd);',
        '  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);',
        '  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextLength(IntPtr hWnd);',
        '  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);',
        "}",
      ].join("\n");
      const ps = [
        `$dll = '${dllPath}';`,
        "if (Test-Path $dll) {",
        "  try { Add-Type -Path $dll -ErrorAction Stop } catch {}",
        "}",
        "if (-not ('CortexWin' -as [type])) {",
        "  $def = @'",
        typeDef,
        "'@;",
        "  $dllParent = Split-Path -Parent $dll;",
        "  try {",
        "    if (-not (Test-Path $dllParent)) { New-Item -ItemType Directory -Force -Path $dllParent | Out-Null }",
        "    Add-Type -TypeDefinition $def -OutputAssembly $dll -ErrorAction Stop;",
        "    Add-Type -Path $dll -ErrorAction Stop;",
        "  } catch {",
        "    Add-Type -TypeDefinition $def;",
        "  }",
        "}",
        `$target = [uint32]${pid};`,
        "$script:hits = 0;",
        "$script:alreadyHidden = 0;",
        "$sb = New-Object System.Text.StringBuilder 256;",
        "[CortexWin]::EnumWindows({ param($h, $l)",
        "  [uint32]$p = 0;",
        "  [void][CortexWin]::GetWindowThreadProcessId($h, [ref]$p);",
        "  if ($p -eq $target -and [CortexWin]::GetWindow($h, 4) -eq [IntPtr]::Zero) {",
        "    [void]$sb.Clear();",
        "    [void][CortexWin]::GetClassName($h, $sb, $sb.Capacity);",
        "    $cls = $sb.ToString();",
        ...bodyLines,
        "  }",
        "  return $true;",
        "}, [IntPtr]::Zero) | Out-Null;",
        resultLine,
      ].join("\n");
      try {
        const { stdout } = await execFileAsync(
          resolveWinSystemExe("powershell.exe"),
          ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand", encodePowerShellUtf8(ps)],
          { timeout: 5_000, windowsHide: true },
        );
        return stdout.trim() === "ok";
      } catch {
        return false;
      }
    },
  },

  desktop: {
    async launchApp(
      appName: string,
      candidatePaths?: string[],
    ): Promise<{ launched: boolean; detail: string }> {
      const targetExe = candidatePaths?.find((p) => existsSync(p));
      try {
        const command = targetExe
          ? `Start-Process -FilePath '${targetExe.replaceAll("'", "''")}'`
          : `Start-Process '${appName.replaceAll("'", "''")}'`;
        await execFileAsync(
          resolveWinSystemExe("powershell.exe"),
          ["-NoProfile", "-NonInteractive", "-EncodedCommand", encodePowerShellUtf8(command)],
          {
            windowsHide: true,
          },
        );
        return { launched: true, detail: `已调用 Start-Process ${targetExe || appName}` };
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
      const exePath = opts.candidatePaths?.find((p) => existsSync(p));
      if (!exePath) {
        return { status: "missing", detail: `未找到 ${opts.appName} 安装路径` };
      }
      const closeAfterMs = Math.max(1000, Math.round(opts.closeAfterMs ?? 60_000));
      const closeAfterSec = Math.max(1, Math.round(closeAfterMs / 1000));
      const procNames = (opts.processNames?.length ? opts.processNames : [opts.appName])
        .map((n) => `'${n.replaceAll("'", "''")}'`)
        .join(",");
      const psScript = [
        "$ErrorActionPreference='Stop'",
        `if(Get-Process -Name ${procNames} -ErrorAction SilentlyContinue){[Console]::WriteLine('already_running');[Console]::Out.Flush();exit}`,
        "$app=Start-Process -FilePath $env:CORTEX_APP_PATH -WindowStyle Minimized -PassThru",
        "if(-not $app -or $app.HasExited){[Console]::WriteLine('failed:launch');[Console]::Out.Flush();exit}",
        "[Console]::WriteLine('started')",
        "[Console]::Out.Flush()",
        `if(-not $app.WaitForExit(${closeAfterMs})){`,
        "  $app.Refresh()",
        "  if(-not $app.HasExited){[void]$app.CloseMainWindow()}",
        "}",
      ].join("\n");
      const encoded = Buffer.from(psScript, "utf16le").toString("base64");
      return new Promise<SilentDesktopSessionResult>((resolve) => {
        const child = spawn(
          resolveWinSystemExe("powershell.exe"),
          ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
          {
            // On Windows, libuv detached:true + windowsHide:true drops PowerShell stdout.
            detached: false,
            windowsHide: true,
            stdio: ["ignore", "pipe", "ignore"],
            env: {
              SystemRoot: process.env.SystemRoot,
              PATH: process.env.PATH,
              TEMP: process.env.TEMP,
              TMP: process.env.TMP,
              USERPROFILE: process.env.USERPROFILE,
              APPDATA: process.env.APPDATA,
              LOCALAPPDATA: process.env.LOCALAPPDATA,
              CORTEX_APP_PATH: exePath,
            },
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
        const roots = [
          path.win32.join(getLocalAppData(env), "Programs"),
          env.ProgramFiles || "",
          env["ProgramFiles(x86)"] || "",
        ].filter(Boolean);
        for (const r of roots) {
          candidates.push(path.win32.join(r, "Trae CN"), path.win32.join(r, "Trae"));
        }
        for (const c of candidates) {
          const resDir = path.win32.join(c, "resources");
          if (exists(path.win32.join(resDir, "app", "product.json"))) return resDir;
          if (exists(path.win32.join(c, "app", "product.json"))) return c;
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
        const appData = getAppData(env);
        const candidates = [
          path.win32.join(appData, "Trae CN"),
          path.win32.join(appData, "Trae"),
        ];
        for (const dir of candidates) {
          if (exists(path.win32.join(dir, "User", "globalStorage", "storage.json"))) return dir;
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
        const candidates: string[] = [];
        const addDir = (dir: string) => {
          candidates.push(
            path.win32.join(dir, "Trae CN.exe"),
            path.win32.join(dir, "Trae.exe"),
            path.win32.join(dir, "TRAE CN.exe"),
            path.win32.join(dir, "TRAE.exe"),
          );
        };
        if (env.CORTEX_TRAE_APP) addDir(env.CORTEX_TRAE_APP);
        const resDir = win32PlatformAdapter.apps.trae.findResourcesDir(env, exists);
        if (resDir) addDir(path.win32.dirname(resDir));
        const roots = [
          path.win32.join(getLocalAppData(env), "Programs"),
          env.ProgramFiles || "",
          env["ProgramFiles(x86)"] || "",
        ].filter(Boolean);
        for (const r of roots) {
          addDir(path.win32.join(r, "Trae CN"));
          addDir(path.win32.join(r, "Trae"));
        }
        return [...new Set(candidates)].find((p) => exists(p)) ?? null;
      },
    },

    phanthy: {
      getCodeoBinCandidates(env: NodeJS.ProcessEnv = process.env): string[] {
        const home = getWinHome(env);
        const localApp = getLocalAppData(env);
        const appData = getAppData(env);
        const discovered = lastKnownPhanthyDir
          ? [
              path.win32.join(lastKnownPhanthyDir, "phanthy-codeo.exe"),
              path.win32.join(lastKnownPhanthyDir, "resources", "phanthy-codeo.exe"),
            ]
          : [];
        const candidates = [
          ...discovered,
          path.win32.join(localApp, "Programs", "PhanthyWork", "phanthy-codeo.exe"),
          env.ProgramFiles
            ? path.win32.join(env.ProgramFiles, "PhanthyWork", "phanthy-codeo.exe")
            : "",
          path.win32.join(appData, "npm", "phanthy-codeo.exe"),
          path.win32.join(appData, "npm", "phanthy-codeo.cmd"),
          path.win32.join(home, ".bun", "bin", "phanthy-codeo.exe"),
          "phanthy-codeo.exe",
          "phanthy-codeo.cmd",
        ].filter(Boolean);
        const inPath = findExecutableInWinPath(
          ["phanthy-codeo.exe", "phanthy-codeo.cmd"],
          env,
          existsSync,
        );
        if (inPath && !candidates.includes(inPath)) candidates.unshift(inPath);
        return [...new Set(candidates)];
      },
      resolveCodeoInApp(appRoot: string): string {
        return path.win32.join(appRoot, "phanthy-codeo.exe");
      },
      getDesktopAppCandidates(env: NodeJS.ProcessEnv = process.env): string[] {
        const localApp = getLocalAppData(env);
        const discovered = lastKnownPhanthyDir
          ? [path.win32.join(lastKnownPhanthyDir, "PhanthyWork.exe")]
          : [];
        return [
          env.CORTEX_PHANTHY_APP?.trim() || "",
          ...discovered,
          path.win32.join(localApp, "Programs", "PhanthyWork", "PhanthyWork.exe"),
          env.ProgramFiles
            ? path.win32.join(env.ProgramFiles, "PhanthyWork", "PhanthyWork.exe")
            : "",
        ].filter(Boolean);
      },
      defaultMirrorDbPath(
        env: NodeJS.ProcessEnv = process.env,
        exists: (p: string) => boolean = existsSync,
      ): string {
        const custom = env.CORTEX_PHANTHY_CODEO_DB?.trim();
        if (custom) return custom;
        if (env.XDG_DATA_HOME?.trim()) {
          return path.win32.join(env.XDG_DATA_HOME.trim(), "phanthy-codeo", "opencode.db");
        }
        const candidates = [
          path.win32.join(getLocalAppData(env), "phanthy-codeo", "opencode.db"),
          path.win32.join(getAppData(env), "phanthy-codeo", "opencode.db"),
          path.win32.join(getWinHome(env), ".local", "share", "phanthy-codeo", "opencode.db"),
        ];
        return candidates.find((p) => exists(p)) ?? candidates[2];
      },
      async readSystemCredentialPayloads(): Promise<string[]> {
        return [];
      },
      async listSidecarListeningPorts(): Promise<ListeningProcessPort[]> {
        const ports = await listWinListeningPortsByProcessNames(
          ["claude-sidecar"],
          /claude-sidecar\.exe$/i,
        );
        if (ports[0]?.comm) {
          lastKnownPhanthyDir = path.win32.dirname(ports[0].comm);
        }
        return ports;
      },
    },

    lobsterai: {
      getDataDir(env: NodeJS.ProcessEnv = process.env): string | null {
        if (env.CORTEX_LOBSTERAI_DATA_DIR) return env.CORTEX_LOBSTERAI_DATA_DIR;
        const appData = getAppData(env);
        return appData ? path.win32.join(appData, "LobsterAI") : null;
      },
      readDesktopVersion(loopbackAppVersion?: string): string {
        if (loopbackAppVersion && loopbackAppVersion.trim()) {
          return loopbackAppVersion.trim().slice(0, 64);
        }
        return "0.0.0";
      },
      listDesktopListeningPorts(): Promise<ListeningProcessPort[]> {
        return listWinListeningPortsByProcessNames(["LobsterAI"], /LobsterAI\.exe$/i);
      },
      listDshListeningPorts(): Promise<ListeningProcessPort[]> {
        return listWinListeningPortsByProcessNames(["LobsterAI", "dsh"], /(?:LobsterAI|dsh)\.exe$/i);
      },
    },

    workbuddy: {
      getCliCandidates(overridePath?: string, env: NodeJS.ProcessEnv = process.env): string[] {
        const candidates = new Set<string>();
        const add = (p?: string) => {
          const t = p?.trim();
          if (t) candidates.add(t);
        };
        add(overridePath);
        add(env.CORTEX_CODEBUDDY_CLI);
        for (const dir of (env.PATH || env.Path || "").split(";")) {
          if (!dir) continue;
          add(path.win32.join(dir, "codebuddy.cmd"));
          add(path.win32.join(dir, "codebuddy.exe"));
        }
        add(path.win32.join(getAppData(env), "npm", "codebuddy.cmd"));
        return [...candidates];
      },
      getProductJsonCandidates(cliPath: string): string[] {
        const candidates: string[] = [];
        if (/\.(?:cmd|bat)$/i.test(cliPath) && existsSync(cliPath)) {
          try {
            const shim = readFileSync(cliPath, "utf8");
            const m = /([^"'\s]*@tencent-ai[/\\]codebuddy-code[/\\][^"'\s]*)/i.exec(shim);
            if (m?.[1]) {
              const cleaned = m[1].replace(/%(?:~)?dp0%[\\/]?/gi, "");
              const resolved = path.win32.resolve(path.win32.dirname(cliPath), cleaned);
              candidates.push(path.win32.join(path.win32.dirname(resolved), "..", "product.json"));
              candidates.push(path.win32.join(path.win32.dirname(resolved), "product.json"));
            }
          } catch {
            // ignore unreadable shim
          }
        }
        try {
          const real = realpathSync(cliPath);
          candidates.push(path.win32.join(path.win32.dirname(real), "..", "product.json"));
          candidates.push(path.win32.join(path.win32.dirname(real), "product.json"));
        } catch {
          // ignore
        }
        candidates.push(
          path.win32.join(path.win32.dirname(cliPath), "..", "product.json"),
          path.win32.join(
            path.win32.dirname(cliPath),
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
        const fromPath = findExecutableInWinPath(
          ["agy.exe", "agy.cmd", "agy.bat", "agy"],
          env,
          exists,
        );
        if (fromPath) return fromPath;
        const home = getWinHome(env);
        const localApp = getLocalAppData(env);
        const appData = getAppData(env);
        const candidates = [
          home ? path.win32.join(home, ".local", "bin", "agy.exe") : "",
          localApp ? path.win32.join(localApp, "Programs", "antigravity", "agy.exe") : "",
          localApp ? path.win32.join(localApp, "Programs", "Antigravity", "agy.exe") : "",
          appData ? path.win32.join(appData, "npm", "agy.cmd") : "",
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
        const fromPath = findExecutableInWinPath(
          ["codex.exe", "codex.cmd", "codex.bat"],
          env,
          exists,
        );
        if (fromPath) return fromPath;
        const npmCodex = path.win32.join(getAppData(env), "npm", "codex.cmd");
        return exists(npmCodex) ? npmCodex : "codex";
      },
    },
  },

  service: {
    async install(ctx: ServiceContext): Promise<void> {
      const { vbsPath, startupVbsPath, stopFlagPath } = renderWindowsServiceScripts(ctx);
      stopWindowsGatewayProcesses(ctx.dataDir, ctx.port);
      if (existsSync(stopFlagPath)) unlinkSync(stopFlagPath);
      launchWindowsServiceHidden(vbsPath);
      const ok = await ctx.waitHealthy(ctx.port);
      console.log(`Installed Windows Startup launcher: ${startupVbsPath}`);
      console.log(`Log file: ${ctx.logPath}`);
      console.log(
        ok
          ? `Status: running (http://127.0.0.1:${ctx.port}/admin)`
          : `Status: started (check ${ctx.logPath})`,
      );
    },
    async uninstall(ctx: ServiceContext): Promise<void> {
      const startupVbsPath = getWinStartupVbsPath();
      stopWindowsGatewayProcesses(ctx.dataDir, ctx.port);
      if (existsSync(startupVbsPath)) unlinkSync(startupVbsPath);
      // Clean up legacy Scheduled Task if it was previously created with admin privileges
      runCmd(resolveWinSystemExe("schtasks.exe"), ["/Delete", "/F", "/TN", WIN_TASK_NAME], true);
      console.log(`Uninstalled Windows Startup launcher: ${startupVbsPath}`);
    },
    async stop(ctx: ServiceContext): Promise<void> {
      stopWindowsGatewayProcesses(ctx.dataDir, ctx.port);
      console.log(`Stopped Windows Cortex service (${WIN_TASK_NAME})`);
    },
    async restart(ctx: ServiceContext): Promise<void> {
      const { vbsPath, stopFlagPath } = renderWindowsServiceScripts(ctx);
      stopWindowsGatewayProcesses(ctx.dataDir, ctx.port);
      if (existsSync(stopFlagPath)) unlinkSync(stopFlagPath);
      launchWindowsServiceHidden(vbsPath);
      const ok = await ctx.waitHealthy(ctx.port);
      console.log(
        ok ? `Restarted Cortex (http://127.0.0.1:${ctx.port}/admin)` : `Restarted; check ${ctx.logPath}`,
      );
    },
    async status(ctx: ServiceContext): Promise<void> {
      const startupVbsPath = getWinStartupVbsPath();
      const installed = existsSync(startupVbsPath);
      const healthy = await ctx.probeHealth(ctx.port);
      console.log("Platform: Windows (Startup folder)");
      console.log(`Installed: ${installed ? "yes" : "no"} (${startupVbsPath})`);
      console.log(`Healthz (:${ctx.port}): ${healthy ? "ok" : "unreachable"}`);
      console.log(`Log file: ${ctx.logPath}`);
    },
  },
};
