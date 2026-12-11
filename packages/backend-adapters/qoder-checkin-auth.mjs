import {readOwnedPrivateFile as readQoderPrivateFile} from "./local-client-files.mjs";
import { readFile, open, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { webcrypto } from "node:crypto";
import vm from "node:vm";
/** Only current installed official WASM glue is evaluated; no vendor files are copied into Cortex. */
export async function installedQoderCredentialCodec(worker) {
  const source = await readFile(worker, "utf8");
  const marker = source.indexOf("credential_storage_decrypt:()=>");
  const binding = [
    ...source.slice(0, marker).matchAll(/([\w$]+)\(([\w$]+),\{ClientContext:/g),
  ].at(-1);
  if (marker < 0 || !binding) throw Error("client_incompatible");
  const [, exporter, object] = binding;
  const start = source.lastIndexOf(object + "={};", marker),
    end = source.indexOf("});import", marker) + 3;
  if (start < 0 || end < marker || end - start > 100000)
    throw Error("client_incompatible");
  let code = "var " + source.slice(start, end);
  const obfuscation = source
    .slice(0, 500)
    .match(/const ([\w$]+)=\(s,k="([^"]{1,128})"\)=>/);
  if (obfuscation) {
    const [, name, key] = obfuscation;
    code = code.replace(
      new RegExp(name.replace(/\$/g, "\\$") + '\\("([A-Za-z0-9+/=]*)"\\)', "g"),
      (_, x) => {
        const b = Buffer.from(x, "base64");
        for (let i = 0; i < b.length; i++)
          b[i] ^= key.charCodeAt(i % key.length);
        return JSON.stringify(b.toString());
      },
    );
  }
  // This adapter initializes supplied WASM bytes synchronously. Remove the
  // unused URL/fetch initializer; retain the original deny rules for all code
  // that can run in the VM instead of widening its network/process capabilities.
  const exported = code.indexOf(exporter + "(" + object + ",");
  const defaultName = code
    .slice(exported)
    .match(/default:\(\)=>(([\w$]+))/)?.[1];
  const networkInit = defaultName
    ? code.lastIndexOf("async function " + defaultName + "(", exported)
    : -1;
  if (
    exported < 0 ||
    networkInit < 0 ||
    !code.slice(networkInit, exported).trimEnd().endsWith("}")
  )
    throw Error("client_incompatible");
  code =
    code.slice(0, networkInit) +
    "async function " +
    defaultName +
    '(){throw Error("unsupported_operation")}' +
    code.slice(exported);
  code = code.replaceAll(
    "import.meta.url",
    JSON.stringify(pathToFileURL(worker).href),
  );
  if (/\b(?:require|process|fetch|import|eval)\s*\(/.test(code))
    throw Error("client_incompatible");
  const init = code.match(/,([\w$]+)=([\w$]+)\(\(\)=>\{/);
  const wasm = [
    ...source.slice(0, start).matchAll(/="(AGFzb[A-Za-z0-9+/=]+)"/g),
  ].at(-1)?.[1];
  if (!init || !wasm) throw Error("client_incompatible");
  const context = vm.createContext({
    Buffer,
    TextEncoder,
    TextDecoder,
    crypto: webcrypto,
    URL,
    Request,
    Response,
    console: { warn() {} },
    [exporter]: (a, b) =>
      Object.defineProperties(
        a,
        Object.fromEntries(Object.entries(b).map(([k, get]) => [k, { get }])),
      ),
    [init[2]]: (fn) => () => fn(),
  });
  const api = new vm.Script(code + ";" + init[1] + "();" + object).runInContext(
    context,
    { timeout: 2000 },
  );
  api.initSync(Buffer.from(wasm, "base64"));
  const key = "public-test-key!";
  const probe = "Cortex credential codec self-check";
  if (
    api.credential_storage_decrypt(
      api.credential_storage_encrypt(probe, key),
      key,
    ) !== probe
  )
    throw Error("client_incompatible");
  return {
    decode: (record, machine) =>
      api.credential_storage_decrypt(record, machine.slice(0, 16)),
  };
}
export {readOwnedPrivateFile as readQoderPrivateFile} from "./local-client-files.mjs";
export async function readQoderCheckinAuth(
  worker,
  root = join(homedir(), ".qoder"),
) {
  const machine = (
    await readQoderPrivateFile(join(root, ".auth/machine_id"), 256)
  ).trim();
  if (!/^[0-9a-f-]{36}$/i.test(machine)) throw Error("device_unavailable");
  const codec = await installedQoderCredentialCodec(worker);
  const user = JSON.parse(
    codec.decode(await readQoderPrivateFile(join(root, ".auth/user")), machine),
  );
  const token = user.security_oauth_token || user.access_token;
  if (
    typeof user.uid !== "string" ||
    !user.uid ||
    typeof token !== "string" ||
    !token ||
    /[\r\n]/.test(token)
  )
    throw Error("login_required");
  return { userId: user.uid, token };
}
