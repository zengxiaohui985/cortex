import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { codeoPaths } from "../packages/core/phanthy-codeo.ts";
import { command } from "./phanthy-command.mjs";

async function check(path, cwd) {
  const [exe, args, raw] = command(path);
  const child = spawn(exe, args, {
    cwd,
    windowsHide: true,
    windowsVerbatimArguments: raw,
    stdio: ["pipe", "pipe", "ignore"],
  });
  const lines = createInterface({ input: child.stdout });
  return new Promise((resolve, reject) => {
    let info, failure;
    const timer = setTimeout(() => {
      failure = Error("ACP timeout");
      child.kill();
    }, 12000);
    child.on("error", (e) => {
      failure = e;
    });
    child.stdin.on("error", (e) => {
      failure = e;
    });
    child.once("close", () => {
      clearTimeout(timer);
      lines.close();
      if (failure || !info) reject(failure ?? Error("No ACP v1 response"));
      else resolve(info);
    });
    lines.on("line", (line) => {
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (msg?.id !== 1 || msg.method || msg.jsonrpc !== "2.0") return;
      if (msg.result?.protocolVersion === 1 && msg.result.agentCapabilities) {
        info = {
          path,
          protocol: 1,
          version: msg.result.agentInfo?.version ?? null,
          loadSession: msg.result.agentCapabilities.loadSession === true,
        };
      }
      child.stdin.end();
    });
    child.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: "Cortex ACP check", version: "1.0.0" },
        },
      }) + "\n",
    );
  });
}

const cwd = await mkdtemp(join(tmpdir(), "cortex-acp-check-"));
try {
  const candidates = codeoPaths();
  let found = false;
  for (const path of candidates) {
    try {
      console.log(JSON.stringify(await check(path, cwd)));
      found = true;
      break;
    } catch (e) {
      if (e.code !== "ENOENT") console.error(path, e.code ?? e.message);
    }
  }
  if (!found) {
    console.error(
      "No compatible phanthy-codeo. Check PATH or CORTEX_PHANTHY_CODEO.",
    );
    process.exitCode = 1;
  }
} finally {
  await rm(cwd, { recursive: true, force: true });
}
