import { access } from "node:fs/promises";
import {desktopLayout} from "./desktop-layout.mjs";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { locateClients } from "../core/locator.ts";
import { BackendError } from "./error.ts";
export type QoderInstallation = {
  electron: string;
  sdk: string;
  worker: string;
};
/** All executable and SDK files stay in the user's installed desktop bundle. */
export async function installedQoderSdk(options: {platform?:NodeJS.Platform;env?:NodeJS.ProcessEnv;appPath?:string;exists?:(p:string)=>boolean;access?:(p:string)=>Promise<void>} = {}): Promise<QoderInstallation> {
  const platform=options.platform??process.platform,env=options.env??process.env;
  const found = options.appPath?{found:true,path:options.appPath}:locateClients({}, {platform,env,exists:options.exists}).find((c) => c.id === "qoder-client");
  if (!found?.found || !found.path || !["darwin","win32"].includes(platform))
    throw new BackendError(
      "qoder_unavailable",
      "未检测到用户安装的 Qoder 桌面客户端，请自行安装后重新扫描。",
      "qoder_runtime_unavailable",
    );
  const layout=desktopLayout("qoder",found.path,platform,env,options.exists??existsSync);
  if(!layout)throw new BackendError("qoder_unavailable","Qoder 安装路径无效，请选择桌面程序或安装目录。","qoder_runtime_unavailable");
  const installation={electron:layout.executable,sdk:layout.sdk,worker:layout.worker};
  try {
    await Promise.all([
      (options.access??access)(installation.electron),
      (options.access??access)(layout.product),
      (options.access??access)(installation.worker),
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
