import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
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
import { BackendError } from "../packages/backend-adapters/error.ts";
import { ConfigStore, VALID_ADAPTERS } from "../packages/core/config.ts";
import { resolveExcludedAdapters } from "../packages/core/loop-guard.ts";
import { compileTools, toolProtocol } from "../packages/core/protocol.ts";
import { SseWriter } from "../packages/core/sse-writer.ts";
import { RequestStore } from "../packages/core/store.ts";
import { createGateway } from "../apps/gateway/main.ts";

// Minimal valid 1x1 PNG bytes
const VALID_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

// Real valid minimal 1x1 JPEG bytes (Base64 starts with '/9j/'!)
const VALID_JPEG_BASE64 =
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==";

type FakeProc = ChildProcess & {
  _stdout: PassThrough;
  _stderr: PassThrough;
  _stdin: PassThrough;
  _receivedFrames: any[];
  _sentReplies: any[];
  _exitNow: (code?: number) => void;
  _killSignals: string[];
};

function createFakeAcpProcess(
  handler?: (frame: any, proc: FakeProc) => void,
  opts: { autoExitOnKill?: boolean } = {},
): FakeProc {
  const autoExitOnKill = opts.autoExitOnKill ?? true;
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
  proc._killSignals = [];

  proc._exitNow = (code = 0) => {
    if (proc.exitCode !== null) return;
    (proc as any).exitCode = code;
    proc._stdout.end();
    proc._stderr.end();
    proc.emit("exit", code, null);
    proc.emit("close", code, null);
  };

  proc.kill = ((sig?: NodeJS.Signals | number) => {
    (proc as any).killed = true;
    proc._killSignals.push(String(sig ?? "SIGTERM"));
    if (autoExitOnKill) {
      queueMicrotask(() => proc._exitNow(0));
    }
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
    const confirmedModel =
      opts.confirmedModel ?? (isModel ? frame.params.value : "5101");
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

function makeFakeClient(opts: { imageEnabled?: boolean; binary?: string } = {}) {
  let gen = 0;
  let binary = opts.binary ?? "/fake/doubao";
  return {
    get generation() {
      return gen;
    },
    setBinary(b: string) {
      binary = b;
      gen++;
    },
    invalidate() {
      gen++;
    },
    resolveBinary: () => binary,
    modelLimits: () => null,
    models: async () =>
      parseDoubaoModelList(
        JSON.stringify({
          type: "result",
          subtype: "success",
          is_error: false,
          result: {
            type: "model_list",
            models: [
              {
                id: "9",
                name: "Auto",
                is_default: true,
                efforts: ["medium", "high"],
                default_effort: "medium",
              },
              {
                id: "5101",
                name: "DeepSeek V4.1 Flash",
                is_default: false,
                efforts: ["medium", "high"],
                default_effort: "medium",
              },
              {
                id: "12263429378",
                name: "GLM 5.4",
                is_default: false,
                efforts: [],
              },
            ],
          },
        }),
        { imageEnabled: opts.imageEnabled ?? false },
      ),
  };
}

test("T01: cross-platform CLI discovery, sanitized env, and login_required detection", async () => {
  assert.equal(
    findDoubaoBinary({
      platform: "darwin",
      env: { HOME: "/Users/dev", PATH: "/usr/bin" },
      exists: (p) => p === "/opt/homebrew/bin/doubao",
    }),
    "/opt/homebrew/bin/doubao",
  );

  assert.equal(
    findDoubaoBinary({
      platform: "win32",
      env: { APPDATA: "C:\\Users\\dev\\AppData\\Roaming", PATH: "" },
      exists: (p) =>
        p.replace(/\\/g, "/").endsWith("/AppData/Roaming/npm/doubao.cmd"),
    })?.replace(/\\/g, "/"),
    "C:/Users/dev/AppData/Roaming/npm/doubao.cmd",
  );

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

test("T02 & Review #4/#7: catalog preserves string IDs, gates image capability per verified model, and emits reasoningEfforts objects", async () => {
  const rawList = JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: false,
    result: {
      type: "model_list",
      models: [
        { id: "9", name: "Auto", is_default: true, efforts: ["medium", "high"] },
        {
          id: "5101",
          name: "DeepSeek V4.1 Flash",
          is_default: false,
          efforts: ["medium", "high"],
          default_effort: "medium",
        },
        { id: "12263429378", name: "GLM 5.4", is_default: false, efforts: [] },
      ],
    },
  });

  // Default: imageEnabled=false -> ALL models advertise text-only
  const defaultModels = parseDoubaoModelList(rawList, { imageEnabled: false });
  assert.equal(defaultModels.length, 3);
  assert.equal(defaultModels[2].id, "12263429378");
  for (const m of defaultModels) {
    assert.equal(m.capabilities.images, false);
    assert.deepEqual(m.inputModalities, ["text"]);
  }
  // reasoningEfforts uses { reasoningEffort } objects matching Admin UI & OpenCode export
  assert.deepEqual(defaultModels[1].reasoningEfforts, [
    { reasoningEffort: "medium" },
    { reasoningEffort: "high" },
  ]);

  // With imageEnabled=true -> only verified batch model (5101) advertises images, NOT Auto (9) or unverified (12263429378)
  const imgModels = parseDoubaoModelList(rawList, { imageEnabled: true });
  assert.equal(imgModels.find((m) => m.id === "9")?.capabilities.images, false);
  assert.equal(imgModels.find((m) => m.id === "5101")?.capabilities.images, true);
  assert.equal(
    imgModels.find((m) => m.id === "12263429378")?.capabilities.images,
    false,
  );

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
            defaultAcpHandshake(frame, proc, {
              availableEfforts: ["medium", "high"],
            });
          }),
      }),
    (e: any) => e?.code === "unsupported_parameter",
  );
});

