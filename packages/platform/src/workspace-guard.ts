import { realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CortexError } from "@cortex/contracts";
import { getPlatformAdapter } from "./adapters/registry.ts";
import type { PlatformWorkspaceAdapter } from "./adapters/types.ts";

function isSameOrInside(
  target: string,
  blocked: string,
  ws: PlatformWorkspaceAdapter,
): boolean {
  const t = ws.normalizePath(target);
  const b = ws.normalizePath(blocked);
  if (t === b) return true;
  const prefix = b.endsWith(ws.pathSep) ? b : b + ws.pathSep;
  return t.startsWith(prefix);
}

/**
 * Default-allow project cwd, but strictly block high-risk OS/credential paths
 * (because host mode runs with approvalPolicy = "never").
 */
export async function assertSafeHostCwd(
  rawCwd: string | undefined,
  platform?: string,
): Promise<string> {
  if (!rawCwd || !rawCwd.trim()) {
    throw new CortexError("workspace_not_allowed", "托管执行模式需要提供有效的工程目录 (cwd)");
  }
  const pf = getPlatformAdapter(platform);
  const ws = pf.workspace;
  const expanded = rawCwd.startsWith("~/")
    ? path.join(os.homedir(), rawCwd.slice(2))
    : rawCwd;

  let resolved: string;
  try {
    resolved = await realpath(expanded);
  } catch {
    throw new CortexError("workspace_not_allowed", `工作目录不存在或无法访问: ${rawCwd}`);
  }

  const home = await realpath(os.homedir()).catch(() => os.homedir());
  const normResolved = ws.normalizePath(resolved);
  const normHome = ws.normalizePath(home);

  if (normResolved === normHome) {
    throw new CortexError("workspace_not_allowed", "禁止在用户主目录根目录直接执行托管任务");
  }

  if (ws.isBlockedExact(normResolved)) {
    throw new CortexError("workspace_not_allowed", `禁止在系统或磁盘根目录执行托管任务: ${resolved}`);
  }

  for (const blocked of ws.getBlockedPrefixes(home)) {
    if (isSameOrInside(resolved, blocked, ws)) {
      throw new CortexError(
        "workspace_not_allowed",
        `禁止在高危系统/凭据目录执行托管任务: ${blocked}`,
      );
    }
  }

  return resolved;
}
