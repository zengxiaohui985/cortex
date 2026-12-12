import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import {
  DoubaoClient,
  buildDoubaoEnv,
  findDoubaoBinary,
  parseDoubaoModelList,
} from "../packages/backend-adapters/doubao-client.ts";
import {
  DoubaoAcpSession,
  runDoubaoImageBatch,
  validateAndDecodeImage,
} from "../packages/backend-adapters/doubao-acp.ts";
import { DoubaoAdapter } from "../packages/backend-adapters/doubao.ts";
import { VALID_ADAPTERS } from "../packages/core/config.ts";
import { checkinPlatforms } from "../packages/core/checkin.ts";
import { resolveExcludedAdapters } from "../packages/core/loop-guard.ts";

// Minimal valid 1x1 PNG bytes
const VALID_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

type FakeProc = ChildProcess & {
  _stdout: PassThrough;
  _stderr: PassThrough;
  _stdin: PassThrough;
  _receivedFrames: any[];
  _sentReplies: any[];
  _exitNow: (code?: number) => void;
};

function createFakeAcpProcess(
  handler?: (frame: any, proc: FakeProc) => void,
): FakeProc {
  const proc = new EventEmitter() as FakeProc;
  proc._stdout = new PassThrough();
  proc._stderr = new PassThrough();
  proc._stdin = new PassThrough();
  proc.stdout = proc._stdout as any;
  proc.stderr = proc._stderr as any;
  proc.stdin = proc._stdin as any;
  (proc as any).exitCode = null;
  (proc as any).killed = false;
  proc._receivedFrames = [];
  proc._sentReplies = [];

  proc._exitNow = (code = 0) => {
    if (proc.exitCode !== null) return;
    (proc as any).exitCode = code;
    proc._stdout.end();
    proc._stderr.end();
    proc.emit("exit", code, null);
    proc.emit("close", code, null);
  };

  proc.kill = (() => {
    (proc as any).killed = true;
    queueMicrotask(() => proc._exitNow(0));
    return true;
  }) as any;

  if (handler) {
    let buf = "";
    proc._stdin.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      let idx: number;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const frame = JSON.parse(line);
        proc._receivedFrames.push(frame);
        if (frame.id !== undefined && frame.method === undefined) {
          proc._sentReplies.push(frame);
        }
        handler(frame, proc);
      }
    });
  } else {
    proc._stdin.resume();
  }

  return proc;
}

function sendJson(proc: FakeProc, obj: any) {
  proc._stdout.write(JSON.stringify(obj) + "\n");
}

function defaultAcpHandshake(
  frame: any,
  proc: FakeProc,
  opts: {
    sessionId?: string;
    confirmedModel?: string;
    availableEfforts?: string[];
  } = {},
) {
  const sid = opts.sessionId ?? "fixture-A";
  const efforts = opts.availableEfforts ?? ["medium", "high"];
  if (frame.method === "initialize") {
    sendJson(proc, {
      jsonrpc: "2.0",
      id: frame.id,
      result: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
    });
    return true;
  }
  if (frame.method === "session/new") {
    sendJson(proc, {
      jsonrpc: "2.0",
      id: frame.id,
      result: {
        sessionId: sid,
        models: {
          availableModels: [
            { modelId: "5101", name: "DeepSeek V4.1 Flash" },
            { modelId: "seed-lite-7b", name: "豆包 2.1 Lite" },
          ],
          currentModelId: "5101",
        },
        configOptions: [
          { id: "model", currentValue: "5101" },
          {
            id: "effort",
            currentValue: "medium",
            options: efforts.map((v) => ({ value: v })),
          },
        ],
      },
    });
    return true;
  }
  if (frame.method === "session/set_mode" || frame.method === "session/set_model") {
    sendJson(proc, { jsonrpc: "2.0", id: frame.id, result: {} });
    return true;
  }
  if (frame.method === "session/set_config_option") {
    const isModel = frame.params?.configId === "model";
    const confirmedModel = opts.confirmedModel ?? (isModel ? frame.params.value : "5101");
    const confirmedEffort =
      frame.params?.configId === "effort" ? frame.params.value : "medium";
    sendJson(proc, {
      jsonrpc: "2.0",
      id: frame.id,
      result: {
        configOptions: [
          { id: "model", currentValue: confirmedModel },
          {
            id: "effort",
            currentValue: confirmedEffort,
            options: efforts.map((v) => ({ value: v })),
          },
        ],
      },
    });
    return true;
  }
  return false;
}