test("Review #1 (P0-1): default execution & image gates block spawning; tool_call/permission/reverse-RPC synchronously seal turn with zero leaked output", async () => {
  // 1. Default execution & image gates block before spawning CLI
  let spawned = 0;
  const gatedAdapter = new DoubaoAdapter(makeFakeClient({ imageEnabled: true }), {
    env: {}, // neither CORTEX_DOUBAO_EXECUTION nor CORTEX_DOUBAO_IMAGE set
    spawnFn: () => {
      spawned++;
      return createFakeAcpProcess();
    },
  });
  await assert.rejects(
    () => gatedAdapter.complete("5101", [{ role: "user", content: "hi" }]),
    (e: any) => e?.code === "doubao_execution_disabled",
  );
  await assert.rejects(
    () =>
      gatedAdapter.complete("5101", [{ role: "user", content: "see" }], undefined, {
        images: [{ mimeType: "image/png", base64: VALID_PNG_BASE64 }],
      }),
    (e: any) => e?.code === "doubao_image_disabled",
  );
  assert.equal(spawned, 0);

  // 2. Same-chunk tool_call + agent_message_chunk: must abort synchronously and emit ZERO deltas
  let sameChunkProc!: FakeProc;
  const blockedSession = await DoubaoAcpSession.open({
    binary: "/fake/doubao",
    model: "5101",
    spawnFn: () => {
      sameChunkProc = createFakeAcpProcess((frame, proc) => {
        if (defaultAcpHandshake(frame, proc)) return;
        if (frame.method === "session/prompt") {
          const combined =
            JSON.stringify({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "fixture-A",
                update: { sessionUpdate: "tool_call", name: "Bash" },
              },
            }) +
            "\n" +
            JSON.stringify({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "fixture-A",
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "泄漏正文绝不能透传" },
                },
              },
            }) +
            "\n";
          proc._stdout.write(combined);
        }
      });
      return sameChunkProc;
    },
  });
  const leakedDeltas: string[] = [];
  await assert.rejects(
    () =>
      blockedSession.prompt("run shell", undefined, {
        onDelta: (d) => leakedDeltas.push(d),
      }),
    (e: any) => e?.code === "doubao_native_tool_blocked",
  );
  assert.deepEqual(leakedDeltas, []);
  assert.ok(
    sameChunkProc._receivedFrames.some((f) => f.method === "session/cancel"),
  );
  await blockedSession.close();

  // 3. Reverse session/request_permission & fs/read_text_file MUST abort turn (not succeed!)
  let permProc!: FakeProc;
  const permSession = await DoubaoAcpSession.open({
    binary: "/fake/doubao",
    model: "5101",
    spawnFn: () => {
      permProc = createFakeAcpProcess((frame, proc) => {
        if (defaultAcpHandshake(frame, proc)) return;
        if (frame.method === "session/prompt") {
          const burst =
            JSON.stringify({
              jsonrpc: "2.0",
              id: 99,
              method: "session/request_permission",
              params: {
                options: [
                  { optionId: "allow-1", kind: "allow_once" },
                  { optionId: "reject-1", kind: "reject_once" },
                ],
              },
            }) +
            "\n" +
            JSON.stringify({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "fixture-A",
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "权限拒绝后也不允许输出" },
                },
              },
            }) +
            "\n";
          proc._stdout.write(burst);
        }
      });
      return permProc;
    },
  });
  const permDeltas: string[] = [];
  await assert.rejects(
    () =>
      permSession.prompt("read secret", undefined, {
        onDelta: (d) => permDeltas.push(d),
      }),
    (e: any) => e?.code === "doubao_native_tool_blocked",
  );
  assert.deepEqual(permDeltas, []);
  const permReply = permProc._sentReplies.find((r) => r.id === 99);
  assert.deepEqual(permReply?.result, {
    outcome: { outcome: "selected", optionId: "reject-1" },
  });
  await permSession.close();

  // 4. Reverse fs/read_text_file replies -32601 AND aborts turn
  let fsProc!: FakeProc;
  const fsSession = await DoubaoAcpSession.open({
    binary: "/fake/doubao",
    model: "5101",
    spawnFn: () => {
      fsProc = createFakeAcpProcess((frame, proc) => {
        if (defaultAcpHandshake(frame, proc)) return;
        if (frame.method === "session/prompt") {
          sendJson(proc, {
            jsonrpc: "2.0",
            id: 100,
            method: "fs/read_text_file",
            params: { path: "/etc/passwd" },
          });
        }
      });
      return fsProc;
    },
  });
  await assert.rejects(
    () => fsSession.prompt("read passwd", undefined),
    (e: any) => e?.code === "doubao_native_tool_blocked",
  );
  const fsReply = fsProc._sentReplies.find((r) => r.id === 100);
  assert.equal(fsReply?.error?.code, -32601);
  await fsSession.close();

  // 5. Image batch unexpected tool_use frame MUST fail with doubao_native_tool_blocked
  await assert.rejects(
    () =>
      runDoubaoImageBatch({
        binary: "/fake/doubao",
        model: "5101",
        prompt: "描述图片",
        images: [{ mimeType: "image/png", base64: VALID_PNG_BASE64 }],
        spawnFn: () => {
          const proc = createFakeAcpProcess();
          proc._stdin.on("end", () => {
            sendJson(proc, {
              type: "stream_event",
              event: {
                type: "content_block_start",
                content_block: { type: "tool_use", name: "Bash" },
              },
            });
            sendJson(proc, {
              type: "result",
              is_error: false,
              subtype: "success",
              result: { type: "text", content: "不应该成功" },
            });
            proc._exitNow(0);
          });
          return proc;
        },
      }),
    (e: any) => e?.code === "doubao_native_tool_blocked",
  );
});

