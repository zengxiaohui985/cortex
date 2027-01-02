import type { ChildProcess } from "node:child_process";

export type SupportedPlatform = "darwin" | "win32";

export interface ListeningProcessPort {
  pid: number;
  comm: string;
  address: string;
  port: number;
}

export interface CommandInvocation {
  command: string;
  args: string[];
  windowsHide: boolean;
  windowsVerbatimArguments?: boolean;
}

export interface ServiceContext {
  root: string;
  dataDir: string;
  logPath: string;
  entry: string;
  port: number;
  nodeBin: string;
  pathEnv: string;
  probeHealth(port: number): Promise<boolean>;
  waitHealthy(port: number, timeoutMs?: number): Promise<boolean>;
}

export interface PlatformFsAdapter {
  pathsEqual(a: string, b: string): boolean;
  assertFileOwner(stat: { uid?: number }, filePath: string): void;
  replaceFileAtomic(tmpPath: string, targetPath: string): Promise<void>;
  replaceFileAtomicSync(tmpPath: string, targetPath: string, fallbackContent?: string): void;
}

export interface PlatformWorkspaceAdapter {
  readonly pathSep: string;
  normalizePath(p: string): string;
  isBlockedExact(normalizedPath: string): boolean;
  getBlockedPrefixes(homeDir: string, env?: NodeJS.ProcessEnv): string[];
}

export interface PlatformKeyVaultAdapter {
  readMasterKey(keyFilePath: string, env?: NodeJS.ProcessEnv): Promise<Buffer | null>;
  writeMasterKey(keyFilePath: string, key: Buffer, env?: NodeJS.ProcessEnv): Promise<boolean>;
}

export interface PlatformCliAdapter {
  resolveCommandInvocation(
    bin: string,
    args: string[],
    env?: NodeJS.ProcessEnv,
  ): CommandInvocation;
  findExecutableInPath(
    baseNames: string[],
    env?: NodeJS.ProcessEnv,
    exists?: (p: string) => boolean,
  ): string | undefined;
  resolveNodeBinary(env?: NodeJS.ProcessEnv, exists?: (p: string) => boolean): string;
  buildServicePathEnv(nodeBin: string, env?: NodeJS.ProcessEnv): string;
}

export interface GuiSpawnOptions {
  env: NodeJS.ProcessEnv;
  cwd: string;
  stdoutPath: string;
  stderrPath: string;
  mode: "background" | "visible";
}

export interface PlatformProcessAdapter {
  readonly guiSpawnOptions: { detached: boolean; windowsHide: boolean };
  readonly baseSystemEnvKeys: readonly string[];
  listLoopbackListeningPorts(): Promise<number[]>;
  killProcessTree(pid: number, signal?: NodeJS.Signals): void;
  buildIsolatedHomeEnv(
    baseEnv: NodeJS.ProcessEnv,
    homeDir: string,
    opts?: { ensureDirs?: boolean },
  ): NodeJS.ProcessEnv;
  spawnGuiApp(
    binPath: string,
    args: string[],
    opts: GuiSpawnOptions,
  ): { child: ChildProcess; directPid: boolean };
  findProcessPidByArg(requiredArg: string, excludeArg?: string): Promise<number | null>;
  setProcessWindowVisibility(pid: number, visibility: "hidden" | "visible"): Promise<boolean>;
}

export interface SilentDesktopSessionOptions {
  appName: string;
  bundleId?: string;
  processNames?: string[];
  candidatePaths?: string[];
  closeAfterMs?: number;
}

export interface SilentDesktopSessionResult {
  status: "already_running" | "started_and_scheduled_close" | "missing" | "failed";
  detail: string;
}

export interface PlatformDesktopAdapter {
  launchApp(
    appName: string,
    candidatePaths?: string[],
  ): Promise<{ launched: boolean; detail: string }>;
  runSilentDesktopSession(
    opts: SilentDesktopSessionOptions,
  ): Promise<SilentDesktopSessionResult>;
}

export interface PlatformTraeAppAdapter {
  findResourcesDir(env?: NodeJS.ProcessEnv, exists?: (p: string) => boolean): string | null;
  findDataDir(env?: NodeJS.ProcessEnv, exists?: (p: string) => boolean): string | null;
  findElectronBin(env?: NodeJS.ProcessEnv, exists?: (p: string) => boolean): string | null;
}

export interface PlatformPhanthyAppAdapter {
  getCodeoBinCandidates(env?: NodeJS.ProcessEnv): string[];
  resolveCodeoInApp(appRoot: string): string;
  getDesktopAppCandidates(env?: NodeJS.ProcessEnv): string[];
  defaultMirrorDbPath(env?: NodeJS.ProcessEnv, exists?: (p: string) => boolean): string;
  readSystemCredentialPayloads(
    configDir: string,
    opts?: { skipKeychain?: boolean },
  ): Promise<string[]>;
  listSidecarListeningPorts(): Promise<ListeningProcessPort[]>;
}

export interface PlatformLobsterAIAppAdapter {
  getDataDir(env?: NodeJS.ProcessEnv): string | null;
  readDesktopVersion(
    loopbackAppVersion?: string,
    exists?: (p: string) => boolean,
  ): string;
  listDesktopListeningPorts(): Promise<ListeningProcessPort[]>;
  listDshListeningPorts(): Promise<ListeningProcessPort[]>;
}

export interface PlatformWorkBuddyAppAdapter {
  getCliCandidates(overridePath?: string, env?: NodeJS.ProcessEnv): string[];
  getProductJsonCandidates(cliPath: string): string[];
}

export interface PlatformAntigravityAppAdapter {
  locateBinary(
    override?: string,
    env?: NodeJS.ProcessEnv,
    exists?: (p: string) => boolean,
  ): string | undefined;
}

export interface PlatformCodexAppAdapter {
  locateBinary(
    override?: string,
    env?: NodeJS.ProcessEnv,
    exists?: (p: string) => boolean,
  ): string;
}

export interface PlatformAppsAdapter {
  trae: PlatformTraeAppAdapter;
  phanthy: PlatformPhanthyAppAdapter;
  lobsterai: PlatformLobsterAIAppAdapter;
  workbuddy: PlatformWorkBuddyAppAdapter;
  antigravity: PlatformAntigravityAppAdapter;
  codex: PlatformCodexAppAdapter;
}

export interface PlatformServiceAdapter {
  install(ctx: ServiceContext): Promise<void>;
  uninstall(ctx: ServiceContext): Promise<void>;
  stop(ctx: ServiceContext): Promise<void>;
  restart(ctx: ServiceContext): Promise<void>;
  status(ctx: ServiceContext): Promise<void>;
}

export interface PlatformAdapter {
  readonly id: SupportedPlatform;
  readonly displayName: string;
  readonly traeOsInfo: "mac" | "windows";
  readonly lobsterPlatform: "darwin" | "win32";
  readonly keyVaultLabel: string;
  readonly fs: PlatformFsAdapter;
  readonly workspace: PlatformWorkspaceAdapter;
  readonly keyVault: PlatformKeyVaultAdapter;
  readonly cli: PlatformCliAdapter;
  readonly process: PlatformProcessAdapter;
  readonly desktop: PlatformDesktopAdapter;
  readonly apps: PlatformAppsAdapter;
  readonly service: PlatformServiceAdapter;
}
