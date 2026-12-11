import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);

export type DarwinProcessInfo = {
  pid: number;
  parentPid: number;
  name: string;
  executablePath: string;
  commandLine: string;
};

export type DarwinExecImpl = (
  file: string,
  args: string[],
  options?: { timeout?: number; maxBuffer?: number },
) => Promise<{ stdout: string; stderr?: string }>;

/**
 * Parse macOS `ps -U <uid> -o pid=,args=` output into normalized process records.
 * Never logs or exposes raw command-line arguments in error messages.
 */
export function parseDarwinPsOutput(stdout: string): DarwinProcessInfo[] {
  const out: DarwinProcessInfo[] = [];
  for (const line of stdout.split("\n")) {
    const match = line.match(/^\s*(\d+)\s+(.*)$/);
    if (!match) continue;
    const pid = Number(match[1]);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    const commandLine = match[2].trim();
    const firstToken = commandLine.split(/\s+/)[0] || "";
    const name = firstToken.split("/").pop() || "";
    out.push({
      pid,
      parentPid: 0,
      name,
      executablePath: firstToken,
      commandLine,
    });
  }
  return out;
}

/**
 * Parse macOS `lsof -a -p <pid> -iTCP -sTCP:LISTEN -Pn -Fn` output into
 * deduplicated loopback/wildcard TCP listening ports.
 */
export function parseDarwinLsofPorts(stdout: string): number[] {
  return [
    ...new Set(
      stdout.split("\n").flatMap((line) => {
        const m = line.match(/^n(?:127\.0\.0\.1|localhost|\[::1\]|\*):(\d+)$/);
        return m ? [Number(m[1])] : [];
      }),
    ),
  ];
}

export async function listDarwinProcesses(
  options: {
    uid?: number;
    execImpl?: DarwinExecImpl;
    timeoutMs?: number;
  } = {},
): Promise<DarwinProcessInfo[]> {
  const run = options.execImpl ?? (exec as unknown as DarwinExecImpl);
  const uid = options.uid ?? process.getuid?.() ?? 0;
  const { stdout } = await run("/bin/ps", ["-U", String(uid), "-o", "pid=,args="], {
    timeout: options.timeoutMs ?? 5000,
    maxBuffer: 8 * 1024 * 1024,
  });
  return parseDarwinPsOutput(stdout);
}

export async function listDarwinListeningPorts(
  pid: number,
  options: {
    execImpl?: DarwinExecImpl;
    timeoutMs?: number;
  } = {},
): Promise<number[]> {
  const run = options.execImpl ?? (exec as unknown as DarwinExecImpl);
  const { stdout } = await run(
    "/usr/sbin/lsof",
    [
      "-a",
      "-p",
      String(Math.trunc(pid)),
      "-iTCP",
      "-sTCP:LISTEN",
      "-Pn",
      "-Fn",
    ],
    {
      timeout: options.timeoutMs ?? 5000,
      maxBuffer: 256 * 1024,
    },
  );
  return parseDarwinLsofPorts(stdout);
}

export async function readDarwinProcessEnv(
  pid: number,
  options: {
    execImpl?: DarwinExecImpl;
    timeoutMs?: number;
  } = {},
): Promise<string> {
  const run = options.execImpl ?? (exec as unknown as DarwinExecImpl);
  const { stdout } = await run(
    "/bin/ps",
    ["eww", "-p", String(Math.trunc(pid)), "-o", "command="],
    {
      timeout: options.timeoutMs ?? 5000,
      maxBuffer: 4 * 1024 * 1024,
    },
  );
  return stdout;
}