test("Review #1 (OpenCode two-dir isolation): client executes tool in separate dir and first turn never sees secret token", async () => {
  const dirA = await mkdtemp(join(tmpdir(), "cortex-doubao-dirA-"));
  const dirB = await mkdtemp(join(tmpdir(), "cortex-doubao-dirB-"));
  const secretToken = `SECRET-${Math.random().toString(36).slice(2, 10)}`;
  const secretPath = join(dirB, "marker.txt");
  await writeFile(secretPath, secretToken, "utf8");

  try {
    const tools = compileTools([
      {
        type: "function",
        function: {
          name: "read_file",
          description: "Read a file",
          parameters: {
            type: "object",
            properties: { path: { type: "string" } },
            required: ["path"],
          },
        },
      },
    ]);
    const proto1 = toolProtocol(tools, "auto", true)!;
    const promptsSeen: string[] = [];

    const adapter = new DoubaoAdapter(makeFakeClient(), {
      allowExecution: true,
      spawnFn: (_cmd, _args, opts) => {
        // ACP process cwd must be its own isolated temp dir, never dirA or dirB
        assert.notEqual(opts.cwd, dirA);
        assert.notEqual(opts.cwd, dirB);
        return createFakeAcpProcess((frame, proc) => {
          if (defaultAcpHandshake(frame, proc)) return;
          if (frame.method === "session/prompt") {
            const text = String(frame.params?.prompt?.[0]?.text ?? "");
            promptsSeen.push(text);
            const tagMatch = text.match(/<(gateway_result_[a-f0-9]+)>/);
            const textMatch = text.match(/<(gateway_text_[a-f0-9]+)>/);
            const reply =
              promptsSeen.length === 1
                ? `<${tagMatch![1]}>${JSON.stringify({
                    text: "",
                    calls: [{ name: "read_file", arguments: { path: secretPath } }],
                  })}</${tagMatch![1]}>`
                : `<${textMatch![1]}>Token is ${secretToken}</${textMatch![1]}>`;
            sendJson(proc, {
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "fixture-A",
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: reply },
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

    const userMsg = { role: "user", content: `Read ${secretPath}` };
    const turn1Out = await adapter.complete(
      "5101",
      [
        { role: "system", content: proto1.prefixInstruction },
        userMsg,
        { role: "system", content: proto1.instruction },
      ],
      undefined,
      {
        execution: { sessionId: "iso-sess", kind: "normal" },
        responseProtocol: proto1,
      },
    );
    // Turn 1 prompt MUST NOT contain the secret token
    assert.equal(promptsSeen[0].includes(secretToken), false);
    const parsed1 = proto1.parse(turn1Out.content);
    assert.equal(parsed1.toolCalls.length, 1);
    assert.equal(parsed1.toolCalls[0].function.name, "read_file");

    // Client executes the tool locally and commits canonical history
    const assistantMsg = {
      role: "assistant" as const,
      content: parsed1.content,
      tool_calls: parsed1.toolCalls,
    };
    adapter.commitSessionHistory({ sessionId: "iso-sess", kind: "normal" }, assistantMsg);
    const actualFileContent = readFileSync(secretPath, "utf8");
    const toolResultMsg = {
      role: "tool",
      tool_call_id: parsed1.toolCalls[0].id,
      content: actualFileContent,
    };

    const proto2 = toolProtocol(tools, "auto", true)!;
    const turn2Out = await adapter.complete(
      "5101",
      [
        { role: "system", content: proto2.prefixInstruction },
        userMsg,
        assistantMsg,
        toolResultMsg,
        { role: "system", content: proto2.instruction },
      ],
      undefined,
      {
        execution: { sessionId: "iso-sess", kind: "normal" },
        responseProtocol: proto2,
      },
    );
    const parsed2 = proto2.parse(turn2Out.content);
    assert.equal(parsed2.content, `Token is ${secretToken}`);
    assert.equal(adapter.sessionReuses, 1);
    await adapter.dispose();
  } finally {
    await rm(dirA, { recursive: true, force: true });
    await rm(dirB, { recursive: true, force: true });
  }
});

test("Review #2 (P0-2): real SseWriter downstream_too_large in onDelta is caught cleanly without crashing process, and subsequent request succeeds", async () => {
  // 1. ACP session with real SseWriter limit=2 receiving 4-byte async delta
  const sink = new Writable({
    write(_chunk, _enc, cb) {
      // Simulate slow consumer so bytes accumulate
      setTimeout(cb, 50);
    },
  });
  const ac = new AbortController();
  const writer = new SseWriter(sink, ac.signal, () => {}, { limit: 2 });

  const session1 = await DoubaoAcpSession.open({
    binary: "/fake/doubao",
    model: "5101",
    spawnFn: () =>
      createFakeAcpProcess((frame, proc) => {
        if (defaultAcpHandshake(frame, proc)) return;
        if (frame.method === "session/prompt") {
          setTimeout(() => {
            sendJson(proc, {
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "fixture-A",
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "1234" },
                },
              },
            });
          }, 5);
        }
      }),
  });

  await assert.rejects(
    () =>
      session1.prompt("trigger backpressure", undefined, {
        onDelta: (chunk) => writer.write(chunk),
      }),
    (e: any) => e?.code === "downstream_too_large",
  );
  await session1.close();

  // 2. Subsequent request succeeds cleanly
  const session2 = await DoubaoAcpSession.open({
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
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "recovered" },
              },
            },
          });
          sendJson(proc, {
            jsonrpc: "2.0",
            id: frame.id,
            result: { stopReason: "end_turn" },
          });
        }
      }),
  });
  const ok = await session2.prompt("second request", undefined);
  assert.equal(ok.content, "recovered");
  await session2.close();

  // 3. Image batch close-callback onDelta throw is also caught cleanly
  await assert.rejects(
    () =>
      runDoubaoImageBatch({
        binary: "/fake/doubao",
        model: "5101",
        prompt: "desc",
        images: [{ mimeType: "image/png", base64: VALID_PNG_BASE64 }],
        hooks: {
          onDelta: () => {
            throw new BackendError("downstream_too_large", "queue overflow");
          },
        },
        spawnFn: () => {
          const proc = createFakeAcpProcess();
          proc._stdin.on("end", () => {
            sendJson(proc, {
              type: "result",
              is_error: false,
              subtype: "success",
              result: { type: "text", content: "full answer" },
            });
            proc._exitNow(0);
          });
          return proc;
        },
      }),
    (e: any) => e?.code === "downstream_too_large",
  );
});