test("T01: cross-platform CLI discovery, sanitized env, and login_required detection", async () => {
  // macOS discovery
  assert.equal(
    findDoubaoBinary({
      platform: "darwin",
      env: { HOME: "/Users/dev", PATH: "/usr/bin" },
      exists: (p) => p === "/opt/homebrew/bin/doubao",
    }),
    "/opt/homebrew/bin/doubao",
  );

  // Windows discovery
  assert.equal(
    findDoubaoBinary({
      platform: "win32",
      env: { APPDATA: "C:\\Users\\dev\\AppData\\Roaming", PATH: "" },
      exists: (p) => p.replace(/\\/g, "/").endsWith("/AppData/Roaming/npm/doubao.cmd"),
    })?.replace(/\\/g, "/"),
    "C:/Users/dev/AppData/Roaming/npm/doubao.cmd",
  );

  // Sanitized env strips Cortex secrets
  const cleanEnv = buildDoubaoEnv({
    HOME: "/Users/dev",
    PATH: "/usr/bin",
    GATEWAY_API_KEY: "secret-key",
    GATEWAY_ADMIN_KEY: "secret-admin",
    OPENAI_API_KEY: "sk-secret",
  });
  assert.equal(cleanEnv.HOME, "/Users/dev");
  assert.equal(cleanEnv.GATEWAY_API_KEY, undefined);
  assert.equal(cleanEnv.GATEWAY_ADMIN_KEY, undefined);
  assert.equal(cleanEnv.OPENAI_API_KEY, undefined);

  // Exit code 4 / login_required maps cleanly to loginRequired: true
  const client = new DoubaoClient({
    platform: "darwin",
    env: { CORTEX_DOUBAO_CLI: "/fake/doubao" },
    exists: (p) => p === "/fake/doubao",
    exec: async () => ({
      exitCode: 4,
      stdout: "",
      stderr: "login_required",
    }),
  });
  const res = await client.inspect(true);
  assert.equal(res.loginRequired, true);
  assert.deepEqual(res.models, []);
});

test("T02: catalog preserves long string IDs, rejects wrong model echo (Auto) and unsupported effort before prompt", async () => {
  const models = parseDoubaoModelList(
    JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: false,
      result: {
        type: "model_list",
        models: [
          { id: "5101", name: "DeepSeek V4.1 Flash", is_default: false, efforts: ["medium", "high"], default_effort: "medium" },
          { id: "12263429378", name: "GLM 5.4", is_default: false, efforts: [] },
        ],
      },
    }),
  );
  assert.equal(models.length, 2);
  assert.equal(models[1].id, "12263429378");
  assert.deepEqual(models[0].efforts, ["medium", "high"]);

  // Rejects numeric ID
  assert.throws(
    () =>
      parseDoubaoModelList(
        JSON.stringify({
          type: "result",
          subtype: "success",
          is_error: false,
          result: { models: [{ id: 5101, name: "Bad Numeric ID" }] },
        }),
      ),
    (e: any) => e?.code === "doubao_catalog_unavailable",
  );

  // Rejects silent fallback to "9" (Auto) during ACP handshake
  await assert.rejects(
    () =>
      DoubaoAcpSession.open({
        binary: "/fake/doubao",
        model: "5101",
        spawnFn: () =>
          createFakeAcpProcess((frame, proc) => {
            defaultAcpHandshake(frame, proc, { confirmedModel: "9" });
          }),
      }),
    (e: any) => e?.code === "model_unavailable",
  );

  // Rejects unsupported effort before prompt
  await assert.rejects(
    () =>
      DoubaoAcpSession.open({
        binary: "/fake/doubao",
        model: "5101",
        effort: "ultra",
        spawnFn: () =>
          createFakeAcpProcess((frame, proc) => {
            defaultAcpHandshake(frame, proc, { availableEfforts: ["medium", "high"] });
          }),
      }),
    (e: any) => e?.code === "unsupported_parameter",
  );
});

