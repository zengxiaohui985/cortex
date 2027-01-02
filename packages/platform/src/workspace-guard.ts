import { realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CortexError } from "@cortex/contracts";
import { getPlatformAdapter } from "./adapters/registry.ts";
import type { PlatformWorkspaceAdapter } from "./adapters/types.ts";

function isSameOrInside(
  target: string,
  blocked: string,
  ws: PlatformWorkspaceAdapter,
  caseInsensitive: boolean,
): boolean {
  let t = ws.normalizePath(target);
  let b = ws.normalizePath(blocked);
  if (caseInsensitive) {
    t = t.toLowerCase();
    b = b.toLowerCase();
  }
  if (t === b) return true;
  const prefix = b.endsWith(ws.pathSep) ? b : b + ws.pathSep;
  return t.startsWith(prefix);
}

/**
 * Default-allow project cwd, but strictly block high-risk OS/credential/gateway directories
 * (because host mode runs with approvalPolicy = "never").
 */
export async function assertSafeHostCwd(
  rawCwd: string | undefined,
  optsOrPlatform?: string | { platform?: string; extraBlockedPaths?: readonly string[] },
): Promise<string> {
  if (!rawCwd || !rawCwd.trim() || rawCwd.includes("\0")) {
    throw new CortexError("workspace_not_allowed", "托管执行模式需要提供有效的工程目录 (cwd)");
  }
  const platform = typeof optsOrPlatform === "string" ? optsOrPlatform : optsOrPlatform?.platform;
  const extraBlocked =
    typeof optsOrPlatform === "object" && optsOrPlatform ? (optsOrPlatform.extraBlockedPaths ?? []) : [];

  const pf = getPlatformAdapter(platform);
  const ws = pf.workspace;
  const expanded =
    rawCwd === "~"
      ? os.homedir()
      : rawCwd.startsWith("~/") || rawCwd.startsWith("~\\")
        ? path.join(os.homedir(), rawCwd.slice(2))
        : rawCwd;

  const preNorm = ws.normalizePath(expanded);
  if (ws.isBlockedExact(preNorm)) {
    throw new CortexError("workspace_not_allowed", `禁止在系统或磁盘根目录执行托管任务: ${rawCwd}`);
  }

  let resolved: string;
  try {
    resolved = await realpath(expanded);
  } catch {
    throw new CortexError("workspace_not_allowed", `工作目录不存在或无法访问: ${rawCwd}`);
  }

  try {
    const st = await stat(resolved);
    if (!st.isDirectory()) {
      throw new CortexError("workspace_not_allowed", `工作目录不是有效的文件夹: ${rawCwd}`);
    }
  } catch (err) {
    if (err instanceof CortexError) throw err;
    throw new CortexError("workspace_not_allowed", `工作目录无法访问: ${rawCwd}`);
  }

  const home = await realpath(os.homedir()).catch(() => os.homedir());
  const normResolved = ws.normalizePath(resolved);
  const normHome = ws.normalizePath(home);

  if (normResolved.toLowerCase() === normHome.toLowerCase()) {
    throw new CortexError("workspace_not_allowed", "禁止在用户主目录根目录直接执行托管任务");
  }

  if (ws.isBlockedExact(normResolved)) {
    throw new CortexError("workspace_not_allowed", `禁止在系统或磁盘根目录执行托管任务: ${resolved}`);
  }

  const candidates = [...ws.getBlockedPrefixes(home), ...extraBlocked];
  for (const blocked of candidates) {
    if (!blocked) continue;
    if (isSameOrInside(resolved, blocked, ws, true)) {
      throw new CortexError(
        "workspace_not_allowed",
        `禁止在高危系统/凭据目录执行托管任务: ${blocked}`,
      );
    }
    const realBlocked = await realpath(blocked).catch(() => null);
    if (realBlocked && realBlocked !== blocked && isSameOrInside(resolved, realBlocked, ws, true)) {
      throw new CortexError(
        "workspace_not_allowed",
        `禁止在高危系统/凭据目录执行托管任务: ${blocked}`,
      );
    }
  }

  return resolved;
}