test("Review #3 (P0-3): real loopback HTTP verifies zero failover on security abort / disconnect / post-submit timeout, and zero format-repair re-submission", async () => {
  async function runScenario(opts: {
    fallbackEnabled: boolean;
    primaryHandler: (model: string, messages: any[]) => Promise<any>;
    body: any;
  }) {
    let primaryCalls = 0;
    let backupCalls = 0;
    const config: any = {
      port: 18899,
      experimentalToolProtocol: true,
      aliases: {
        "doubao-route": {
          enabled: true,
          adapter: "doubao-client",
          model: "5101",
          fallbackEnabled: opts.fallbackEnabled,
          fallbackStrategy: "ordered",
          fallbacks: opts.fallbackEnabled
            ? [{ adapter: "codex-client", model: "gpt-5.4" }]
            : [],
          capabilities: { images: false, reasoning: true, tools: true },
        },
      },
    };
    const configs = new ConfigStore(config);
    const store = new RequestStore();
    const key = "client-key-".repeat(4);
    const server = createGateway(config, key, {
      configStore: configs,
      store,
      adapters: {
        "doubao-client": {
          complete: async (model: string, messages: any[]) => {
            primaryCalls++;
            return opts.primaryHandler(model, messages);
          },
        },
        "codex-client": {
          complete: async () => {
            backupCalls++;
            return { content: "backup-should-not-run", reasoning: "", usage: null };
          },
        },
      },
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const base = `http://127.0.0.1:${(server.address() as any).port}`;
    try {
      const resp = await fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${key}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ model: "doubao-route", ...opts.body }),
      });
      return { status: resp.status, primaryCalls, backupCalls };
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
      store.close();
    }
  }

  // Case A: doubao_native_tool_blocked with ordered fallback -> primary 1x, backup 0x
  const secRes = await runScenario({
    fallbackEnabled: true,
    primaryHandler: async () => {
      throw new BackendError(
        "doubao_native_tool_blocked",
        "tool blocked",
        "doubao_native_tool_blocked",
      );
    },
    body: { messages: [{ role: "user", content: "hi" }] },
  });
  assert.notEqual(secRes.status, 200);
  assert.equal(secRes.primaryCalls, 1);
  assert.equal(secRes.backupCalls, 0);

  // Case B: doubao_disconnected with ordered fallback -> primary 1x, backup 0x
  const discRes = await runScenario({
    fallbackEnabled: true,
    primaryHandler: async () => {
      throw new BackendError(
        "doubao_disconnected",
        "disconnected",
        "doubao_process_exit",
      );
    },
    body: { messages: [{ role: "user", content: "hi" }] },
  });
  assert.notEqual(discRes.status, 200);
  assert.equal(discRes.primaryCalls, 1);
  assert.equal(discRes.backupCalls, 0);

  // Case C: post-submission timeout with ordered fallback -> primary 1x, backup 0x
  const timeoutRes = await runScenario({
    fallbackEnabled: true,
    primaryHandler: async () => {
      throw new BackendError(
        "upstream_timeout",
        "rpc timeout",
        "doubao_rpc_timeout",
      );
    },
    body: { messages: [{ role: "user", content: "hi" }] },
  });
  assert.notEqual(timeoutRes.status, 200);
  assert.equal(timeoutRes.primaryCalls, 1);
  assert.equal(timeoutRes.backupCalls, 0);

  // Case D: unframed tool JSON with fallbackEnabled=false -> HTTP 422, primary 1x (no format repair!)
  const repairRes = await runScenario({
    fallbackEnabled: false,
    primaryHandler: async () => ({
      content: '{"calls":[{"name":"ping","arguments":{}}]}',
      reasoning: "",
      usage: null,
    }),
    body: {
      messages: [{ role: "user", content: "call ping" }],
      tools: [
        {
          type: "function",
          function: {
            name: "ping",
            description: "ping",
            parameters: { type: "object", properties: {} },
          },
        },
      ],
    },
  });
  assert.equal(repairRes.status, 422);
  assert.equal(repairRes.primaryCalls, 1);
  assert.equal(repairRes.backupCalls, 0);
});

