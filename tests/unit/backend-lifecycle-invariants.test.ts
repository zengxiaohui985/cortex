import assert from "node:assert/strict";
import { chmodSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import { spawn } from "node:child_process";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { CortexError, type CanonicalEvent, type SecretStore } from "@cortex/contracts";
import { getPlatformAdapter } from "@cortex/platform";
import {
  AntigravityBackend,
  CodexBackend,
  TraeBackend,
} from "@cortex/backends";
import {
  AsyncEventQueue,
  assertOwnedRegularFile,
  assertOwnedRegularFileSync,
  iterateSsePayloads,
} from "../../packages/backends/src/shared/async-utils.ts";
import {
  streamCodeoAnthropicSse,
  streamCodeoResponsesSse,
} from "../../packages/backends/src/families/phanthy/codeo-protocol.ts";
import {
  cancelCodeBuddyOAuth,
  startCodeBuddyOAuth,
} from "../../packages/backends/src/families/workbuddy/cloud.ts";
import { CodeBuddyAcpRuntime } from "../../packages/backends/src/families/workbuddy/acp-runtime.ts";
import { readTraeOfflineModels } from "../../packages/backends/src/families/trae/catalog.ts";
import { LobsterAIDshRpcClient } from "../../packages/backends/src/families/lobsterai/dsh-rpc.ts";
import type { TraeAuthManager, TraeAuthSession } from "../../packages/backends/src/families/trae/auth.ts";
import { assertProperty } from "../_helpers/property.ts";

function memorySecrets(): SecretStore {
  const map = new Map<string, string>();
  return {
    async get(key) {
      return map.get(key) ?? null;
    },
    async set(key, value) {
      map.set(key, value);
    },
    async delete(key) {
      map.delete(key);
    },
    async has(key) {
      return map.has(key);
    },
    async healthCheck() {
      return true;
    },
  };
}

function makeChunkedSseResponse(chunks: string[]): Response {
  const enc = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      for (const c of chunks) {
        controller.enqueue(enc.encode(c));
        await Promise.resolve();
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

async function getFreePorts(count: number): Promise<number[]> {
  const servers: net.Server[] = [];
  const ports: number[] = [];
  try {
    for (let i = 0; i < count; i += 1) {
      const srv = net.createServer();
      await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
      servers.push(srv);
      const addr = srv.address() as net.AddressInfo;
      ports.push(addr.port);
    }
    return ports;
  } finally {
    await Promise.all(servers.map((s) => new Promise<void>((r) => s.close(() => r()))));
  }
}

async function writeMockNodeExe(dir: string, baseName: string, jsBody: string): Promise<string> {
  const scriptJs = path.join(dir, `${baseName}.mjs`);
  await writeFile(scriptJs, jsBody, "utf8");
  if (getPlatformAdapter().id === "win32") {
    const cmdPath = path.join(dir, `${baseName}.cmd`);
    await writeFile(cmdPath, `@echo off\r\n"${process.execPath}" "${scriptJs}" %*\r\n`, "utf8");
    return cmdPath;
  }
  const shPath = path.join(dir, `${baseName}.sh`);
  await writeFile(shPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptJs}" "$@"\n`, "utf8");
  chmodSync(shPath, 0o755);
  return shPath;
}

describe("Batch 4 backend lifecycle, streaming & security invariants", () => {
  it("AsyncEventQueue preserves FIFO items prior to fail() and unblocks consumers on close()", async () => {
    const q1 = new AsyncEventQueue<number>();
    q1.push(1);
    q1.push(2);
    q1.fail(new Error("boom"));
    const got: number[] = [];
    await assert.rejects(async () => {
      for await (const item of q1) got.push(item);
    }, /boom/);
    assert.deepEqual(got, [1, 2]);

    const q2 = new AsyncEventQueue<string>();
    const iter = q2[Symbol.asyncIterator]();
    const pendingNext = iter.next();
    q2.close();
    const res = await pendingNext;
    assert.equal(res.done, true);
  });

  it("Property: iterateSsePayloads handles random chunk splits, CRLF separators, and aborts", async () => {
    await assertProperty("sse chunk invariance", { runs: 60 }, async (rng) => {
      const count = rng.int(1, 8);
      const sep = rng.bool() ? "\r\n\r\n" : "\n\n";
      const lineEnd = rng.bool() ? "\r\n" : "\n";
      const expected: string[] = [];
      let full = "";
      for (let i = 0; i < count; i += 1) {
        const val = JSON.stringify({ idx: i, txt: rng.string({ maxLen: 24, alphabet: "abc123 \t" }) });
        expected.push(val);
        if (rng.bool()) {
          const mid = Math.floor(val.length / 2);
          full += `event: message${lineEnd}data: ${val.slice(0, mid)}${lineEnd}data: ${val.slice(mid)}${sep}`;
        } else {
          full += `data: ${val}${sep}`;
        }
      }
      const chunks: string[] = [];
      for (let pos = 0; pos < full.length; ) {
        const step = rng.int(1, 7);
        chunks.push(full.slice(pos, pos + step));
        pos += step;
      }
      const out: string[] = [];
      for await (const payload of iterateSsePayloads(
        makeChunkedSseResponse(chunks),
        new AbortController().signal,
        { label: "prop" },
      )) {
        out.push(payload);
      }
      assert.deepEqual(
        out.map((s) => s.replace(/\n/g, "")),
        expected,
      );
    });

    const ac = new AbortController();
    ac.abort(new CortexError("cancelled", "aborted", { httpStatus: 499 }));
    await assert.rejects(async () => {
      for await (const _ of iterateSsePayloads(
        makeChunkedSseResponse(["data: {}\n\n"]),
        ac.signal,
        { label: "abort" },
      )) {
        // noop
      }
    }, (err: unknown) => err instanceof CortexError && err.code === "cancelled");
  });

  it("Codeo Responses & Anthropic SSE detect truncated EOF and mid-stream error frames", async () => {
    const truncatedResponses = makeChunkedSseResponse([
      'data: {"type":"response.output_text.delta","delta":"half"}\r\n\r\n',
    ]);
    await assert.rejects(async () => {
      for await (const _ of streamCodeoResponsesSse(truncatedResponses, new AbortController().signal)) {
        // consume
      }
    }, /提前中断/);

    const failedResponses = makeChunkedSseResponse([
      'data: {"type":"response.failed","response":{"error":{"message":"quota exhausted"}}}\n\n',
    ]);
    await assert.rejects(async () => {
      for await (const _ of streamCodeoResponsesSse(failedResponses, new AbortController().signal)) {
        // consume
      }
    }, /quota exhausted/);

    const truncatedAnthropic = makeChunkedSseResponse([
      'data: {"type":"message_start","message":{"usage":{"input_tokens":5}}}\n\n',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}\n\n',
    ]);
    await assert.rejects(async () => {
      for await (const _ of streamCodeoAnthropicSse(truncatedAnthropic, new AbortController().signal)) {
        // consume
      }
    }, /提前中断/);

    const cleanAnthropic = makeChunkedSseResponse([
      'data: {"type":"message_start","message":{"usage":{"input_tokens":5}}}\r\n\r\n',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\r\n\r\n',
      'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}\r\n\r\n',
    ]);
    const evs: CanonicalEvent[] = [];
    for await (const ev of streamCodeoAnthropicSse(cleanAnthropic, new AbortController().signal)) {
      evs.push(ev);
    }
    assert.equal(evs.some((e) => e.type === "done" && e.finishReason === "stop"), true);
  });

  it("CodexBackend forwards multi-turn transcript, surfaces stderr tail, handles EPIPE & extraBlockedPaths", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "cortex-codex-inv-"));
    try {
      const blockedDataDir = path.join(dir, "gateway-data");
      const workDir = path.join(dir, "work");
      const mockScript = path.join(dir, "mock-codex.mjs");
      await mkdir(blockedDataDir, { recursive: true });
      await mkdir(workDir, { recursive: true });
      await writeFile(
        mockScript,
        `
        import readline from "node:readline";
        const rl = readline.createInterface({ input: process.stdin });
        rl.on("line", (line) => {
          const msg = JSON.parse(line);
          if (msg.method === "thread/start") {
            process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { threadId: "t-hist" } }) + "\\n");
          } else if (msg.method === "turn/start") {
            process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { turnId: "u-hist" } }) + "\\n");
            process.stdout.write(JSON.stringify({
              jsonrpc: "2.0",
              method: "turn/delta",
              params: { text: JSON.stringify({ input: msg.params.input }) }
            }) + "\\n");
            process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "turn/completed", params: { exitCode: "0" } }) + "\\n");
          }
        });
        `,
        "utf8",
      );

      const backend = new CodexBackend({
        command: process.execPath,
        args: [mockScript],
        extraBlockedPaths: [blockedDataDir],
      });

      await assert.rejects(async () => {
        for await (const _ of backend.execute({
          request: {
            protocol: "openai_chat",
            model: "gpt-5.3-codex",
            messages: [{ role: "user", content: "hi" }],
            stream: true,
            thinkingDisabled: false,
            cwd: blockedDataDir,
          },
          actualModel: "gpt-5.3-codex",
          resolvedEffortWord: null,
          preset: "host",
          signal: new AbortController().signal,
        })) {
          // noop
        }
      }, /禁止/);

      const events: CanonicalEvent[] = [];
      for await (const ev of backend.execute({
        request: {
          protocol: "openai_chat",
          model: "gpt-5.3-codex",
          messages: [
            { role: "user", content: "first question" },
            { role: "assistant", content: "first answer" },
            { role: "user", content: "follow up" },
          ],
          stream: true,
          thinkingDisabled: false,
          cwd: workDir,
        },
        actualModel: "gpt-5.3-codex",
        resolvedEffortWord: null,
        preset: "host",
        signal: new AbortController().signal,
      })) {
        events.push(ev);
      }
      const delta = events.find((e) => e.type === "text_delta") as { type: "text_delta"; text: string };
      const parsed = JSON.parse(delta.text) as { input: string };
      assert.match(parsed.input, /first question/);
      assert.match(parsed.input, /first answer/);
      assert.match(parsed.input, /follow up/);

      const crashScript = path.join(dir, "crash-codex.mjs");
      await writeFile(
        crashScript,
        `process.stderr.write("fatal-codex-stderr-detail\\n"); process.exit(2);\n`,
        "utf8",
      );
      const crashBackend = new CodexBackend({
        command: process.execPath,
        args: [crashScript],
      });
      await assert.rejects(async () => {
        for await (const _ of crashBackend.execute({
          request: {
            protocol: "openai_chat",
            model: "gpt-5.3-codex",
            messages: [{ role: "user", content: "hi" }],
            stream: true,
            thinkingDisabled: false,
            cwd: workDir,
          },
          actualModel: "gpt-5.3-codex",
          resolvedEffortWord: null,
          preset: "host",
          signal: new AbortController().signal,
        })) {
          // noop
        }
      }, /fatal-codex-stderr-detail|异常退出/);
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("AntigravityBackend enforces maxActiveProcesses stampede limit before sessionFactory & closes all sessions", async () => {
    let inflightFactory = 0;
    let peakFactory = 0;
    let closedCount = 0;
    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((r) => {
      releaseBarrier = r;
    });

    const backend = new AntigravityBackend({
      maxActiveProcesses: 2,
      sessionFactory: async () => {
        inflightFactory += 1;
        peakFactory = Math.max(peakFactory, inflightFactory);
        await barrier;
        inflightFactory -= 1;
        return {
          sessionId: `s-${Math.random().toString(36).slice(2)}`,
          availableModels: [{ id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" }],
          currentModelId: "claude-sonnet-4-6",
          tierName: null,
          isAlive: true,
          async setModel() {},
          async prompt() {
            return { content: "ok", reasoning: "", usage: null, stopReason: "end_turn" };
          },
          async close() {
            closedCount += 1;
          },
        };
      },
    });

    const runOne = async (idx: number) => {
      for await (const _ of backend.execute({
        request: {
          protocol: "openai_chat",
          model: "claude-sonnet-4-6",
          messages: [{ role: "user", content: `req-${idx}` }],
          stream: true,
          thinkingDisabled: false,
          callerSessionHint: `sess-${idx}`,
        },
        actualModel: "claude-sonnet-4-6",
        resolvedEffortWord: null,
        preset: "enhanced",
        signal: new AbortController().signal,
      })) {
        // consume
      }
    };

    const promises = Array.from({ length: 6 }, (_, i) =>
      runOne(i).then(
        () => ({ ok: true as const }),
        (err) => ({ ok: false as const, err }),
      ),
    );
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(peakFactory, 2);
    releaseBarrier();
    const results = await Promise.all(promises);
    assert.equal(results.filter((r) => r.ok).length, 2);
    const rejected = results.filter((r) => !r.ok) as Array<{ ok: false; err: unknown }>;
    assert.equal(rejected.length, 4);
    for (const r of rejected) {
      assert.equal((r.err as CortexError).code, "session_pool_saturated");
      assert.equal((r.err as CortexError).httpStatus, 503);
    }

    await backend.close();
    assert.equal(closedCount, 2);
  });

  it("WorkBuddy parses split-chunk localhost port accurately & rejects insecure OAuth authUrl scheme", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "cortex-wb-inv-"));
    try {
      const secrets = memorySecrets();
      await assert.rejects(
        () =>
          startCodeBuddyOAuth({
            secrets,
            region: "cn",
            fetchImpl: async () =>
              new Response(
                JSON.stringify({ code: 0, data: { state: "st1", authUrl: "http://evil.example/login" } }),
                { status: 200, headers: { "content-type": "application/json" } },
              ),
          }),
        /codebuddy_oauth_invalid_scheme/,
      );
      cancelCodeBuddyOAuth("cn");

      let connectHits = 0;
      const srv = http.createServer(async (req, res) => {
        if (req.url === "/api/v1/health") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: { status: "ok" } }));
          return;
        }
        if (req.url === "/api/v1/auth/account/status") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: { authenticated: true, account: { nickname: "wb" } } }));
          return;
        }
        if (req.url === "/api/v1/acp/connect" && req.method === "POST") {
          connectHits += 1;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ connectionId: "c1", sessionToken: "t1" }));
          return;
        }
        if (req.url === "/api/v1/acp" && req.method === "POST") {
          const chunks: Buffer[] = [];
          for await (const c of req) chunks.push(c as Buffer);
          const msg = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id?: number | string };
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end(
            `data: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } })}\n\n`,
          );
          return;
        }
        res.writeHead(200).end("{}");
      });
      await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
      try {
        const realPort = String((srv.address() as net.AddressInfo).port);
        assert.ok(realPort.length >= 4);
        const half = Math.floor(realPort.length / 2);
        const fakeCli = await writeMockNodeExe(
          dir,
          "mock-codebuddy",
          `
          if (process.argv.includes("--version")) {
            process.stdout.write("1.106.1 (CodeBuddy Code)\\n");
            process.exit(0);
          }
          process.stdout.write("http://127.0.0.1:${realPort.slice(0, half)}");
          setTimeout(() => {
            process.stdout.write("${realPort.slice(half)}\\n");
          }, 35);
          setTimeout(() => process.exit(0), 5000);
          `,
        );

        const runtime = await CodeBuddyAcpRuntime.open({ cliPath: fakeCli });
        assert.equal(connectHits, 1);
        assert.equal(runtime.isAlive(), true);
        await runtime.stop();
        assert.equal(runtime.isAlive(), false);
      } finally {
        await new Promise<void>((r) => srv.close(() => r()));
      }
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("Blocks SQLite symlinks, rejects unsafe TRAE upload hosts, parses CRLF TRAE SSE, invalidates LobsterAI DSH port, & hardens bridge.mjs HTTP", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "cortex-sec4-"));
    try {
      // 1. assertOwnedRegularFile / assertOwnedRegularFileSync & readTraeOfflineModels block symlinks
      const targetDb = path.join(dir, "real.vscdb");
      const db = new DatabaseSync(targetDb);
      db.exec("CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT)");
      db.close();

      const symDbDir = path.join(dir, "sym-trae", "User", "globalStorage");
      await mkdir(symDbDir, { recursive: true });
      const symDbPath = path.join(symDbDir, "state.vscdb");
      await symlink(targetDb, symDbPath);
      await assert.rejects(() => assertOwnedRegularFile(symDbPath), /符号链接/);
      assert.throws(() => assertOwnedRegularFileSync(symDbPath), /符号链接/);
      assert.deepEqual(readTraeOfflineModels(path.join(dir, "sym-trae")), []);

      // 2. TraeBackend image upload host SSRF check + CRLF SSE support
      let putAttempts = 0;
      const bridgeMock = http.createServer(async (req, res) => {
        if (req.url === "/health") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, bridge: { connected: true } }));
          return;
        }
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          params?: Array<{ params?: { service?: string; method?: string } }>;
        };
        const p = body.params?.[0]?.params;
        const wrap = (inner: Record<string, unknown>) => ({
          ok: true,
          result: { params: { code: 0, data: { code: 0, data: inner } } },
        });
        if (req.url === "/stream") {
          res.writeHead(200, { "content-type": "text/event-stream" });
          const pkt = (event: string, payload: Record<string, unknown>) =>
            JSON.stringify({ params: { code: 0, data: { code: 0, data: { event, payload } } } });
          res.write(`event: stream_ready\r\ndata: {"streamId":"s1"}\r\n\r\n`);
          res.write(
            `event: data\r\ndata: ${pkt("plan_item", {
              id: "pi1",
              tool_call_info: { name: "finish", params: { summary: "crlf-ok" } },
            })}\r\n\r\n`,
          );
          res.write(
            `event: data\r\ndata: ${pkt("token_usage", { prompt_tokens: 4, completion_tokens: 2 })}\r\n\r\n`,
          );
          res.write(`event: data\r\ndata: ${pkt("done", {})}\r\n\r\n`);
          res.end(`event: end\r\ndata: {}\r\n\r\n`);
          return;
        }
        if (p?.method === "model_list_by_function") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify(
              wrap({
                solo_agent: [
                  {
                    name: "deepseek-v4.1-flash-1214",
                    config_name: "deepseek-v4.1-flash-1214",
                    model_name: "deepseek-v4.1-flash-1214",
                    display_name: "DeepSeek",
                    multimodal: true,
                    context_window_tokens: { dev: 128000 },
                  },
                ],
              }),
            ),
          );
          return;
        }
        if (p?.method === "get_agents") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify(
              wrap({
                agents: [
                  {
                    unique_name: "pure_relay_agent",
                    agent_type: "custom_agent",
                    agent_id: "relay-1",
                    built_in_tool_list: [],
                    mcp_list: [],
                    prompt: "",
                  },
                ],
              }),
            ),
          );
          return;
        }
        if (p?.method === "create_chat_session") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(wrap({ chat_session_id: "cs1", local_project_id: "pr1" })));
          return;
        }
        if (p?.method === "get_resource_upload_url") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify(
              wrap({
                upload_hosts: ["127.0.0.1"],
                store_infos: [{ store_uri: "evil/upload", auth: "a" }],
              }),
            ),
          );
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(wrap({})));
      });
      await new Promise<void>((r) => bridgeMock.listen(0, "127.0.0.1", () => r()));
      try {
        const bPort = (bridgeMock.address() as net.AddressInfo).port;
        const traeDataDir = path.join(dir, "trae-empty-data");
        const fakeSess: TraeAuthSession = {
          uid: "u1",
          jwt: "j1",
          refreshToken: "r1",
          expiresAtMs: Date.now() + 3_600_000,
          deviceId: "d1",
          machineId: "m1",
          devicePrivateKeyPem: null,
          devicePublicKeyPem: null,
          product: {
            packageType: "TRAE_CN",
            line: "trae",
            solo: false,
            accountHost: "https://api.trae.cn",
            agentHost: "https://trae-api-cn.mchost.guru",
            clientVersion: "3.4.38",
            ideVersionCode: "20261124",
            resourcesDir: traeDataDir,
          },
          dataDir: traeDataDir,
        };
        const fakeAuthMgr = {
          async readSession() {
            return fakeSess;
          },
          async getValidSession() {
            return fakeSess;
          },
          getDataDir() {
            return traeDataDir;
          },
        } as unknown as TraeAuthManager;
        const trae = new TraeBackend({
          dataDir: traeDataDir,
          bridgeUrl: `http://127.0.0.1:${bPort}`,
          bridgeToken: "tok",
          autoStartBridge: false,
          authManager: fakeAuthMgr,
          bridgeAuthManager: fakeAuthMgr,
          fetchImpl: async (input, init) => {
            const url = String(input);
            if (url.includes(`127.0.0.1:${bPort}`)) return fetch(input, init);
            putAttempts += 1;
            throw new Error(`unexpected external PUT ${url}`);
          },
        });
        await assert.rejects(async () => {
          for await (const _ of trae.execute({
            request: {
              protocol: "openai_chat",
              model: "deepseek-v4.1-flash-1214",
              messages: [
                {
                  role: "user",
                  content: [
                    {
                      type: "image_url",
                      imageUrl:
                        "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
                    },
                    { type: "text", text: "describe" },
                  ],
                },
              ],
              stream: true,
              thinkingDisabled: false,
            },
            actualModel: "deepseek-v4.1-flash-1214",
            resolvedEffortWord: null,
            preset: "enhanced",
            signal: new AbortController().signal,
          })) {
            // noop
          }
        }, /上传地址/);
        assert.equal(putAttempts, 0);

        // Verify CRLF SSE response parsing
        const crlfEvents: CanonicalEvent[] = [];
        for await (const ev of trae.execute({
          request: {
            protocol: "openai_chat",
            model: "deepseek-v4.1-flash-1214",
            messages: [{ role: "user", content: "hi" }],
            stream: true,
            thinkingDisabled: false,
          },
          actualModel: "deepseek-v4.1-flash-1214",
          resolvedEffortWord: null,
          preset: "enhanced",
          signal: new AbortController().signal,
        })) {
          crlfEvents.push(ev);
        }
        const text = crlfEvents
          .filter((e): e is { type: "text_delta"; text: string } => e.type === "text_delta")
          .map((e) => e.text)
          .join("");
        assert.equal(text, "crlf-ok");
        await trae.close();
      } finally {
        await new Promise<void>((r) => bridgeMock.close(() => r()));
      }

      // 3. LobsterAIDshRpcClient invalidates cached port on ECONNREFUSED & 401
      const lbDataDir = path.join(dir, "lobster-dsh");
      await mkdir(path.join(lbDataDir, "dsh-profile"), { recursive: true });
      const secret = randomBytes(32).toString("base64url");
      await writeFile(
        path.join(lbDataDir, "dsh-profile", ".credentials.yaml"),
        `client-connection/browser-session:\n  secret: "${secret}"\n`,
        "utf8",
      );
      const [deadPort, livePort] = await getFreePorts(2);
      let activeCandidate = deadPort;
      let callsOnDead = 0;
      const dsh = new LobsterAIDshRpcClient({
        dataDir: lbDataDir,
        listCandidatePorts: async () => [activeCandidate],
        fetchImpl: async (url) => {
          if (String(url).includes(`:${deadPort}/`)) {
            callsOnDead += 1;
            const e = new Error("connect ECONNREFUSED") as Error & { cause?: { code?: string } };
            e.cause = { code: "ECONNREFUSED" };
            throw e;
          }
          return new Response(JSON.stringify({ result: { ok: true, value: { items: ["ok"] } } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
      });
      // Warm cachedPort on livePort first, then drop livePort -> swap -> invalidate on ECONNREFUSED
      activeCandidate = livePort;
      assert.equal(await dsh.resolvePort(), livePort);
      // Force call on deadPort -> triggers ECONNREFUSED -> invalidatePort clears cachedPort
      await assert.rejects(() => dsh.call(deadPort, "session/list", { _request: {} }));
      assert.equal(callsOnDead, 1);
      // Now resolvePort probes again (not returning stale cache)
      const [newPort] = await getFreePorts(1);
      activeCandidate = newPort;
      assert.equal(await dsh.resolvePort(), newPort);

      // 4. Real trae bridge-runtime/bridge.mjs Host/Origin/Bearer timingSafeEqual & unauth /health redaction
      const [bridgePort, cdpPort, harnessPort] = await getFreePorts(3);
      const bridgeRoot = path.join(dir, "bridge-sec");
      await mkdir(bridgeRoot, { recursive: true });
      const token = "bridge-secret-token-xyz-123";
      await writeFile(
        path.join(bridgeRoot, "config.json"),
        JSON.stringify({
          bridgeHttpPort: bridgePort,
          bridgeToken: token,
          connectSessionId: "cid-1",
          cdpPort,
          harnessHttpPort: harnessPort,
        }),
        "utf8",
      );
      const fakeElectronBin = await writeMockNodeExe(
        dir,
        "fake-electron",
        `setTimeout(() => process.exit(0), 20000);\n`,
      );

      const bridgeScript = path.resolve(
        path.dirname(fileURLToPath(import.meta.url)),
        "../../packages/backends/src/families/trae/bridge-runtime/bridge.mjs",
      );
      const bridgeProc = spawn(process.execPath, [bridgeScript], {
        env: {
          ...process.env,
          TRAE_BRIDGE_ROOT: bridgeRoot,
          CORTEX_TRAE_ELECTRON_BIN: fakeElectronBin,
          KILL_BRIDGE_ELECTRON_ON_EXIT: "1",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      try {
        const deadline = Date.now() + 8_000;
        let up = false;
        while (Date.now() < deadline) {
          try {
            const r = await fetch(`http://127.0.0.1:${bridgePort}/health`);
            if (r.ok) {
              const j = (await r.json()) as Record<string, unknown>;
              assert.equal(j.ok, true);
              assert.equal(j.electronPid, undefined);
              assert.equal(j.windowMode, undefined);
              assert.equal(j.harnessHttp, undefined);
              up = true;
              break;
            }
          } catch {
            // waiting for listen
          }
          await new Promise((r) => setTimeout(r, 80));
        }
        assert.equal(up, true, "bridge.mjs failed to start");

        const authHealth = await fetch(`http://127.0.0.1:${bridgePort}/health`, {
          headers: { authorization: `Bearer ${token}` },
        });
        assert.equal(authHealth.status, 200);
        const authJson = (await authHealth.json()) as Record<string, unknown>;
        assert.equal(typeof authJson.windowMode, "string");
        assert.ok("harnessHttp" in authJson);

        const badOrigin = await fetch(`http://127.0.0.1:${bridgePort}/rpc`, {
          method: "POST",
          headers: {
            origin: "http://evil.example",
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: "{}",
        });
        assert.equal(badOrigin.status, 403);

        const hostStatus = await new Promise<number>((resolve, reject) => {
          const req = http.request(
            {
              host: "127.0.0.1",
              port: bridgePort,
              path: "/health",
              method: "GET",
              headers: { Host: "attacker.example:1234" },
            },
            (res) => {
              res.resume();
              resolve(res.statusCode ?? 0);
            },
          );
          req.on("error", reject);
          req.end();
        });
        assert.equal(hostStatus, 403);

        const badAuthStatus = await new Promise<number>((resolve, reject) => {
          const req = http.request(
            {
              host: "127.0.0.1",
              port: bridgePort,
              path: "/rpc",
              method: "POST",
              headers: {
                Authorization: `Bearer ${"é".repeat(token.length)}`,
                "Content-Type": "application/json",
              },
            },
            (res) => {
              res.resume();
              resolve(res.statusCode ?? 0);
            },
          );
          req.on("error", reject);
          req.end("{}");
        });
        assert.equal(badAuthStatus, 401);

        const shutRes = await fetch(`http://127.0.0.1:${bridgePort}/shutdown`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ killElectron: true }),
        });
        assert.equal(shutRes.status, 200);
        await new Promise<void>((resolve) => {
          if (bridgeProc.exitCode !== null) return resolve();
          const t = setTimeout(resolve, 2_000);
          bridgeProc.once("exit", () => {
            clearTimeout(t);
            resolve();
          });
        });
      } finally {
        try {
          bridgeProc.kill("SIGKILL");
        } catch {
          // ignore
        }
      }
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});
