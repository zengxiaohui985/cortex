import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { win32, posix } from "node:path";

export function codeoPaths(
  env = process.env,
  platform: NodeJS.Platform = process.platform,
  exists = existsSync,
) {
  const win = platform === "win32";
  const path = win ? win32 : posix;
  const explicit = env.CORTEX_PHANTHY_CODEO?.trim();
  if (explicit)
    return path.isAbsolute(explicit) &&
      /^phanthy-codeo(?:\.exe|\.cmd)?$/i.test(path.basename(explicit)) &&
      exists(explicit)
      ? [explicit]
      : [];
  const home = (win ? env.USERPROFILE : env.HOME) || homedir();
  const dirs = [
    path.join(home, ".bun", "bin"),
    ...(env.PATH || env.Path || "")
      .split(win ? ";" : ":")
      .map((d) => d.replace(/^"|"$/g, "")),
    ...(win && env.APPDATA ? [path.join(env.APPDATA, "npm")] : []),
    ...(!win ? ["/opt/homebrew/bin", "/usr/local/bin"] : []),
  ];
  return [
    ...new Set(
      dirs
        .filter((d) => path.isAbsolute(d))
        .flatMap((d) =>
          (win
            ? ["phanthy-codeo.exe", "phanthy-codeo.cmd"]
            : ["phanthy-codeo"]
          ).map((n) => path.join(d, n)),
        ),
    ),
  ].filter(exists);
}

export type PhanthyEngine = "codex" | "opencode";

export function pclPaths(
  env = process.env,
  platform: NodeJS.Platform = process.platform,
  exists = existsSync,
) {
  const win = platform === "win32";
  const path = win ? win32 : posix;
  const home = (win ? env.USERPROFILE : env.HOME) || homedir();
  const dirs = [
    ...(env.PATH || env.Path || "")
      .split(path.delimiter)
      .map((d) => d.replace(/^"|"$/g, "")),
    path.join(home, ".opencode", "bin"),
    path.join(home, ".bun", "bin"),
    ...(win && env.APPDATA ? [path.join(env.APPDATA, "npm")] : []),
    ...(!win ? ["/opt/homebrew/bin", "/usr/local/bin"] : []),
  ].filter((d) => path.isAbsolute(d));
  const find = (name: string) =>
    dirs
      .flatMap((d) =>
        (win ? [".exe", ".cmd"] : [""]).map((ext) => path.join(d, name + ext)),
      )
      .find(exists) ?? null;
  return {
    pclPath: find("pcl"),
    codexPath: find("codex"),
    openCodePath: find("opencode"),
  };
}
