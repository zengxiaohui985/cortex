import { existsSync, readFileSync } from "node:fs";
import { homedir, platform as osPlatform } from "node:os";
import { dirname, extname, join, resolve } from "node:path";

export type PlatformContext = {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  home?: string;
};

/**
 * Resolve the OS-standard per-user application data directory.
 * - macOS: ~/Library/Application Support
 * - Windows: %APPDATA% (fallback: <home>/AppData/Roaming)
 * - Linux/Other: $XDG_CONFIG_HOME (fallback: <home>/.config)
 */
export function userDataDir(ctx: PlatformContext = {}): string {
  const plat = ctx.platform ?? osPlatform();
  const env = ctx.env ?? process.env;
  const home = ctx.home ?? env.HOME ?? env.USERPROFILE ?? homedir();
  if (plat === "darwin") return join(home, "Library", "Application Support");
  if (plat === "win32")
    return env.APPDATA || join(home, "AppData", "Roaming");
  return env.XDG_CONFIG_HOME || join(home, ".config");
}

/**
 * Resolve the Windows LocalAppData directory (or equivalent home-relative fallback).
 */
export function localAppDataDir(ctx: PlatformContext = {}): string {
  const env = ctx.env ?? process.env;
  const home = ctx.home ?? env.USERPROFILE ?? env.HOME ?? homedir();
  return env.LOCALAPPDATA || join(home, "AppData", "Local");
}

/**
 * Return installed Windows Program Files roots present in environment.
 */
export function programFilesDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  return [
    env.ProgramFiles,
    env.PROGRAMFILES,
    env["ProgramFiles(x86)"],
  ].filter((v, i, arr): v is string => Boolean(v) && arr.indexOf(v) === i);
}

export type DesktopAppSpec = {
  /** macOS .app paths or relative paths under ~/Applications */
  darwin?: string[];
  /** Windows install folder names under %LOCALAPPDATA%\Programs and Program Files */
  win32?: {
    appDirs: string[];
    exes: string[];
  };
  /** Linux candidate binary paths */
  linux?: string[];
};

/**
 * Declarative, extensible desktop application path generator for locator specs.
 * New desktop clients can declare their folder/exe names without hand-writing
 * per-platform directory loops.
 */
export function desktopAppCandidates(
  spec: DesktopAppSpec,
  ctx: PlatformContext = {},
): string[] {
  const plat = ctx.platform ?? osPlatform();
  const env = ctx.env ?? process.env;
  const home = ctx.home ?? env.HOME ?? env.USERPROFILE ?? homedir();

  if (plat === "darwin") {
    const out: string[] = [];
    for (const p of spec.darwin ?? []) {
      out.push(p);
      if (p.startsWith("/Applications/")) {
        out.push(join(home, p.slice(1)));
      }
    }
    return [...new Set(out)];
  }

  if (plat === "win32" && spec.win32) {
    const roots = [
      join(localAppDataDir(ctx), "Programs"),
      ...programFilesDirs(env),
    ];
    const out: string[] = [];
    for (const root of roots) {
      for (const dir of spec.win32.appDirs) {
        for (const exe of spec.win32.exes) {
          out.push(join(root, dir, exe));
        }
      }
    }
    return [...new Set(out)];
  }

  if (plat === "linux") {
    return [...(spec.linux ?? [])];
  }

  return [];
}

export type ElectronAppLayout = {
  appRoot: string;
  executable: string;
  resourcesDir: string;
  asarPath: string;
  unpackedDir: string;
};

/**
 * Resolve standard Electron packaging layout across macOS (.app bundle) and
 * Windows (install directory or .exe path). Reusable by any Electron-based
 * client (Qoder, TRAE, WorkBuddy, or future desktop integrations).
 */
