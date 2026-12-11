import {
  listDarwinListeningPorts,
  listDarwinProcesses,
  readDarwinProcessEnv,
  type DarwinExecImpl,
} from "./darwin-process.ts";
import {
  listWin32ListeningPorts,
  listWin32Processes,
  type Win32ExecImpl,
} from "./win32-process.ts";

export type OsProcessInfo = {
  pid: number;
  parentPid: number;
  name: string;
  executablePath: string;
  commandLine: string;
};

export type ListProcessesOptions = {
  platform?: NodeJS.Platform;
  /** Optional Windows CIM LIKE filter (e.g. "%language_server%") to reduce output size. */
  win32NameLike?: string;
  execImpl?: DarwinExecImpl | Win32ExecImpl;
  timeoutMs?: number;
};

export type ListPortsOptions = {
  platform?: NodeJS.Platform;
  execImpl?: DarwinExecImpl | Win32ExecImpl;
  timeoutMs?: number;
};

export type ReadEnvOptions = {
  platform?: NodeJS.Platform;
  execImpl?: DarwinExecImpl;
  timeoutMs?: number;
};

export type OsProcessDriver = {
  listProcesses: (options: ListProcessesOptions) => Promise<OsProcessInfo[]>;
  listListeningPorts: (
    pid: number,
    options: ListPortsOptions,
  ) => Promise<number[]>;
  readProcessEnv?: (
    pid: number,
    options: ReadEnvOptions,
  ) => Promise<string | null>;
};

const darwinDriver: OsProcessDriver = {
  listProcesses: (opts) =>
    listDarwinProcesses({
      execImpl: opts.execImpl as DarwinExecImpl | undefined,
      timeoutMs: opts.timeoutMs,
    }),
  listListeningPorts: (pid, opts) =>
    listDarwinListeningPorts(pid, {
      execImpl: opts.execImpl as DarwinExecImpl | undefined,
      timeoutMs: opts.timeoutMs,
    }),
  readProcessEnv: (pid, opts) =>
    readDarwinProcessEnv(pid, {
      execImpl: opts.execImpl,
      timeoutMs: opts.timeoutMs,
    }),
};

const win32Driver: OsProcessDriver = {
  listProcesses: (opts) =>
    listWin32Processes({
      nameLike: opts.win32NameLike,
      execImpl: opts.execImpl as Win32ExecImpl | undefined,
      timeoutMs: opts.timeoutMs,
    }),
  listListeningPorts: (pid, opts) =>
    listWin32ListeningPorts(pid, {
      execImpl: opts.execImpl as Win32ExecImpl | undefined,
      timeoutMs: opts.timeoutMs,
    }),
};

const drivers = new Map<NodeJS.Platform, OsProcessDriver>([
  ["darwin", darwinDriver],
  ["win32", win32Driver],
]);

export function supportsProcessDiscovery(
  platform: NodeJS.Platform = process.platform,
): boolean {
  return drivers.has(platform);
}

/**
 * Extensibility hook: allows future OS drivers (e.g. Linux /proc + ss) or
 * tests to register a process discovery driver without modifying adapters.
 */
export function registerProcessDriver(
  platform: NodeJS.Platform,
  driver: OsProcessDriver,
): void {
  drivers.set(platform, driver);
}

function getDriver(platform: NodeJS.Platform): OsProcessDriver {
  const driver = drivers.get(platform);
  if (!driver) {
    throw new Error(`Unsupported process discovery platform: ${platform}`);
  }
  return driver;
}

export async function listUserProcesses(
  options: ListProcessesOptions = {},
): Promise<OsProcessInfo[]> {
  const plat = options.platform ?? process.platform;
  return getDriver(plat).listProcesses(options);
}

export async function listProcessListeningPorts(
  pid: number,
  options: ListPortsOptions = {},
): Promise<number[]> {
  const plat = options.platform ?? process.platform;
  return getDriver(plat).listListeningPorts(pid, options);
}

export async function readProcessEnvironment(
  pid: number,
  options: ReadEnvOptions = {},
): Promise<string | null> {
  const plat = options.platform ?? process.platform;
  const driver = getDriver(plat);
  if (!driver.readProcessEnv) return null;
  return driver.readProcessEnv(pid, options);
}
