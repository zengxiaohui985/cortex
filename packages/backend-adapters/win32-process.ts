import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);

export type Win32ProcessInfo = {
  pid: number;
  parentPid: number;
  name: string;
  executablePath: string;
  commandLine: string;
};

export type Win32ExecImpl = (
  file: string,
  args: string[],
  options?: { timeout?: number; maxBuffer?: number; windowsHide?: boolean },
) => Promise<{ stdout: string; stderr?: string }>;

/**
 * Parse PowerShell `ConvertTo-Json` output from `Get-CimInstance Win32_Process`.
 * Handles empty output, a single JSON object, or an array of objects.
 */
export function parseWin32ProcessJson(stdout: string): Win32ProcessInfo[] {
  const trimmed = stdout.trim();
  if (!trimmed) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return [];
  }
  const items = Array.isArray(parsed) ? parsed : [parsed];
  const out: Win32ProcessInfo[] = [];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    const pid = Number(row.ProcessId ?? row.pid);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    const parentPid = Number(row.ParentProcessId ?? row.parentPid ?? 0);
    out.push({
      pid,
      parentPid: Number.isInteger(parentPid) && parentPid >= 0 ? parentPid : 0,
      name: typeof row.Name === "string" ? row.Name : "",
      executablePath:
        typeof row.ExecutablePath === "string" ? row.ExecutablePath : "",
      commandLine:
        typeof row.CommandLine === "string" ? row.CommandLine : "",
    });
  }
  return out;
}

/**
 * Parse listening loopback TCP ports from either PowerShell
 * `Get-NetTCPConnection` output (one port per line or JSON array) or `netstat -ano`.
 */
export function parseWin32ListeningPorts(
  stdout: string,
  pid?: number,
): number[] {
  const trimmed = stdout.trim();
  if (!trimmed) return [];

  // 1. JSON array or single number from PowerShell ConvertTo-Json
  if (trimmed.startsWith("[") || /^\d+$/.test(trimmed)) {
    try {
      const parsed = JSON.parse(trimmed);
      const list = Array.isArray(parsed) ? parsed : [parsed];
      const ports = list
        .map((v) =>
          typeof v === "object" && v !== null
            ? Number((v as Record<string, unknown>).LocalPort)
            : Number(v),
        )
        .filter((p) => Number.isInteger(p) && p > 0 && p <= 65535);
      return [...new Set(ports)];
    } catch {
      // fall through to line parser
    }
  }

  // 2. Line-by-line (either bare port numbers or `netstat -ano` rows)
  const ports: number[] = [];
  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^\d+$/.test(line)) {
      const p = Number(line);
      if (p > 0 && p <= 65535) ports.push(p);
      continue;
    }
    // netstat -ano: TCP    127.0.0.1:49152    0.0.0.0:0    LISTENING    12345
    const m = line.match(
      /^TCP\s+(127\.0\.0\.1|0\.0\.0\.0|\[::1\]|\[::\]):(\d+)\s+\S+\s+LISTENING\s+(\d+)$/i,
    );
    if (m) {
      const rowPid = Number(m[3]);
      if (pid !== undefined && rowPid !== pid) continue;
      const p = Number(m[2]);
      if (p > 0 && p <= 65535) ports.push(p);
    }
  }
  return [...new Set(ports)];
}

/**
 * List running Windows processes via PowerShell CIM.
 * Reusable across any Windows desktop RPC/sidecar client adapter.
 */
export async function listWin32Processes(
  options: {
    nameLike?: string;
    execImpl?: Win32ExecImpl;
    timeoutMs?: number;
  } = {},
): Promise<Win32ProcessInfo[]> {
  const run = options.execImpl ?? (exec as unknown as Win32ExecImpl);
  const filter = options.nameLike
    ? ` -Filter "Name LIKE '${options.nameLike.replace(/'/g, "")}'"`
    : "";
  const script = `Get-CimInstance Win32_Process${filter} | Select-Object ProcessId,ParentProcessId,Name,ExecutablePath,CommandLine | ConvertTo-Json -Compress`;
  const { stdout } = await run(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    {
      timeout: options.timeoutMs ?? 5000,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
    },
  );
  return parseWin32ProcessJson(stdout);
}

/**
 * List listening loopback/wildcard TCP ports owned by a specific Windows PID.
 * Tries PowerShell `Get-NetTCPConnection` first, falling back to `netstat -ano`.
 */
export async function listWin32ListeningPorts(
  pid: number,
  options: {
    execImpl?: Win32ExecImpl;
    timeoutMs?: number;
  } = {},
): Promise<number[]> {
  const run = options.execImpl ?? (exec as unknown as Win32ExecImpl);
  const timeout = options.timeoutMs ?? 5000;
  try {
    const script = `Get-NetTCPConnection -OwningProcess ${Math.trunc(pid)} -State Listen -ErrorAction SilentlyContinue | Where-Object { $_.LocalAddress -in @('127.0.0.1','::1','0.0.0.0','::') } | Select-Object -ExpandProperty LocalPort | ConvertTo-Json -Compress`;
    const { stdout } = await run(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", script],
      { timeout, maxBuffer: 256 * 1024, windowsHide: true },
    );
    return parseWin32ListeningPorts(stdout, pid);
  } catch {
    const { stdout } = await run("netstat.exe", ["-ano", "-p", "TCP"], {
      timeout,
      maxBuffer: 2 * 1024 * 1024,
      windowsHide: true,
    });
    return parseWin32ListeningPorts(stdout, pid);
  }
}
