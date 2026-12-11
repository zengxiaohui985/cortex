import { readFile } from "node:fs/promises";
import { webcrypto } from "node:crypto";
import { join } from "node:path";
import vm from "node:vm";
import {
  findTraeDesktopApp,
  resolveElectronResourcesDir,
} from "./platform-helpers.mjs";

/** Only the installed application's pure byteCrypto module is evaluated. */
export async function installedTraeStorageCodec(
  app = findTraeDesktopApp(),
  platform = process.platform,
) {
  const resourcesDir = resolveElectronResourcesDir(app, platform);
  const source = await readFile(join(resourcesDir, "app", "out", "main.js"), "utf8");
  const marker = source.indexOf('"out-build/vs/base/common/byteCrypto.js"');
  const start = source.lastIndexOf("async function UT(", marker);
  const end = source.indexOf("),wU,WT,yU,Qfe=b", marker) + 1;
  if (start < 0 || marker < start || end < marker || end - start > 20000)
    throw new Error("Trae storage codec changed; revalidation required");
  const code = source.slice(start, end);
  if (/\b(?:process|require|fetch|import|eval)\b/.test(code))
    throw new Error("Unexpected storage codec dependency");
  const context = vm.createContext({
    crypto: webcrypto,
    TextEncoder,
    TextDecoder,
    atob,
    btoa,
    b: (modules) => () => Object.values(modules)[0](),
  });
  const codec = new vm.Script(
    code + ";vU();({encode:Rm,decode:Mb});",
  ).runInContext(context, { timeout: 1000 });
  if (typeof codec.decode !== "function")
    throw new Error("Storage codec unavailable");
  return codec;
}
