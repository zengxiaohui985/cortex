#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, platform } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DATA_DIR = join(ROOT, "data");
const LOG_PATH = join(DATA_DIR, "service.log");
function resolveStableNodeBin(): string {
  try {
    return realpathSync(process.execPath);
  } catch {
    return process.execPath;
  }
}
const NODE_BIN = resolveStableNodeBin();
const ENTRY = join(ROOT, "apps", "gateway", "main.ts");
const DARWIN_LABEL = "com.cortex.gateway";
const DARWIN_PLIST = join(homedir(), "Library", "LaunchAgents", `${DARWIN_LABEL}.plist`);
const LINUX_UNIT_NAME = "cortex.service";
const LINUX_UNIT_PATH = join(homedir(), ".config", "systemd", "user", LINUX_UNIT_NAME);
const WIN_TASK_NAME = "CortexGateway";

function xmlEscape(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function buildPathEnv(): string {
  const parts: string[] = [];
  const add = (p: string | undefined) => {
    if (p && !parts.includes(p)) parts.push(p);
  };
  add(dirname(NODE_BIN));
  if (platform() === "darwin") {
    add("/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS");
    add("/opt/homebrew/bin");
    add("/usr/local/bin");
  }
  for (const p of (process.env.PATH || "").split(platform() === "win32" ? ";" : ":")) {
    if (/[/\\]fnm_multishells[/\\]/i.test(p)) continue;
    add(p);
  }
  if (platform() !== "win32") {
    add("/usr/bin");
    add("/bin");
    add("/usr/sbin");
    add("/sbin");
  }
  return parts.join(platform() === "win32" ? ";" : ":");
}

function configuredPort(): number {
  const cfgPath = process.env.GATEWAY_CONFIG
    ? resolve(ROOT, process.env.GATEWAY_CONFIG)
    : existsSync(join(ROOT, "config.local.json"))
      ? join(ROOT, "config.local.json")
      : join(ROOT, "config.example.json");
  try {
    const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
    if (Number.isInteger(cfg?.port)) return cfg.port;
  } catch {}
  return 18870;
}

function run(cmd: string, args: string[], allowFail = false): { ok: boolean; out: string } {
  try {
    const out = execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return { ok: true, out: out.trim() };
  } catch (err: any) {
    if (!allowFail) {
      const msg = (err?.stderr || err?.stdout || err?.message || String(err)).toString().trim();
      throw new Error(`${cmd} ${args.join(" ")} failed: ${msg}`);
    }
    return { ok: false, out: (err?.stdout || err?.stderr || "").toString().trim() };
  }
}

async function probeHealth(port: number): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/healthz`, {
      signal: AbortSignal.timeout(2500),
    });
    return res.ok;
  } catch {
    return false;
  }
}

function renderDarwinPlist(): string {
  const envPath = buildPathEnv();
  const configEnv = existsSync(join(ROOT, "config.local.json"))
    ? "config.local.json"
    : process.env.GATEWAY_CONFIG || "config.example.json";
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xmlEscape(DARWIN_LABEL)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlEscape(NODE_BIN)}</string>
    <string>--env-file-if-exists=.env</string>
    <string>${xmlEscape(ENTRY)}</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${xmlEscape(ROOT)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${xmlEscape(envPath)}</string>
    <key>HOME</key>
    <string>${xmlEscape(homedir())}</string>
    <key>GATEWAY_CONFIG</key>
    <string>${xmlEscape(configEnv)}</string>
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
  <string>${xmlEscape(LOG_PATH)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(LOG_PATH)}</string>
</dict>
</plist>
`;
}

function renderLinuxUnit(): string {
  const configEnv = existsSync(join(ROOT, "config.local.json"))
    ? "config.local.json"
    : process.env.GATEWAY_CONFIG || "config.example.json";
  return `[Unit]
Description=Cortex Local AI Gateway
After=network-online.target

[Service]
Type=simple
WorkingDirectory=${ROOT}
Environment="PATH=${buildPathEnv()}"
Environment="GATEWAY_CONFIG=${configEnv}"
ExecStart="${NODE_BIN}" --env-file-if-exists=.env "${ENTRY}"
Restart=on-failure
RestartSec=3
StandardOutput=append:${LOG_PATH}
StandardError=append:${LOG_PATH}

[Install]
WantedBy=default.target
`;
}

function darwinUid(): string {
  return String(typeof process.getuid === "function" ? process.getuid() : 501);
}

async function waitHealthy(port: number, timeoutMs = 8000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await probeHealth(port)) return true;
    await new Promise((r) => setTimeout(r, 350));
  }
  return false;
}

async function checkRuntimeDependencies() {
  try {
    await Promise.all([import("ajv"), import("ajv-formats")]);
  } catch {
    throw new Error("Cortex 项目依赖缺失或损坏，请在项目目录执行 npm ci 后重试。未停止当前服务。");
  }
}

