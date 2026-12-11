import {findInstalledDesktop} from "./desktop-layout.mjs";
import { readFile } from "node:fs/promises";
import { webcrypto } from "node:crypto";
import vm from "node:vm";

/** Only the installed application's pure byteCrypto module is evaluated. */
export async function installedTraeStorageCodec(
  app,
) {
  const layout=findInstalledDesktop("trae",{appPath:app});
  if(!layout)throw Error("client_not_found");
  const source = await readFile(layout.main, "utf8");
  const codec = traeStorageCodecFromSource(source);
  // Probe with public text before handling the authorized login record. This
  // detects changed module semantics without using or exposing a real credential.
  const probe = "Cortex storage codec compatibility check";
  if (await codec.decode(await codec.encode(probe)) !== probe)
    throw new Error("Trae storage codec changed; revalidation required");
  return codec;
}

export function traeStorageCodecFromSource(source) {
  const marker = source.indexOf('"out-build/vs/base/common/byteCrypto.js"');
  // Module paths survive minification; local variable/function names do not.
  const start = source.lastIndexOf(");async function ", marker) + 2;
  const end = source.indexOf("}})", marker) + 3;
  const binding = source.slice(Math.max(0, marker - 100), marker)
    .match(/([\w$]+)=([\w$]+)\(\{$/);
  if (start < 2 || marker < start || end < marker || end - start > 20000 || !binding)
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
    [binding[2]]: (modules) => () => Object.values(modules)[0](),
  });
  const assignments = [...code.matchAll(/([\w$]+)=async [\w$]+=>\{/g)];
  const functions = assignments.map((m, i) => ({
    name: m[1], body: code.slice(m.index, assignments[i + 1]?.index ?? code.length),
  }));
  const decoder = functions.find((f) => /\batob\(/.test(f.body) && /new TextDecoder/.test(f.body));
  const encoder = functions.find((f) => /\bbtoa\(/.test(f.body) && /new TextEncoder/.test(f.body));
  if (!decoder || !encoder) throw new Error("Storage codec unavailable");
  const codec = new vm.Script(
    code + `;${binding[1]}();({encode:${encoder.name},decode:${decoder.name}});`,
  ).runInContext(context, { timeout: 1000 });
  if (typeof codec.decode !== "function")
    throw new Error("Storage codec unavailable");
  return codec;
}
