import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/**
 * Pure ESM cross-platform helpers for standalone `.mjs` helper child processes
 * (quota/checkin scripts) that must run without TypeScript syntax.
 */
export function userDataRoot({
  platform = process.platform,
  env = process.env,
  home = env.HOME || env.USERPROFILE || homedir(),
} = {}) {
  if (platform === "win32")
    return env.APPDATA || join(home, "AppData", "Roaming");
  return join(home, "Library", "Application Support");
}

export function resolveElectronResourcesDir(
  appPath,
  platform = process.platform,
) {
  if (platform === "win32") {
    const base = /\.exe$/i.test(appPath) ? dirname(appPath) : appPath;
    return join(base, "resources");
  }
  return join(appPath, "Contents", "Resources");
}

export function findTraeDesktopApp({
  platform = process.platform,
  env = process.env,
  home = env.HOME || env.USERPROFILE || homedir(),
  exists = existsSync,
} = {}) {
  if (env.CORTEX_TRAE_APP?.trim() && exists(env.CORTEX_TRAE_APP.trim())) {
    return env.CORTEX_TRAE_APP.trim();
  }
  if (platform === "darwin") {
    for (const p of [
      "/Applications/Trae CN.app",
      "/Applications/Trae.app",
      join(home, "Applications", "Trae CN.app"),
      join(home, "Applications", "Trae.app"),
    ]) {
      if (exists(p)) return p;
    }
    return "/Applications/Trae CN.app";
  }
  if (platform === "win32") {
    const localApp = env.LOCALAPPDATA || join(home, "AppData", "Local");
    const roots = [
      join(localApp, "Programs"),
      env.ProgramFiles,
      env.PROGRAMFILES,
      env["ProgramFiles(x86)"],
    ].filter(Boolean);
    for (const root of roots) {
      for (const dir of ["Trae CN", "Trae"]) {
        const candidate = join(root, dir);
        if (exists(join(candidate, "resources", "app", "out", "main.js"))) {
          return candidate;
        }
      }
    }
    return join(localApp, "Programs", "Trae CN");
  }
  return "/Applications/Trae CN.app";
}

export function findTraeDataDir({
  platform = process.platform,
  env = process.env,
  home = env.HOME || env.USERPROFILE || homedir(),
  exists = existsSync,
} = {}) {
  const root = userDataRoot({ platform, env, home });
  for (const name of ["Trae CN", "Trae"]) {
    const dir = join(root, name);
    if (exists(dir)) return dir;
  }
  return join(root, "Trae CN");
}
