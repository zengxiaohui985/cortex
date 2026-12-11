import {existsSync} from "node:fs";
import {desktopLayout,readDesktopVersion} from "./desktop-layout.mjs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { homedir } from "node:os";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  readQoderCheckinAuth,
  readQoderPrivateFile,
} from "./qoder-checkin-auth.mjs";
import { queryQoderCheckin } from "./qoder-checkin.mjs";
import contract from "./checkin-contract.cjs";
const output = process.stdout.write.bind(process.stdout);
process.stdout.write = () => true;
process.stderr.write = () => true;
let identityChild;
for (const signal of ["SIGTERM", "SIGINT"])
  process.on(signal, () => {
    identityChild?.kill();
    process.exit(1);
  });
async function nativeIdentity(binary, account) {
  return new Promise((resolve, reject) => {
    const child = (identityChild = spawn(
      binary,
      ["4", "--account-stdin"],
      { stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
    ));
    let raw = "",
      value,
      failed = false;
    const timer = setTimeout(() => {
      failed = true;
      child.kill("SIGKILL");
    }, 25000);
    let stopTimer;
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify({ account }) + "\n");
    child.stderr.resume();
    child.stdout.on("data", (b) => {
      raw += b;
      if (raw.length > 65536) {
        failed = true;
        child.kill("SIGKILL");
        return;
      }
      if (value || !raw.includes("\n")) return;
      try {
        value = JSON.parse(raw.split("\n")[0]);
      } catch {
        failed = true;
      }
      child.kill();
      stopTimer = setTimeout(() => child.kill("SIGKILL"), 1500);
    });
    child.on("error", () => {
      failed = true;
    });
    child.on("close", () => {
      identityChild = undefined;
      clearTimeout(timer);
      clearTimeout(stopTimer);
      if (failed || !value) return reject(Error("device_unavailable"));
      for (const k of ["machineCode", "machineToken", "machineType"])
        if (
          typeof value[k] !== "string" ||
          !value[k] ||
          value[k].length > 4096 ||
          !/^\x21?[\x20-\x7e]+$/.test(value[k])
        )
          return reject(Error("device_unavailable"));
      resolve(value);
    });
  });
}
try {
  if (process.env.CORTEX_QODER_CHECKIN !== "1")
    throw Error("authorization_required");
  let raw = "";
  for await (const b of process.stdin) {
    raw += b;
    if (raw.length > 8192) throw Error("invalid_operation");
  }
  const input = JSON.parse(raw),
    app = process.argv[2],
    worker = process.argv[3];
  const layout=desktopLayout("qoder",app,process.platform,process.env,existsSync);
  if(!layout)throw Error("client_not_found");
  const product = JSON.parse(await readFile(layout.product,"utf8"));
  if (
    product.productId !== "qoder" ||
    product.dataDirectoryName !== "com.qoder.app.stable"
  )
    throw Error("client_incompatible");
  const machine = (
    await readQoderPrivateFile(
      join(layout.data, "auth.machine-id"),
      256,
    )
  ).trim();
  if (!/^[0-9a-f-]{36}$/i.test(machine)) throw Error("device_unavailable");
  const version=readDesktopVersion(layout);
  let auth, identity;
  const loadAuth = async () => {
    const current = await readQoderCheckinAuth(worker);
    if (auth && current.userId !== auth.userId)
      throw Error("checkin_account_changed");
    return current;
  };
  auth = await loadAuth();
  identity = await nativeIdentity(layout.identityHelper, auth.userId);
  const request = async (path, method, current) => {
    if (
      !(method === "GET" && path === "/sash/api/v1/me/campaigns") &&
      !(
        method === "POST" &&
        /^\/sash\/api\/v1\/me\/campaigns\/[A-Za-z0-9_-]{1,100}\/claim$/.test(
          path,
        )
      )
    )
      throw Error("invalid_operation");
    const r = await fetch("https://openapi.qoder.sh" + path, {
      method,
      redirect: "error",
      credentials: "omit",
      signal: AbortSignal.timeout(15000),
      headers: {
        Accept: "application/json",
        "User-Agent": "Qoder",
        Authorization: "Bearer " + current.token,
        "Cosy-ClientType": "10",
        "Cosy-Version": version.trim(),
        "Cosy-MachineOS":
          (process.arch === "arm64" ? "aarch64" : "x86_64") +
          "_" +
          process.platform,
        "Cosy-MachineId": machine,
        "Cosy-MachineCode": identity.machineCode,
        "Cosy-MachineToken": identity.machineToken,
        "Cosy-MachineType": identity.machineType,
      },
    });
    if (!r.ok) {
      await r.body?.cancel();
      throw Error("HTTP " + r.status);
    }
    const reader = r.body.getReader(),
      chunks = [];
    let bytes = 0;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > 1048576) throw Error("invalid_checkin_response");
        chunks.push(value);
      }
    } catch (e) {
      await reader.cancel().catch(() => {});
      throw e;
    } finally {
      reader.releaseLock();
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  };
  const snapshot = await queryQoderCheckin(input, { auth: loadAuth, request });
  output(JSON.stringify({ ok: true, snapshot }) + "\n");
} catch (e) {
  output(JSON.stringify({ ok: false, code: contract.failureCode(e) }) + "\n");
  process.exitCode = 1;
}
