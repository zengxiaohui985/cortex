import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { buildIsolatedHelperEnv } from "../core/platform.ts";
import { resourceLimits } from "../core/resource-limits.ts";
import { BackendError } from "./error.ts";
const exec = promisify(execFile);

/** One short-lived process; only sanitized quota data returns to the gateway. */
export async function readTraeDesktopCredits(run = exec) {
  if (process.env.CORTEX_TRAE_CREDITS !== "1")
    throw new BackendError(
      "trae_credits_unavailable",
      "尚未启用 Trae 官方积分查询授权。",
    );
  try {
    const result = await run(
      process.execPath,
      [fileURLToPath(new URL("./trae-credits-helper.mjs", import.meta.url))],
      {
        timeout: 20000,
        maxBuffer: resourceLimits.upstreamBytes,
        // Preserve OS runtime paths (e.g. Windows APPDATA/LOCALAPPDATA) while
        // never inheriting other client credentials or inference keys.
        env: buildIsolatedHelperEnv({
          CORTEX_TRAE_CREDITS: "1",
          CORTEX_TRAE_APP: process.env.CORTEX_TRAE_APP,
          GATEWAY_UPSTREAM_LIMIT_MIB: String(
            resourceLimits.upstreamBytes / 1024 / 1024,
          ),
        }),
      },
    );
    const value = JSON.parse(String(result.stdout));
    if (!value.ok || !value.quota) throw new Error("unavailable");
    return value.quota;
  } catch {
    throw new BackendError(
      "trae_credits_unavailable",
      "暂时无法读取 Trae 积分，请确认 Trae CN 已登录；客户端升级后可能需要重新验证。",
    );
  }
}