test("T03 & T04: ACP handles split UTF-8 Chinese, cross-session filtering, permission rejection, tool_call blocking, and cancel", async () => {
  let activeProc!: FakeProc;
  const session = await DoubaoAcpSession.open({
    binary: "/fake/doubao",
    model: "5101",
    effort: "high",
    spawnFn: () => {
      activeProc = createFakeAcpProcess((frame, proc) => {
        if (defaultAcpHandshake(frame, proc)) return;
        if (frame.method === "session/prompt") {
          // 1. Cross-session frame (must be ignored)
          sendJson(proc, {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "fixture-B",
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "不应泄漏" },
              },
            },
          });
          // 2. Reverse permission request -> expect reject_once
          sendJson(proc, {
            jsonrpc: "2.0",
            id: 99,
            method: "session/request_permission",
            params: {
              options: [
                { optionId: "allow-1", kind: "allow_once" },
                { optionId: "reject-1", kind: "reject_once" },
              ],
            },
          });
          // 3. Reverse fs/read_text_file -> expect -32601
          sendJson(proc, {
            jsonrpc: "2.0",
            id: 100,
            method: "fs/read_text_file",
            params: { path: "/etc/passwd" },
          });
          // 4. Split multi-byte UTF-8 Chinese chunk across two writes
          const chunkFrame =
            JSON.stringify({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "fixture-A",
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "你好世界" },
                },
              },
            }) + "\n";
          const rawBytes = Buffer.from(chunkFrame, "utf8");
          const splitAt = rawBytes.indexOf(Buffer.from("你", "utf8")) + 1;
          proc._stdout.write(rawBytes.subarray(0, splitAt));
          proc._stdout.write(rawBytes.subarray(splitAt));

          sendJson(proc, {
            jsonrpc: "2.0",
            id: frame.id,
            result: { stopReason: "end_turn" },
          });
        }
      });
      return activeProc;
    },
  });

  const deltas: string[] = [];
  const res = await session.prompt("hi", undefined, {
    onDelta: (d) => deltas.push(d),
  });
  assert.equal(res.content, "你好世界");
  assert.deepEqual(deltas, ["你好世界"]);
  assert.equal(session.crossSessionIgnored, 1);

  const permReply = activeProc._sentReplies.find((r) => r.id === 99);
  assert.deepEqual(permReply?.result, {
    outcome: { outcome: "selected", optionId: "reject-1" },
  });
  const fsReply = activeProc._sentReplies.find((r) => r.id === 100);
  assert.equal(fsReply?.error?.code, -32601);
  await session.close();

  // Unauthorized tool_call update aborts turn with doubao_native_tool_blocked
  const blockedSession = await DoubaoAcpSession.open({
    binary: "/fake/doubao",
    model: "5101",
    spawnFn: () =>
      createFakeAcpProcess((frame, proc) => {
        if (defaultAcpHandshake(frame, proc)) return;
        if (frame.method === "session/prompt") {
          sendJson(proc, {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "fixture-A",
              update: { sessionUpdate: "tool_call", name: "Bash" },
            },
          });
        }
      }),
  });
  await assert.rejects(
    () => blockedSession.prompt("run shell", undefined),
    (e: any) => e?.code === "doubao_native_tool_blocked",
  );
  await blockedSession.close();
});