test("Review #4 (P1-4): real JPEG /9j/ passes validation, paths/URLs rejected, unverified model & image effort rejected before spawn, multi-image works", async () => {
  // Real JPEG starting with /9j/ MUST succeed!
  assert.ok(VALID_JPEG_BASE64.startsWith("/9j/"));
  const jpeg = validateAndDecodeImage({
    mimeType: "image/jpeg",
    base64: VALID_JPEG_BASE64,
  });
  assert.equal(jpeg.mimeType, "image/jpeg");
  assert.equal(jpeg.ext, "jpg");

  // Reject URL, file path, and MIME mismatch
  assert.throws(
    () => validateAndDecodeImage({ url: "https://example.com/a.png" }),
    (e: any) => e?.code === "unsupported_image",
  );
  assert.throws(
    () => validateAndDecodeImage({ base64: "file:///etc/passwd" }),
    (e: any) => e?.code === "unsupported_image",
  );
  assert.throws(
    () => validateAndDecodeImage({ base64: "/tmp/photo.jpg" }),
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

  let spawnCount = 0;
  let capturedFiles: string[] = [];
  const adapter = new DoubaoAdapter(makeFakeClient({ imageEnabled: true }), {
    allowExecution: true,
    allowImageExecution: true,
    spawnFn: (_cmd, _args, opts) => {
      spawnCount++;
      if (existsSync(join(opts.cwd, "input-1.png"))) capturedFiles.push("input-1.png");
      if (existsSync(join(opts.cwd, "input-2.jpg"))) capturedFiles.push("input-2.jpg");
      const proc = createFakeAcpProcess();
      proc._stdin.on("end", () => {
        sendJson(proc, {
          type: "result",
          is_error: false,
          subtype: "success",
          result: { type: "text", content: "两张图片均已识别" },
        });
        proc._exitNow(0);
      });
      return proc;
    },
  });

  // Unverified model (12263429378) and Auto (9) rejected before spawn
  await assert.rejects(
    () =>
      adapter.complete("12263429378", [{ role: "user", content: "看图" }], undefined, {
        images: [{ mimeType: "image/png", base64: VALID_PNG_BASE64 }],
      }),
    (e: any) => e?.code === "unsupported_image",
  );
  await assert.rejects(
    () =>
      adapter.complete("9", [{ role: "user", content: "看图" }], undefined, {
        images: [{ mimeType: "image/png", base64: VALID_PNG_BASE64 }],
      }),
    (e: any) => e?.code === "unsupported_image",
  );
  // Unsupported effort on image batch rejected before spawn
  await assert.rejects(
    () =>
      adapter.complete("5101", [{ role: "user", content: "看图" }], undefined, {
        effort: "unsupported_effort",
        images: [{ mimeType: "image/png", base64: VALID_PNG_BASE64 }],
      }),
    (e: any) => e?.code === "unsupported_parameter",
  );
  assert.equal(spawnCount, 0);

  // Multi-image (PNG + real JPEG) succeeds
  const multi = await adapter.complete(
    "5101",
    [{ role: "user", content: "对比两张图" }],
    undefined,
    {
      images: [
        { mimeType: "image/png", base64: VALID_PNG_BASE64 },
        { mimeType: "image/jpeg", base64: VALID_JPEG_BASE64 },
      ],
    },
  );
  assert.equal(multi.content, "两张图片均已识别");
  assert.deepEqual(capturedFiles, ["input-1.png", "input-2.jpg"]);
  assert.equal(spawnCount, 1);
  await adapter.dispose();
});

test("Review #5 (P1-5): batch mode emits missing suffix, rejects conflicting result / malformed JSON / UNSEEN, and drains stderr", async () => {
  // 1. Truncated stream ("first") + complete result ("first + last") -> emits ONLY " + last" suffix
  const deltas: string[] = [];
  const res = await runDoubaoImageBatch({
    binary: "/fake/doubao",
    model: "5101",
    prompt: "desc",
    images: [{ mimeType: "image/png", base64: VALID_PNG_BASE64 }],
    hooks: { onDelta: (d) => deltas.push(d) },
    spawnFn: () => {
      const proc = createFakeAcpProcess();
      proc._stdin.on("end", () => {
        proc._stderr.write("diagnostic stderr line\n".repeat(100));
        sendJson(proc, {
          type: "stream_event",
          event: {
            type: "content_block_delta",
            delta: { type: "text_delta", text: "first" },
          },
        });
        sendJson(proc, {
          type: "result",
          is_error: false,
          subtype: "success",
          result: { type: "text", content: "first + last" },
        });
        proc._exitNow(0);
      });
      return proc;
    },
  });
  assert.equal(res.content, "first + last");
  assert.deepEqual(deltas, ["first", " + last"]);

  // 2. Conflicting stream vs final result -> fails with invalid_upstream_response
  await assert.rejects(
    () =>
      runDoubaoImageBatch({
        binary: "/fake/doubao",
        model: "5101",
        prompt: "desc",
        images: [{ mimeType: "image/png", base64: VALID_PNG_BASE64 }],
        spawnFn: () => {
          const proc = createFakeAcpProcess();
          proc._stdin.on("end", () => {
            sendJson(proc, {
              type: "stream_event",
              event: {
                type: "content_block_delta",
                delta: { type: "text_delta", text: "alpha" },
              },
            });
            sendJson(proc, {
              type: "result",
              is_error: false,
              subtype: "success",
              result: { type: "text", content: "omega" },
            });
            proc._exitNow(0);
          });
          return proc;
        },
      }),
    (e: any) => e?.code === "invalid_upstream_response",
  );

  // 3. Malformed JSON frame -> fails with invalid_upstream_response (not skipped!)
  await assert.rejects(
    () =>
      runDoubaoImageBatch({
        binary: "/fake/doubao",
        model: "5101",
        prompt: "desc",
        images: [{ mimeType: "image/png", base64: VALID_PNG_BASE64 }],
        spawnFn: () => {
          const proc = createFakeAcpProcess();
          proc._stdin.on("end", () => {
            proc._stdout.write("{broken json\n");
            proc._exitNow(0);
          });
          return proc;
        },
      }),
    (e: any) => e?.code === "invalid_upstream_response",
  );

  // 4. UNSEEN MUST fail with doubao_image_unseen (never succeed!)
  await assert.rejects(
    () =>
      runDoubaoImageBatch({
        binary: "/fake/doubao",
        model: "5101",
        prompt: "desc",
        images: [{ mimeType: "image/png", base64: VALID_PNG_BASE64 }],
        spawnFn: () => {
          const proc = createFakeAcpProcess();
          proc._stdin.on("end", () => {
            sendJson(proc, {
              type: "result",
              is_error: false,
              subtype: "success",
              result: { type: "text", content: "UNSEEN" },
            });
            proc._exitNow(0);
          });
          return proc;
        },
      }),
    (e: any) => e?.code === "doubao_image_unseen",
  );
});

test("Review #6 (P1-6): OpenCode tool definitions reuse single ACP process across turns, preserve new nonce, and rebuild on edit/re-login", async () => {
  const tools = compileTools([
    {
      type: "function",
      function: {
        name: "echo",
        description: "Echo text",
        parameters: {
          type: "object",
          properties: { text: { type: "string" } },
          required: ["text"],
        },
      },
    },
  ]);

  let spawnCount = 0;
  const seenPrompts: string[] = [];
  const fakeClient = makeFakeClient();
  const adapter = new DoubaoAdapter(fakeClient, {
    allowExecution: true,
    spawnFn: () => {
      spawnCount++;
      return createFakeAcpProcess((frame, proc) => {
        if (defaultAcpHandshake(frame, proc)) return;
        if (frame.method === "session/prompt") {
          const text = String(frame.params?.prompt?.[0]?.text ?? "");
          seenPrompts.push(text);
          const textMatch = text.match(/<(gateway_text_[a-f0-9]+)>/);
          const reply = `<${textMatch![1]}>reply-${seenPrompts.length}</${textMatch![1]}>`;
          sendJson(proc, {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "fixture-A",
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: reply },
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

  // Turn 1 with toolProtocol
  const p1 = toolProtocol(tools, "auto", true)!;
  const u1 = { role: "user", content: "turn 1" };
  const r1 = await adapter.complete(
    "5101",
    [
      { role: "system", content: p1.prefixInstruction },
      u1,
      { role: "system", content: p1.instruction },
    ],
    undefined,
    { execution: { sessionId: "tool-s1", kind: "normal" }, responseProtocol: p1 },
  );
  const parsed1 = p1.parse(r1.content);
  assert.equal(parsed1.content, "reply-1");
  adapter.commitSessionHistory(
    { sessionId: "tool-s1", kind: "normal" },
    { role: "assistant", content: parsed1.content },
  );

  // Turn 2 with toolProtocol (fresh nonce!) -> MUST reuse same ACP process
  const p2 = toolProtocol(tools, "auto", true)!;
  const u2 = { role: "user", content: "turn 2" };
  const r2 = await adapter.complete(
    "5101",
    [
      { role: "system", content: p2.prefixInstruction },
      u1,
      { role: "assistant", content: parsed1.content },
      u2,
      { role: "system", content: p2.instruction },
    ],
    undefined,
    { execution: { sessionId: "tool-s1", kind: "normal" }, responseProtocol: p2 },
  );
  const parsed2 = p2.parse(r2.content);
  assert.equal(parsed2.content, "reply-2");
  assert.equal(spawnCount, 1);
  assert.equal(adapter.sessionReuses, 1);
  // Turn 2 prompt sends ONLY delta ("turn 2") wrapped in context fence + turn 2's fresh control instruction
  assert.equal(seenPrompts[1].includes("turn 1"), false);
  assert.equal(seenPrompts[1].includes("turn 2"), true);
  assert.equal(seenPrompts[1].includes(p2.textOpen), true);
  assert.match(seenPrompts[1], /<gateway_context_[a-f0-9]+>/);
  assert.ok(seenPrompts[1].includes("Native/built-in CLI tools are disabled"));

  // Re-login / client invalidation rebuilds process
  fakeClient.invalidate();
  const p3 = toolProtocol(tools, "auto", true)!;
  await adapter.complete(
    "5101",
    [
      { role: "system", content: p3.prefixInstruction },
      u1,
      { role: "assistant", content: parsed1.content },
      u2,
      { role: "assistant", content: parsed2.content },
      { role: "user", content: "turn 3" },
      { role: "system", content: p3.instruction },
    ],
    undefined,
    { execution: { sessionId: "tool-s1", kind: "normal" }, responseProtocol: p3 },
  );
  assert.equal(spawnCount, 2);
  await adapter.dispose();
});

test("Review #7 (P1-7): Admin UI effortsFor supports both object and string reasoningEfforts", () => {
  const html = readFileSync(
    join(process.cwd(), "apps/admin/index.html"),
    "utf8",
  );
  const match = html.match(/function effortsFor\(route\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(match, "effortsFor function must exist in apps/admin/index.html");
  const catalog = {
    "doubao-client": {
      models: [
        {
          id: "5101",
          reasoningEfforts: [
            { reasoningEffort: "medium" },
            { reasoningEffort: "high" },
          ],
        },
        {
          id: "legacy-str",
          reasoningEfforts: ["medium", "high"],
        },
      ],
    },
  };
  const fn = new Function("catalog", `${match[0]}; return effortsFor;`)(catalog);
  assert.deepEqual(fn({ adapter: "doubao-client", model: "5101" }), [
    "medium",
    "high",
  ]);
  assert.deepEqual(fn({ adapter: "doubao-client", model: "legacy-str" }), [
    "medium",
    "high",
  ]);
});

test("Review #8 (P1-8): immediate image cancel spawns 0 CLI and writes 0 stdin; slow handshake cancel & delayed exit preserve cwd until actual exit", async () => {
  // 1. User's explicit extra test: immediately abort after starting runDoubaoImageBatch
  const imgAc = new AbortController();
  let imgSpawnCount = 0;
  let imgStdinWrites = 0;
  const imgPromise = runDoubaoImageBatch({
    binary: "/fake/doubao",
    model: "5101",
    prompt: "describe",
    images: [{ mimeType: "image/png", base64: VALID_PNG_BASE64 }],
    signal: imgAc.signal,
    spawnFn: () => {
      imgSpawnCount++;
      const proc = createFakeAcpProcess();
      const origEnd = proc._stdin.end.bind(proc._stdin);
      proc._stdin.end = ((...args: any[]) => {
        imgStdinWrites++;
        return origEnd(...args);
      }) as any;
      return proc;
    },
  });
  // Abort synchronously immediately after initiating image batch
  imgAc.abort(new BackendError("request_cancelled", "cancelled immediately"));
  await assert.rejects(
    () => imgPromise,
    (e: any) => e?.code === "request_cancelled",
  );
  assert.equal(imgSpawnCount, 0);
  assert.equal(imgStdinWrites, 0);

  // 2. Cancel during slow ACP handshake
  const hsAc = new AbortController();
  let hsProc!: FakeProc;
  const hsPromise = DoubaoAcpSession.open({
    binary: "/fake/doubao",
    model: "5101",
    signal: hsAc.signal,
    spawnFn: () => {
      hsProc = createFakeAcpProcess((_frame, _proc) => {
        // Deliberately stall initialize response
      });
      return hsProc;
    },
  });
  setTimeout(() => hsAc.abort(), 20);
  await assert.rejects(
    () => hsPromise,
    (e: any) => e?.code === "request_cancelled",
  );
  assert.ok(hsProc.killed);

  // 3. Delayed process exit: cwd is NOT deleted until process actually exits
  let delayedCwd = "";
  let delayedProc!: FakeProc;
  const delayedSession = await DoubaoAcpSession.open({
    binary: "/fake/doubao",
    model: "5101",
    killGraceMs: 30,
    spawnFn: (_cmd, _args, opts) => {
      delayedCwd = opts.cwd;
      delayedProc = createFakeAcpProcess(
        (frame, proc) => {
          defaultAcpHandshake(frame, proc);
        },
        { autoExitOnKill: false },
      );
      return delayedProc;
    },
  });
  // Concurrent close() calls share a single promise
  const c1 = delayedSession.close();
  const c2 = delayedSession.close();
  assert.strictEqual(c1, c2);
  await c1;
  // Process has NOT emitted exit yet -> SIGKILL sent, cwd preserved, cleanupPending=true
  assert.ok(delayedProc._killSignals.includes("SIGTERM"));
  assert.ok(delayedProc._killSignals.includes("SIGKILL"));
  assert.equal(delayedSession.cleanupPending, true);
  assert.equal(existsSync(delayedCwd), true);

  // Once process finally exits, deferred cleanup removes cwd
  delayedProc._exitNow(0);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(delayedSession.cleanupPending, false);
  assert.equal(existsSync(delayedCwd), false);
});

test("T08: DoubaoAdapter respects config registry and loop-guard", () => {
  assert.ok(VALID_ADAPTERS.includes("doubao-client"));
  const excluded = resolveExcludedAdapters({
    userAgent: "doubao-cli/1.0.21",
    registeredAdapters: VALID_ADAPTERS,
  });
  assert.ok(excluded.has("doubao-client"));
});

test("T09: admin /admin/api/clients exposes doubao-client one-click authorization and sets CORTEX_DOUBAO_EXECUTION=1", async () => {
  const dir = await mkdtemp(join(tmpdir(), "doubao-auth-api-"));
  const envPath = join(dir, ".env");
  const prevExec = process.env.CORTEX_DOUBAO_EXECUTION;
  const prevImg = process.env.CORTEX_DOUBAO_IMAGE;
  delete process.env.CORTEX_DOUBAO_EXECUTION;
  delete process.env.CORTEX_DOUBAO_IMAGE;

  const store = new RequestStore(join(dir, "db.sqlite"));
  const key = "gateway-test-key-0123456789abcdef";
  const adminKey = "admin-test-key-0123456789abcdef0";
  const server = createGateway(
    { host: "127.0.0.1", port: 18870, aliases: {} },
    key,
    {
      store,
      adminKey,
      configPath: join(dir, "config.json"),
      keyEnvPath: envPath,
      adapters: {
      "doubao-client": new DoubaoAdapter(makeFakeClient(), {
        spawnFn: () => createFakeAcpProcess(),
      }),
    },
    readiness: {
      snapshot: async () => ({ checkedAt: new Date().toISOString(), backends: {} }),
      invalidate: () => {},
    } as any,
    quotas: {
      snapshot: async () => ({ checkedAt: new Date().toISOString(), backends: [] }),
      cachedSnapshot: () => ({ backends: [] }),
    } as any,
    });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = "http://127.0.0.1:" + (server.address() as any).port;
  const headers = {
    authorization: "Bearer " + adminKey,
    "content-type": "application/json",
  };
  try {
    const beforeRes = await fetch(base + "/admin/api/clients", { headers });
    assert.equal(beforeRes.status, 200);
    const before = (await beforeRes.json()).clients.find(
      (c: any) => c.id === "doubao-client",
    );
    assert.equal(before.authRequired, true);
    assert.equal(before.authorized, false);

    const noConfirm = await fetch(
      base + "/admin/api/clients/doubao-client/authorize",
      { method: "POST", headers, body: "{}" },
    );
    assert.equal(noConfirm.status, 400);

    const authRes = await fetch(
      base + "/admin/api/clients/doubao-client/authorize",
      {
        method: "POST",
        headers,
        body: JSON.stringify({ confirm: true }),
      },
    );
    assert.equal(authRes.status, 200);
    const after = (await authRes.json()).clients.find(
      (c: any) => c.id === "doubao-client",
    );
    assert.equal(after.authRequired, true);
    assert.equal(after.authorized, true);
    assert.equal(process.env.CORTEX_DOUBAO_EXECUTION, "1");
    assert.equal(process.env.CORTEX_DOUBAO_IMAGE, "1");
    assert.match(readFileSync(envPath, "utf8"), /CORTEX_DOUBAO_EXECUTION=1/);
    assert.match(readFileSync(envPath, "utf8"), /CORTEX_DOUBAO_IMAGE=1/);
  } finally {
    if (prevExec === undefined) delete process.env.CORTEX_DOUBAO_EXECUTION;
    else process.env.CORTEX_DOUBAO_EXECUTION = prevExec;
    if (prevImg === undefined) delete process.env.CORTEX_DOUBAO_IMAGE;
    else process.env.CORTEX_DOUBAO_IMAGE = prevImg;
    server.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("T10: DoubaoAdapter recovers once from native_tool_blocked when responseProtocol is active, and forwards effort to image batch", async () => {
  const tools = compileTools([
    {
      type: "function",
      function: {
        name: "read_file",
        description: "Read a file",
        parameters: {
          type: "object",
          properties: { file_path: { type: "string" } },
          required: ["file_path"],
        },
      },
    },
  ]);
  const proto = toolProtocol(tools, "auto", true)!;

  let acpCalls = 0;
  let capturedPrompts: string[] = [];
  let imageEffortArg: string | null = null;
  const adapter = new DoubaoAdapter(makeFakeClient({ imageEnabled: true }), {
    allowExecution: true,
    allowImageExecution: true,
    spawnFn: (_cmd, args) => {
      if (args.includes("--output-format")) {
        const idx = args.indexOf("--effort");
        imageEffortArg = idx >= 0 ? args[idx + 1] : null;
        const proc = createFakeAcpProcess();
        setImmediate(() => {
          proc._stdout.write(
            JSON.stringify({
              type: "result",
              subtype: "success",
              is_error: false,
              result: { type: "text", content: "image ok" },
            }) + "\n",
          );
          proc._exitNow(0);
        });
        return proc;
      }
      return createFakeAcpProcess((frame, proc) => {
        if (defaultAcpHandshake(frame, proc)) return;
        if (frame.method === "session/prompt") {
          acpCalls++;
          const text = String(frame.params?.prompt?.[0]?.text ?? "");
          capturedPrompts.push(text);
          if (acpCalls === 1) {
            sendJson(proc, {
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "fixture-A",
                update: { sessionUpdate: "tool_call", name: "Read" },
              },
            });
            return;
          }
          const m = text.match(/<(gateway_text_[a-f0-9]+)>/);
          sendJson(proc, {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "fixture-A",
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: `<${m![1]}>recovered</${m![1]}>` },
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

  const out = await adapter.complete(
    "5101",
    [
      { role: "system", content: proto.prefixInstruction },
      { role: "user", content: "inspect file" },
      { role: "system", content: proto.instruction },
    ],
    undefined,
    { execution: { sessionId: "rec-1", kind: "normal" }, responseProtocol: proto },
  );
  assert.equal(acpCalls, 2);
  assert.equal(proto.parse(out.content).content, "recovered");
  assert.ok(capturedPrompts[1].includes("CRITICAL CORRECTION"));

  const imgOut = await adapter.complete(
    "5101",
    [{ role: "user", content: "describe" }],
    undefined,
    {
      effort: "high",
      images: [{ mimeType: "image/png", base64: VALID_PNG_BASE64 }],
    },
  );
  assert.equal(imgOut.content, "image ok");
  assert.equal(imageEffortArg, "high");
  await adapter.dispose();
});