export function resolveElectronAppLayout(
  appPath: string,
  options: {
    platform?: NodeJS.Platform;
    macExecutable: string;
    winExecutable: string;
  },
): ElectronAppLayout {
  const plat = options.platform ?? osPlatform();
  const resolved = resolve(appPath);
  if (plat === "darwin") {
    const resourcesDir = join(resolved, "Contents", "Resources");
    const asarPath = join(resourcesDir, "app.asar");
    return {
      appRoot: resolved,
      executable: join(resolved, "Contents", "MacOS", options.macExecutable),
      resourcesDir,
      asarPath,
      unpackedDir: asarPath + ".unpacked",
    };
  }
  const isExe = /\.exe$/i.test(resolved);
  const appRoot = isExe ? dirname(resolved) : resolved;
  const executable = isExe ? resolved : join(appRoot, options.winExecutable);
  const resourcesDir = join(appRoot, "resources");
  const asarPath = join(resourcesDir, "app.asar");
  return {
    appRoot,
    executable,
    resourcesDir,
    asarPath,
    unpackedDir: asarPath + ".unpacked",
  };
}

export type ResolvedSpawn = {
  command: string;
  args: string[];
};

/**
 * Resolve a CLI binary + args into a Node 22+ Windows-safe spawn target.
 * On Windows, spawning a `.cmd` / `.bat` shim directly without a shell throws
 * EINVAL in Node >= 22. This resolves npm `.cmd` shims to their underlying JS
 * entrypoint (run via `process.execPath`), falling back to `cmd.exe /d /s /c`.
 */
export function resolveCliSpawn(
  binary: string,
  args: string[],
  options: {
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    nodeExecPath?: string;
    exists?: (p: string) => boolean;
    readText?: (p: string) => string;
  } = {},
): ResolvedSpawn {
  const plat = options.platform ?? osPlatform();
  if (plat !== "win32") return { command: binary, args };

  const ext = extname(binary).toLowerCase();
  if (ext !== ".cmd" && ext !== ".bat") {
    return { command: binary, args };
  }

  const exists = options.exists ?? existsSync;
  const readText =
    options.readText ?? ((p: string) => readFileSync(p, "utf8"));
  const nodeExec = options.nodeExecPath ?? process.execPath;

  try {
    const content = readText(binary);
    // Standard npm/pnpm Windows shim pattern: "%dp0%\node_modules\...\cli.js" or "%~dp0\..."
    const match = content.match(
      /"%(?:~?dp0)%[\\/]([^"\r\n]+\.(?:c|m)?js)"/i,
    );
    if (match?.[1]) {
      const rel = match[1].replace(/\\/g, "/");
      const entry = join(dirname(binary), ...rel.split("/"));
      if (exists(entry)) {
        return { command: nodeExec, args: [entry, ...args] };
      }
    }
  } catch {
    // Fall through to cmd.exe wrapper below.
  }

  const env = options.env ?? process.env;
  const comspec = env.ComSpec || env.COMSPEC || "cmd.exe";
  return { command: comspec, args: ["/d", "/s", "/c", binary, ...args] };
}

const SAFE_OS_ENV_KEYS = [
  "SYSTEMROOT",
  "SystemRoot",
  "COMSPEC",
  "ComSpec",
  "WINDIR",
  "APPDATA",
  "LOCALAPPDATA",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "HOME",
  "XDG_CONFIG_HOME",
  "PATH",
  "Path",
  "PATHEXT",
  "TEMP",
  "TMP",
  "ProgramFiles",
  "PROGRAMFILES",
  "ProgramFiles(x86)",
] as const;

/**
 * Build a minimal, credential-isolated environment for short-lived helper child
 * processes (quota/checkin) while preserving essential OS variables required on
 * Windows (such as APPDATA, LOCALAPPDATA, USERPROFILE, SYSTEMROOT, PATH).
 */
export function buildIsolatedHelperEnv(
  extra: Record<string, string | undefined>,
  baseEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = osPlatform(),
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  if (platform === "win32") {
    for (const key of SAFE_OS_ENV_KEYS) {
      if (baseEnv[key] !== undefined) env[key] = baseEnv[key];
    }
  }
  for (const [k, v] of Object.entries(extra)) {
    if (v !== undefined) env[k] = v;
  }
  return env;
}