function renderWindowsServiceScripts() {
  const cmdPath = join(DATA_DIR, "cortex-service.cmd");
  const vbsPath = join(DATA_DIR, "cortex-service.vbs");
  const explicitCfg = process.env.GATEWAY_CONFIG?.trim();
  const cfgLine = explicitCfg
    ? `set GATEWAY_CONFIG=${explicitCfg}\r\n`
    : `if exist "config.local.json" set GATEWAY_CONFIG=config.local.json\r\n`;
  writeFileSync(
    cmdPath,
    `@echo off\r\ncd /d "${ROOT}"\r\n${cfgLine}"${NODE_BIN}" --env-file-if-exists=.env "${ENTRY}" >> "${LOG_PATH}" 2>&1\r\n`,
    "utf8",
  );
  writeFileSync(
    vbsPath,
    `Set WshShell = CreateObject("WScript.Shell")\r\nWshShell.Run "cmd.exe /d /c """ & "${cmdPath}" & """", 0, False\r\n`,
    "utf8",
  );
  return { cmdPath, vbsPath };
}

function stopWindowsGatewayProcesses(port: number) {
  // Terminate the actual node.exe listening on the configured Cortex port
  // since wscript.exe exits immediately after spawning cortex-service.cmd.
  const ps = [
    `$p = ${port};`,
    `$conns = Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue;`,
    `foreach ($c in $conns) {`,
    `  $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$($c.OwningProcess)" -ErrorAction SilentlyContinue;`,
    `  if ($proc -and $proc.CommandLine -match 'apps[/\\\\]gateway[/\\\\]main\\.ts') {`,
    `    Stop-Process -Id $proc.ProcessId -Force -ErrorAction SilentlyContinue;`,
    `  }`,
    `}`,
  ].join(" ");
  run("powershell", ["-NoProfile", "-Command", ps], true);
}

async function installService() {
  await checkRuntimeDependencies();
  mkdirSync(DATA_DIR, { recursive: true });
  const port = configuredPort();
  const os = platform();
  if (os === "darwin") {
    mkdirSync(dirname(DARWIN_PLIST), { recursive: true });
    writeFileSync(DARWIN_PLIST, renderDarwinPlist(), "utf8");
    const domain = `gui/${darwinUid()}`;
    run("launchctl", ["bootout", `${domain}/${DARWIN_LABEL}`], true);
    run("launchctl", ["bootstrap", domain, DARWIN_PLIST]);
    run("launchctl", ["kickstart", "-k", `${domain}/${DARWIN_LABEL}`]);
    const ok = await waitHealthy(port);
    console.log(`Installed macOS LaunchAgent: ${DARWIN_PLIST}`);
    console.log(`Log file: ${LOG_PATH}`);
    console.log(ok ? `Status: running (http://127.0.0.1:${port}/admin)` : `Status: started (check ${LOG_PATH})`);
    return;
  }
  if (os === "linux") {
    mkdirSync(dirname(LINUX_UNIT_PATH), { recursive: true });
    writeFileSync(LINUX_UNIT_PATH, renderLinuxUnit(), "utf8");
    run("systemctl", ["--user", "daemon-reload"]);
    run("systemctl", ["--user", "enable", "--now", LINUX_UNIT_NAME]);
    const ok = await waitHealthy(port);
    console.log(`Installed systemd user service: ${LINUX_UNIT_PATH}`);
    console.log(`Log file: ${LOG_PATH}`);
    console.log(ok ? `Status: running (http://127.0.0.1:${port}/admin)` : `Status: started (check ${LOG_PATH})`);
    return;
  }
  if (os === "win32") {
    const { vbsPath } = renderWindowsServiceScripts();
    run("schtasks", ["/Create", "/F", "/TN", WIN_TASK_NAME, "/SC", "ONLOGON", "/TR", `wscript.exe "${vbsPath}"`]);
    stopWindowsGatewayProcesses(port);
    run("schtasks", ["/Run", "/TN", WIN_TASK_NAME], true);
    const ok = await waitHealthy(port);
    console.log(`Installed Windows Scheduled Task: ${WIN_TASK_NAME}`);
    console.log(`Log file: ${LOG_PATH}`);
    console.log(ok ? `Status: running (http://127.0.0.1:${port}/admin)` : `Status: started (check ${LOG_PATH})`);
    return;
  }
  throw new Error(`Unsupported platform: ${os}`);
}

