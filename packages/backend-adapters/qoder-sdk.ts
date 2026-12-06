import { access } from "node:fs/promises";
import { join, resolve } from "node:path";
import { locateClients } from "../core/locator.ts";
import { BackendError } from "./error.ts";
export type QoderInstallation = {
  electron: string;
  sdk: string;
  worker: string;
};
/** All executable and SDK files stay in the user's installed desktop bundle. */
export async function installedQoderSdk(): Promise<QoderInstallation> {
  const found = locateClients().find((c) => c.id === "qoder-client");
  if (!found?.found || !found.path || process.platform !== "darwin")
    throw new BackendError(
      "qoder_unavailable",
      "未检测到用户安装的 Qoder 桌面客户端，请自行安装后重新扫描。",
      "qoder_runtime_unavailable",
    );
  const app = resolve(found.path);
  const archive = join(app, "Contents/Resources/app.asar");
  const installation = {
    electron: join(app, "Contents/MacOS/Qoder"),
    sdk: join(archive, "node_modules/@qoder-ai/qoder-agent-sdk/dist/index.js"),
    worker:
      archive +
      ".unpacked/node_modules/@qoder-ai/qoder-agent-sdk/dist/_worker/qoder-worker-runtime.obf.mjs",
  };
  try {
    await Promise.all([
      access(installation.electron),
      access(archive),
      access(installation.worker),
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
