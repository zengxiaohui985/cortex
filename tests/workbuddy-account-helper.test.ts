import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { createServer, createConnection } from "node:net";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";

test(
  "account helper binds bootstrap to its child identity, authenticates reads and exposes no arbitrary account RPC",
  { timeout: 15000 },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "wb-points-test-"));
    try {
      const official = join(dir, "official");
      await mkdir(official);
      const files: Record<string, string> = {
        "app-lifetime-job.js":
          "exports.D=()=>{};exports.C=x=>x;exports.w=()=>{};",
        "log-acl-guard.js":
          'exports.to=()=>{};exports._o=x=>x.policy==="off";exports.xo=()=>({status:"ready"});exports.bo=()=>{};',
        "dev-env-override.js": 'exports._i="Fixture";',
        "file-authentication-storage.js":
          'exports.t=class{async restore(){this.scheduleCredentialMigration();await this.migrateLegacySession();return {auth:{accessToken:"PRIVATE_TOKEN"},account:{uid:"PRIVATE_ID"}};}dispose(){}};',
        "tar.js":
          'exports.Et=class{http={defaults:{}};async getAccountUsage(){return {usageLeft:12.34,usageTotal:20,usageUsed:7.66,account:"PRIVATE_ACCOUNT",auth:"PRIVATE_TOKEN",resources:["PRIVATE_PACKAGE"]}}};',
      };
      await Promise.all(
        Object.entries(files).map(([n, v]) => writeFile(join(official, n), v)),
      );
      const product = join(dir, "product.json");
      await writeFile(
        product,
        JSON.stringify({
          productName: "WorkBuddy",
          genieVersion: "99.1.0",
          endpoint: "https://www.workbuddy.cn",
          authentication: { id: "workbuddy-desktop" },
        }),
      );
      for (const valid of [false, true]) {
        const control = join(dir, valid ? "c1.sock" : "c0.sock"),
          bootstrap = join(dir, valid ? "b1.sock" : "b0.sock");
        let readyResolve: (v: any) => void = () => {};
        const ready = new Promise<any>((resolve) => {
          readyResolve = resolve;
        });
        const server = createServer((socket) => {
          let buffer = "";
          socket.on("data", (chunk) => {
            buffer += chunk.toString();
            const i = buffer.indexOf("\n");
            if (i < 0) return;
            const msg = JSON.parse(buffer.slice(0, i));
            assert.equal(msg.method, "session.ready");
            socket.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: { ok: true },
              }) + "\n",
            );
            readyResolve(msg.params);
          });
        });
        server.listen(control);
        await once(server, "listening");
        const password = "test-only-" + "x".repeat(32),
          token = "test-sidecar-token",
          sessionId = "aether-test-points";
        const child = spawn(
          process.execPath,
          [
            fileURLToPath(
              new URL(
                "../packages/backend-adapters/workbuddy-account-helper.cjs",
                import.meta.url,
              ),
            ),
            official,
          ],
          {
            env: {
              ...process.env,
              WORKBUDDY_CONFIG_DIR: dir,
              ACC_PRODUCT_CONFIG_PATH: product,
              CODEBUDDY_GATEWAY_PASSWORD: password,
              CODEBUDDY_SIDECAR_READY_SOCKET: control,
              CODEBUDDY_SIDECAR_READY_TOKEN: token,
              CODEBUDDY_SIDECAR_READY_SESSION_ID: sessionId,
              CODEBUDDY_SIDECAR_CREDENTIAL_BOOTSTRAP_SOCKET: bootstrap,
              WORKBUDDY_AT_REST_ENCRYPTION: "off",
            },
            stdio: "ignore",
          },
        );
        const exit = once(child, "exit");
        try {
          let socket: any;
          for (let i = 0; i < 100; i++) {
            try {
              socket = await new Promise((resolve, reject) => {
                const s = createConnection(bootstrap);
                s.once("error", reject);
                s.once("connect", () => resolve(s));
              });
              break;
            } catch {
              await delay(10);
            }
          }
          assert.ok(socket, "bootstrap receiver started");
          const response = new Promise<string>((resolve) => {
            let s = "";
            socket.on("data", (c: Buffer) => (s += c.toString()));
            socket.once("close", () => resolve(s));
          });
          socket.write(
            JSON.stringify({
              version: 1,
              pid: valid ? child.pid : 0,
              sessionId,
              token,
              bootstrap: { policy: "off" },
            }) + "\n",
          );
          if (!valid) {
            assert.equal(await response, "");
            assert.equal((await exit)[0], 1);
            continue;
          }
          assert.equal(JSON.parse(await response).ok, true);
          const identity = await ready;
          assert.equal(identity.pid, child.pid);
          const base = `http://127.0.0.1:${identity.port}`;
          assert.equal((await fetch(base + "/account/credits")).status, 401);
          const headers = { authorization: "Bearer " + password };
          assert.equal(
            (
              await fetch(base + "/account/credits", {
                method: "POST",
                headers,
              })
            ).status,
            405,
          );
          assert.equal(
            (await fetch(base + "/getToken", { headers })).status,
            404,
          );
          const snapshot = await (
            await fetch(base + "/account/credits", { headers })
          ).json();
          assert.equal(snapshot.usageLeft, 12.34);
          assert.equal(snapshot.usageUsed, 7.66);
          assert.ok(!JSON.stringify(snapshot).includes("PRIVATE"));
        } finally {
          if (child.exitCode === null) {
            child.kill();
            await exit;
          }
          server.close();
        }
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);