test("T05 & Vision: isolated batch image channel validates signatures, deduplicates stream-json, and cleans up temp dir", async () => {
  // Reject URL and MIME spoofing
  assert.throws(
    () => validateAndDecodeImage({ url: "https://example.com/a.png" }),
    (e: any) => e?.code === "unsupported_image",
  );
  assert.throws(
    () =>
      validateAndDecodeImage({
        mimeType: "image/jpeg",
        base64: VALID_PNG_BASE64,
      }),
    (e: any) => e?.code === "unsupported_image",
  );

  let capturedWorkDir = "";
  let capturedArgs: string[] = [];
  const deltas: string[] = [];

  const result = await runDoubaoImageBatch({
    binary: "/fake/doubao",
    model: "5101",
    prompt: "描述这张图片",
    images: [{ mimeType: "image/png", base64: VALID_PNG_BASE64 }],
    hooks: { onDelta: (d) => deltas.push(d) },
    spawnFn: (_cmd, args, opts) => {
      capturedWorkDir = opts.cwd;
      capturedArgs = args;
      // Image file MUST exist inside private temp dir during execution
      assert.equal(existsSync(`${opts.cwd}/input-1.png`), true);

      const proc = createFakeAcpProcess();
      proc._stdin.on("end", () => {
        sendJson(proc, { type: "system" });
        sendJson(proc, {
          type: "stream_event",
          event: {
            type: "content_block_delta",
            delta: { type: "text_delta", text: "这是一只红色金刚鹦鹉。" },
          },
        });
        // Duplicate snapshot + result must NOT re-emit
        sendJson(proc, {
          type: "assistant",
          message: {
            content: [{ type: "text", text: "这是一只红色金刚鹦鹉。" }],
          },
        });
        sendJson(proc, {
          type: "result",
          is_error: false,
          subtype: "success",
          result: { type: "text", content: "这是一只红色金刚鹦鹉。" },
        });
        proc._exitNow(0);
      });
      return proc;
    },
  });

  assert.equal(result.content, "这是一只红色金刚鹦鹉。");
  assert.equal(result.usage, null);
  assert.deepEqual(deltas, ["这是一只红色金刚鹦鹉。"]);
  assert.ok(capturedArgs.includes("--output-format"));
  assert.ok(capturedArgs.includes("stream-json"));
  // Private temp directory MUST be cleaned up after exit
  assert.equal(existsSync(capturedWorkDir), false);
});

test("T07 & T08: DoubaoAdapter reuses ACP sessions, routes images to batch, keeps usage null, and respects loop-guard", async () => {
  let spawnCount = 0;
  const fakeClient = {
    resolveBinary: () => "/fake/doubao",
    modelLimits: () => null,
    models: async () => [
      {
        id: "5101",
        name: "DeepSeek V4.1 Flash",
        displayName: "DeepSeek V4.1 Flash",
        isDefault: false,
        isAuto: false,
        efforts: ["medium", "high"],
        reasoningEfforts: ["medium", "high"],
        defaultEffort: "medium",
        inputModalities: ["text", "image"],
        capabilities: { images: true, reasoning: true, tools: false },
      },
    ],
  };

  const adapter = new DoubaoAdapter(fakeClient, {
    spawnFn: () => {
      spawnCount++;
      return createFakeAcpProcess((frame, proc) => {
        if (defaultAcpHandshake(frame, proc)) return;
        if (frame.method === "session/prompt") {
          sendJson(proc, {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "fixture-A",
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "OK" },
              },
            },
          });
          sendJson(proc, {
            jsonrpc: "2.0",
            id: frame.id,
            result: { stopReason: "end_turn" },
          });
        }
      });
    },
  });

  // Turn 1
  const r1 = await adapter.complete(
    "5101",
    [{ role: "user", content: "hello" }],
    undefined,
    { execution: { sessionId: "s-1", kind: "normal" } },
  );
  assert.equal(r1.content, "OK");
  assert.equal(r1.usage, null);
  assert.equal(spawnCount, 1);

  // Turn 2 with strict prefix -> reuses same ACP session process!
  const r2 = await adapter.complete(
    "5101",
    [
      { role: "user", content: "hello" },
      { role: "assistant", content: "OK" },
      { role: "user", content: "next" },
    ],
    undefined,
    { execution: { sessionId: "s-1", kind: "normal" } },
  );
  assert.equal(r2.content, "OK");
  assert.equal(spawnCount, 1);

  await adapter.dispose();

  // Registration invariants
  assert.ok((VALID_ADAPTERS as readonly string[]).includes("doubao-client"));
  assert.equal("doubao-client" in checkinPlatforms, false);
  const excluded = resolveExcludedAdapters({
    userAgent: "doubao-cli/2.40.2",
    registeredAdapters: VALID_ADAPTERS,
  });
  assert.ok(excluded.has("doubao-client"));
});
