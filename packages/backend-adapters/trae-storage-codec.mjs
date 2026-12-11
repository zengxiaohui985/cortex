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
  const source = await readFile(
    join(resourcesDir, "app", "out", "main.js"),
    "utf8",
  );
  const codec = traeStorageCodecFromSource(source);
  // Probe with public text before handling the authorized login record. This
  // detects changed module semantics without using or exposing a real credential.
  const probe = "Cortex storage codec compatibility check";
  if ((await codec.decode(await codec.encode(probe))) !== probe)
    throw new Error("Trae storage codec changed; revalidation required");
  return codec;
}

export function traeStorageCodecFromSource(source) {
  const marker = source.indexOf('"out-build/vs/base/common/byteCrypto.js"');
  // Module paths survive minification; local variable/function names do not.
  const start = source.lastIndexOf(");async function ", marker) + 2;
  const end = source.indexOf("}})", marker) + 3;
  const binding = source
    .slice(Math.max(0, marker - 100), marker)
    .match(/([\w$]+)=([\w$]+)\(\{$/);
  if (
    start < 2 ||
    marker < start ||
    end < marker ||
    end - start > 20000 ||
    !binding
  )
    throw new Error("Trae storage codec changed; revalidation required");
  const code = source.slice(start, end);
  if (/\b(?:process|require|fetch|import|eval)\b/.test(code))
    throw new Error("Unexpected storage codec dependency");
  const [, initName, binderName] = binding;
  const body = source.slice(marker, end);
  const fnNames = [...body.matchAll(/([\w$]+)=async\s+/g)].map((m) => m[1]);
  const encodeName = fnNames[0];
  const decodeName = fnNames[1];
  if (!encodeName || !decodeName)
    throw new Error("Trae storage codec changed; revalidation required");
  const context = vm.createContext({
    crypto: webcrypto,
    TextEncoder,
    TextDecoder,
    atob,
    btoa,
    [binderName]: (modules) => () => Object.values(modules)[0](),
  });
  const codec = new vm.Script(
    `${code};${initName}();({encode:${encodeName},decode:${decodeName}});`,
  ).runInContext(context, { timeout: 1000 });
  if (
    typeof codec.encode !== "function" ||
    typeof codec.decode !== "function"
  )
    throw new Error("Storage codec unavailable");
  return codec;
}