async function uninstallService() {
  const os = platform();
  if (os === "darwin") {
    const domain = `gui/${darwinUid()}`;
    run("launchctl", ["bootout", `${domain}/${DARWIN_LABEL}`], true);
    if (existsSync(DARWIN_PLIST)) unlinkSync(DARWIN_PLIST);
    console.log(`Uninstalled macOS LaunchAgent: ${DARWIN_LABEL}`);
    return;
  }
  if (os === "linux") {
    run("systemctl", ["--user", "disable", "--now", LINUX_UNIT_NAME], true);
    if (existsSync(LINUX_UNIT_PATH)) unlinkSync(LINUX_UNIT_PATH);
    run("systemctl", ["--user", "daemon-reload"], true);
    console.log(`Uninstalled systemd user service: ${LINUX_UNIT_NAME}`);
    return;
  }
  if (os === "win32") {
    run("schtasks", ["/End", "/TN", WIN_TASK_NAME], true);
    stopWindowsGatewayProcesses(configuredPort());
    run("schtasks", ["/Delete", "/F", "/TN", WIN_TASK_NAME], true);
    console.log(`Uninstalled Windows Scheduled Task: ${WIN_TASK_NAME}`);
    return;
  }
  throw new Error(`Unsupported platform: ${os}`);
}

async function restartService() {
  await checkRuntimeDependencies();
  const port = configuredPort();
  const os = platform();
  if (os === "darwin") {
    const domain = `gui/${darwinUid()}`;
    if (!existsSync(DARWIN_PLIST)) {
      throw new Error("Service is not installed. Run `npm run service:install` first.");
    }
    const res = run("launchctl", ["kickstart", "-k", `${domain}/${DARWIN_LABEL}`], true);
    if (!res.ok) {
      run("launchctl", ["bootstrap", domain, DARWIN_PLIST]);
      run("launchctl", ["kickstart", "-k", `${domain}/${DARWIN_LABEL}`]);
    }
  } else if (os === "linux") {
    run("systemctl", ["--user", "restart", LINUX_UNIT_NAME]);
  } else if (os === "win32") {
    renderWindowsServiceScripts();
    run("schtasks", ["/End", "/TN", WIN_TASK_NAME], true);
    stopWindowsGatewayProcesses(port);
    run("schtasks", ["/Run", "/TN", WIN_TASK_NAME]);
  } else {
    throw new Error(`Unsupported platform: ${os}`);
  }
  const ok = await waitHealthy(port);
  console.log(ok ? `Restarted Cortex (http://127.0.0.1:${port}/admin)` : `Restarted; check ${LOG_PATH}`);
}

async function statusService() {
  const port = configuredPort();
  const healthy = await probeHealth(port);
  const os = platform();
  if (os === "darwin") {
    const installed = existsSync(DARWIN_PLIST);
    const domain = `gui/${darwinUid()}`;
    const info = run("launchctl", ["print", `${domain}/${DARWIN_LABEL}`], true);
    const pidMatch = info.out.match(/\bpid = (\d+)/);
    const stateMatch = info.out.match(/\bstate = ([^\n]+)/);
    console.log(`Platform: macOS (launchd)`);
    console.log(`Installed: ${installed ? "yes" : "no"} (${DARWIN_PLIST})`);
    console.log(`Service state: ${info.ok ? `${stateMatch?.[1]?.trim() || "loaded"}${pidMatch ? ` (pid ${pidMatch[1]})` : ""}` : "not loaded"}`);
    console.log(`Healthz (:${port}): ${healthy ? "ok" : "unreachable"}`);
    console.log(`Log file: ${LOG_PATH}`);
    return;
  }
  if (os === "linux") {
    const installed = existsSync(LINUX_UNIT_PATH);
    const active = run("systemctl", ["--user", "is-active", LINUX_UNIT_NAME], true);
    console.log(`Platform: Linux (systemd --user)`);
    console.log(`Installed: ${installed ? "yes" : "no"} (${LINUX_UNIT_PATH})`);
    console.log(`Service state: ${active.out || "inactive"}`);
    console.log(`Healthz (:${port}): ${healthy ? "ok" : "unreachable"}`);
    console.log(`Log file: ${LOG_PATH}`);
    return;
  }
  if (os === "win32") {
    const q = run("schtasks", ["/Query", "/TN", WIN_TASK_NAME, "/FO", "LIST"], true);
    console.log(`Platform: Windows (Scheduled Task)`);
    console.log(`Installed: ${q.ok ? "yes" : "no"} (${WIN_TASK_NAME})`);
    console.log(`Healthz (:${port}): ${healthy ? "ok" : "unreachable"}`);
    console.log(`Log file: ${LOG_PATH}`);
    return;
  }
  console.log(`Platform: ${os}, Healthz (:${port}): ${healthy ? "ok" : "unreachable"}`);
}

const cmd = process.argv[2] || "status";
switch (cmd) {
  case "install":
    await installService();
    break;
  case "uninstall":
    await uninstallService();
    break;
  case "restart":
    await restartService();
    break;
  case "status":
    await statusService();
    break;
  default:
    console.error("Usage: node scripts/service.ts <install|uninstall|status|restart>");
    process.exit(1);
}
