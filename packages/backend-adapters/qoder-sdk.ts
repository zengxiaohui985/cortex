import { access } from "node:fs/promises";
import { join } from "node:path";
import { locateClients, type LocateOptions } from "../core/locator.ts";
import { resolveElectronAppLayout } from "../core/platform.ts";
import { BackendError } from "./error.ts";
export type QoderInstallation = {
  electron: string;
  sdk: string;
  worker: string;
};
export type QoderSdkOptions = {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  appPath?: string;
  exists?: (p: string) => boolean;
  locateOptions?: LocateOptions;
  accessImpl?: (path: string) => Promise<void>;
  access?: (path: string) => Promise<void>;
};
/** All executable and SDK files stay in the user's installed desktop bundle. */
export async function installedQoderSdk(
  options: QoderSdkOptions = {},
): Promise<QoderInstallation> {
  const plat = options.platform ?? process.platform;
  const found = options.appPath
    ? { found: true, path: options.appPath }
    : locateClients(
        {},
        {
          platform: plat,
          env: options.env,
          exists: options.exists,
          ...options.locateOptions,
        },
      ).find((c) => c.id === "qoder-client");
  if (!found?.found || !found.path || !["darwin", "win32"].includes(plat))
    throw new BackendError(
      "qoder_unavailable",
      "未检测到用户安装的 Qoder 桌面客户端，请自行安装后重新扫描。",
      "qoder_runtime_unavailable",
    );
  const layout = resolveElectronAppLayout(found.path, {
    platform: plat,
    macExecutable: "Qoder",
    winExecutable: "Qoder.exe",
  });
  const installation: QoderInstallation = {
    electron: layout.executable,
    sdk: join(
      layout.asarPath,
      "node_modules",
      "@qoder-ai",
      "qoder-agent-sdk",
      "dist",
      "index.js",
    ),
    worker: join(
      layout.unpackedDir,
      "node_modules",
      "@qoder-ai",
      "qoder-agent-sdk",
      "dist",
      "_worker",
      "qoder-worker-runtime.obf.mjs",
    ),
  };
  const checkAccess = options.accessImpl ?? options.access ?? access;
  try {
    await Promise.all([
      checkAccess(installation.electron),
      checkAccess(layout.asarPath),
      checkAccess(installation.worker),
    ]);
  } catch {
    throw new BackendError(
      "qoder_unavailable",
      "Qoder 安装包缺少可用运行时，请检查用户安装的官方客户端。",
      "qoder_runtime_unavailable",
    );
  }
  return installation;
}
