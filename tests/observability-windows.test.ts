import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { createRequire } from "node:module";
import { Writable } from "node:stream";
import { SseWriter } from "../packages/core/sse-writer.ts";
import {
  FAILURE_STAGES,
  SSE_CLOSE_CAUSES,
  WORKBUDDY_INIT_DETAILS,
  setErrorLogSink,
} from "../packages/core/error-log.ts";
import { LegacyStreamFixture } from "./legacy-stream-fixture.ts";
import { compileTools, nativeToolResult } from "../packages/core/protocol.ts";
import { createGateway } from "../apps/gateway/main.ts";
import { RequestStore } from "../packages/core/store.ts";
import { WorkBuddyBootstrapHost } from "../packages/backend-adapters/workbuddy-bootstrap.ts";
import { BackendError } from "../packages/backend-adapters/error.ts";
import {
  ResponsesStreamTranslator,
  convertResponsesRequest,
  openAIToResponsesResponse,
  responsesToOpenAIRequest,
} from "../packages/core/protocol-ir.ts";

const KEY = "cortex_test_key_0123456789abcdef";

function sseResponse(frames: unknown[], status = 200) {
  const body =
    frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join("") +
    "data: [DONE]\n\n";
  return new Response(body, {
    status,
    headers: { "content-type": "text/event-stream" },
  });
}

test("SseWriter records pending writes, drain wait and close cause on timeout", async () => {
  const stalled = new Writable({
    highWaterMark: 4,
    write(_chunk, _enc, _cb) {
      // Intentionally never invoke callback to simulate stuck downstream write.
    },
  });
  const ac = new AbortController();
  let failed = false;
  const writer = new SseWriter(stalled, ac.signal, () => (failed = true), {
    drainTimeoutMs: 40,
  });
  writer.write("data: 1234567890\n\n");
  await assert.rejects(
    () => writer.flush(),
    (err: any) => {
      assert.equal(err.code, "downstream_timeout");
      assert.equal(err.reason, "stream_drain_timeout");
      assert.equal(err.diagnostics.sse_writes, 1);
      assert.equal(err.diagnostics.sse_pending_writes, 1);
      assert.equal(err.diagnostics.sse_blocked, 1);
      assert.equal(err.diagnostics.sse_drain_waits, 1);
      assert.equal(err.diagnostics.sse_close_cause, SSE_CLOSE_CAUSES.drain_timeout);
      assert.ok(err.diagnostics.sse_drain_wait_ms >= 30);
      return true;
    },
  );
  assert.equal(failed, true);
  writer.dispose();
});

test("PhanthyWork SSE preserves upstream stream telemetry on mid-stream failure", async () => {
  const observed: Record<string, number>[] = [];
  const adapter = new LegacyStreamFixture({
    modelLimits: () => null,
    chat: async () =>
      new Response(
        'data: {"choices":[{"index":0,"delta":{"content":"hi"}}]}\n\n' +
          'data: {"error":{"code":"overloaded"}}\n\n',
        { status: 200, headers: { "content-type": "text/event-stream" } },
      ),
  } as any);
  await assert.rejects(
    () =>
      adapter.complete("DeepSeek-V4", [], undefined, {
        nativeChat: { messages: [] },
        onInputStats: (stats: Record<string, number>) => observed.push(stats),
      }),
    (err: any) => {
      assert.equal(err.code, "phanthy_transient");
      assert.equal(err.reason, "phanthy_service_error");
      assert.equal(err.diagnostics.upstream_status, 200);
      assert.equal(err.diagnostics.upstream_sse_frames, 2);
      assert.ok(err.diagnostics.upstream_response_bytes > 0);
      return true;
    },
  );
  assert.equal(observed.length, 1);
  assert.equal(observed[0].upstream_sse_frames, 2);
});

test("PhanthyWork reconstructs parallel indexless tool calls with distinct IDs and empty type/args", async () => {
  const zeroArgTool = {
    type: "function",
    function: {
      name: "ping",
      parameters: { type: "object", properties: {}, additionalProperties: false },
    },
  };
  const lookupTool = {
    type: "function",
    function: {
      name: "lookup",
      parameters: {
        type: "object",
        properties: { key: { type: "string" } },
        required: ["key"],
        additionalProperties: false,
      },
    },
  };
  const adapter = new LegacyStreamFixture({
    modelLimits: () => null,
    chat: async () =>
      sseResponse([
        {
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    id: "call_a",
                    type: "function",
                    function: { name: "ping", arguments: "" },
                  },
                ],
              },
            },
          ],
        },
        {
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    id: "call_b",
                    type: "function",
                    function: { name: "lookup", arguments: '{"key":' },
                  },
                ],
              },
            },
          ],
        },
        {
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    id: "call_b",
                    type: "",
                    function: { arguments: '"ok"}' },
                  },
                ],
              },
            },
          ],
        },
        { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
      ]),
  } as any);
  const out = await adapter.complete("Phai-A1", [], undefined, {
    nativeChat: { messages: [], tools: [zeroArgTool, lookupTool] },
  });
  const parsed = nativeToolResult(out, compileTools([zeroArgTool, lookupTool]));
  assert.equal(parsed.toolCalls.length, 2);
  assert.equal(parsed.toolCalls[0].id, "call_a");
  assert.equal(parsed.toolCalls[0].function.arguments, "{}");
  assert.equal(parsed.toolCalls[1].id, "call_b");
  assert.equal(parsed.toolCalls[1].function.arguments, '{"key":"ok"}');
});

test("Chat pipeline records failure_stage and emits sanitized structured error log without prompt content", async () => {
  const logs: string[] = [];
  setErrorLogSink((line) => logs.push(line));
  const store = new RequestStore(":memory:");
  const gw = createGateway(
    {
      host: "127.0.0.1",
      port: 18870,
      aliases: {
        "test-model": {
          enabled: true,
          adapter: "lobsterai-client",
          model: "DeepSeek-V4",
          capabilities: { tools: true, reasoning: true, images: false },
        },
      },
    },
    KEY,
    {
      store,
      adapters: {
        "lobsterai-client": {
          toolCallMode: "native",
          supportsImages: true,
          supportsReasoningSummary: true,
          complete: async (_m: string, _msgs: any[], _sig: any, opts: any) => {
            opts.onStage?.("turn_ack_ms");
            opts.onInputStats?.({
              upstream_status: 200,
              upstream_sse_frames: 3,
              upstream_response_bytes: 512,
            });
            throw new BackendError(
              "phanthy_transient",
              "PhanthyWork 返回流式错误。",
              "phanthy_service_error",
              { diagnostics: { upstream_status: 200, upstream_sse_frames: 3 } },
            );
          },
        },
      },
    },
  );
  const server = gw.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const addr = server.address() as any;
    const res = await fetch(`http://127.0.0.1:${addr.port}/v1/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${KEY}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: "test-model",
        messages: [{ role: "user", content: "SUPER_SECRET_USER_PROMPT_XYZ" }],
      }),
    });
    assert.equal(res.status, 502);
    const recent = store.recent() as any[];
    assert.equal(recent.length, 1);
    const shape = JSON.parse(recent[0].request_shape);
    assert.equal(shape.failure_stage, FAILURE_STAGES.backend_stream);
    assert.equal(shape.http_status, 502);
    assert.equal(shape.upstream_status, 200);
    assert.equal(shape.upstream_sse_frames, 3);
    assert.ok(logs.length >= 1);
    const line = logs.find((l) => l.includes('"event":"request_failed"'))!;
    assert.ok(line);
    assert.ok(!line.includes("SUPER_SECRET_USER_PROMPT_XYZ"));
    const parsed = JSON.parse(line.replace(/^\[cortex-error\]\s*/, ""));
    assert.equal(parsed.stage, "backend_stream");
    assert.equal(parsed.error_code, "phanthy_transient");
    assert.equal(parsed.error_reason, "phanthy_service_error");
    assert.equal(parsed.upstream_status, 200);
  } finally {
    setErrorLogSink(null);
    server.close();
    store.close();
  }
});

test("WorkBuddyBootstrapHost preserves allowlisted detail and exitCode in diagnostics", async () => {
  const prevConsent = process.env.CORTEX_WORKBUDDY_BOOTSTRAP_CONSENT;
  process.env.CORTEX_WORKBUDDY_BOOTSTRAP_CONSENT = "1";
  const logs: string[] = [];
  setErrorLogSink((line) => logs.push(line));
  try {
    const fakeChild: any = new EventEmitter();
    fakeChild.pid = 4242;
    fakeChild.stdout = new EventEmitter();
    fakeChild.stderr = { resume() {} };
    fakeChild.stdin = Object.assign(new EventEmitter(), { end() {} });
    const host = new WorkBuddyBootstrapHost(
      {
        app: "/tmp/wb",
        version: "5.12.3",
        cli: "/tmp/wb/cli",
        product: "/tmp/wb/product.json",
        config: "/tmp/wb-cfg",
      },
      {},
      "/tmp",
      false,
      {
        spawnProcess: (() => fakeChild) as any,
        kill: (() => true) as any,
      },
    );
    const openPromise = host.open();
    fakeChild.stdout.emit(
      "data",
      Buffer.from(
        JSON.stringify({
          error: "official_initialization_failed",
          stage: "deliver_bootstrap",
          detail: "bootstrap_receiver_missing",
          exitCode: 1,
        }) + "\n",
      ),
    );
    await assert.rejects(
      () => openPromise,
      (err: any) => {
        assert.equal(err.code, "workbuddy_initialization_failed");
        assert.equal(err.reason, "workbuddy_init_deliver_bootstrap");
        assert.equal(
          err.diagnostics.workbuddy_init_detail,
          WORKBUDDY_INIT_DETAILS.bootstrap_receiver_missing,
        );
        assert.equal(err.diagnostics.workbuddy_exit_code, 1);
        return true;
      },
    );
    const logLine = logs.find((l) => l.includes('"event":"workbuddy_init_failed"'));
    assert.ok(logLine);
    assert.ok(logLine!.includes('"detail":"bootstrap_receiver_missing"'));
  } finally {
    setErrorLogSink(null);
    if (prevConsent === undefined) delete process.env.CORTEX_WORKBUDDY_BOOTSTRAP_CONSENT;
    else process.env.CORTEX_WORKBUDDY_BOOTSTRAP_CONSENT = prevConsent;
  }
});

test("ResponsesStreamTranslator emits full OpenAI Responses SSE lifecycle with matching IDs and sequence numbers", () => {
  const tr = new ResponsesStreamTranslator("Phai-A1");
  let raw = "";
  raw += tr.pushOpenAIChunk({
    choices: [{ delta: { reasoning_content: "think " } }],
  });
  raw += tr.pushOpenAIChunk({
    choices: [{ delta: { content: "hello" } }],
  });
  raw += tr.pushOpenAIChunk({
    choices: [
      {
        delta: {
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: { name: "read", arguments: '{"path":"a.ts"}' },
            },
          ],
        },
      },
    ],
  });
  raw += tr.finish();
  raw += tr.finish(); // idempotent

  const frames = raw
    .trim()
    .split("\n\n")
    .map((block) => {
      const ev = block.match(/^event: (.+)$/m)?.[1];
      const data = JSON.parse(block.match(/^data: (.+)$/m)?.[1] ?? "{}");
      return { ev, data };
    });

  const types = frames.map((f) => f.ev);
  assert.deepEqual(types, [
    "response.created",
    "response.in_progress",
    "response.output_item.added",
    "response.reasoning_summary_part.added",
    "response.reasoning_summary_text.delta",
    "response.reasoning_summary_text.done",
    "response.reasoning_summary_part.done",
    "response.output_item.done",
    "response.output_item.added",
    "response.content_part.added",
    "response.output_text.delta",
    "response.output_text.done",
    "response.content_part.done",
    "response.output_item.done",
    "response.output_item.added",
    "response.function_call_arguments.delta",
    "response.function_call_arguments.done",
    "response.output_item.done",
    "response.completed",
  ]);
  frames.forEach((f, idx) => assert.equal(f.data.sequence_number, idx));
  const completed = frames[frames.length - 1].data.response;
  assert.equal(completed.output.length, 3);
  assert.equal(completed.output[0].id, frames[2].data.item.id);
  assert.equal(completed.output[1].id, frames[8].data.item.id);
  assert.equal(completed.output[2].id, frames[14].data.item.id);
  assert.equal(completed.output[2].call_id, "call_1");
});

test("responsesToOpenAIRequest merges parallel function_calls, normalizes tool_choice and skips reasoning", () => {
  const oai = responsesToOpenAIRequest({
    model: "Phai-A1",
    parallel_tool_calls: false,
    tool_choice: { type: "function", name: "a" },
    input: [
      { role: "user", content: "check" },
      { type: "reasoning", summary: [{ type: "summary_text", text: "hmm" }] },
      { type: "function_call", call_id: "c1", name: "a", arguments: "{}" },
      { type: "function_call", call_id: "c2", name: "b", arguments: "{}" },
      { type: "function_call_output", call_id: "c1", output: "ok1" },
      { type: "function_call_output", call_id: "c2", output: "ok2" },
    ],
  });
  assert.equal(oai.messages.length, 4);
  assert.equal(oai.messages[0].role, "user");
  assert.equal(oai.messages[1].role, "assistant");
  assert.equal(oai.messages[1].tool_calls.length, 2);
  assert.equal(oai.messages[2].role, "tool");
  assert.equal(oai.messages[3].role, "tool");
  assert.equal(oai.parallel_tool_calls, false);
  assert.deepEqual(oai.tool_choice, {
    type: "function",
    function: { name: "a" },
  });
});

test("resolveBootstrapMaterial supports both WorkBuddy 5.7.x legacy keys and 5.12.3+ named exports", () => {
  const require = createRequire(import.meta.url);
  const { resolveBootstrapMaterial } = require(
    "../packages/backend-adapters/workbuddy-bootstrap-helper.cjs",
  );
  // 5.12.3+ semantic function names with anonymous lazy initializer
  let initialized = false;
  const anonInit = (() => () => {
    initialized = true;
  })();
  const mod512 = {
    r: anonInit,
    _: function normalizeAtRestBuildKeyCapabilities() {
      return "caps";
    },
    d: function keyblobPathFor() {
      return "/tmp/keyblob";
    },
    f: function loadOrCreateKeyblobMasterKey() {
      return "key";
    },
    o: function disposeAtRestEncryptionBootstrap() {},
    s: function encodeAtRestEncryptionBootstrap() {
      return "enc";
    },
  };
  const resolved512 = resolveBootstrapMaterial(mod512);
  assert.ok(resolved512);
  resolved512.D();
  assert.equal(initialized, true);
  assert.equal(resolved512.G(), "caps");
  assert.equal(resolved512.k(), "/tmp/keyblob");
  assert.equal(resolved512.A(), "key");
  assert.equal(resolved512.T(), "enc");

  // 5.7.x legacy minified keys
  const mod57 = {
    D: () => "d",
    G: () => "g",
    k: () => "k",
    A: () => "a",
    w: () => "w",
    T: () => "t",
  };
  const resolved57 = resolveBootstrapMaterial(mod57);
  assert.equal(resolved57, mod57);

  // Unrelated module fails closed
  assert.equal(resolveBootstrapMaterial({ applyAppLifetimeJobEnv() {} }), null);
});

test("convertResponsesRequest expands namespace & custom tools, merges additional_tools, strips vendor encrypted annotation, and translates responses back losslessly", () => {
  const { openAIBody, toolRegistry } = convertResponsesRequest({
    model: "gpt-6.2-sol",
    stream: true,
    tool_choice: { type: "custom", name: "exec" },
    input: [
      {
        type: "additional_tools",
        role: "developer",
        tools: [
          {
            type: "namespace",
            name: "functions",
            description: "",
            tools: [
              {
                type: "custom",
                name: "exec",
                description: "Run JS code",
                format: { type: "grammar", syntax: "lark", definition: "start: SOURCE" },
              },
              {
                type: "function",
                name: "wait",
                description: "Wait for job",
                parameters: {
                  type: "object",
                  properties: { cell_id: { type: "string" } },
                  required: ["cell_id"],
                  additionalProperties: false,
                },
              },
            ],
          },
          {
            type: "namespace",
            name: "collaboration",
            description: "Sub-agent tools",
            tools: [
              {
                type: "function",
                name: "spawn_agent",
                description: "Spawn agent",
                parameters: {
                  type: "object",
                  properties: {
                    message: { type: "string", description: "task", encrypted: true },
                    encrypted: { type: "boolean" },
                  },
                  required: ["message"],
                  additionalProperties: false,
                },
              },
            ],
          },
        ],
      },
      { type: "reasoning", encrypted_content: null, summary: [] },
      { type: "custom_tool_call", call_id: "c1", name: "exec", input: "text(1);" },
      {
        type: "custom_tool_call_output",
        call_id: "c1",
        output: [
          { type: "input_text", text: "Script completed" },
          { type: "input_text", text: "1" },
        ],
      },
      {
        type: "function_call",
        call_id: "c2",
        namespace: "collaboration",
        name: "spawn_agent",
        arguments: JSON.stringify({ message: "hi" }),
      },
      { type: "function_call_output", call_id: "c2", output: "ok" },
    ],
  });

  assert.equal(openAIBody.tools.length, 3);
  assert.deepEqual(
    openAIBody.tools.map((t: any) => t.function.name),
    ["exec", "wait", "collaboration__spawn_agent"],
  );
  // Vendor boolean annotation stripped, real property named `encrypted` preserved
  const spawnProps = openAIBody.tools[2].function.parameters.properties;
  assert.equal("encrypted" in spawnProps.message, false);
  assert.deepEqual(spawnProps.encrypted, { type: "boolean" });
  assert.deepEqual(openAIBody.tool_choice, {
    type: "function",
    function: { name: "exec" },
  });
  // History round-trip
  assert.equal(openAIBody.messages[0].role, "assistant");
  assert.equal(openAIBody.messages[0].tool_calls[0].function.name, "exec");
  assert.deepEqual(
    JSON.parse(openAIBody.messages[0].tool_calls[0].function.arguments),
    { input: "text(1);" },
  );
  assert.equal(openAIBody.messages[1].content, "Script completed\n1");
  assert.equal(
    openAIBody.messages[2].tool_calls[0].function.name,
    "collaboration__spawn_agent",
  );

  // Non-streaming response translation
  const resp = openAIToResponsesResponse(
    {
      id: "chatcmpl-123",
      choices: [
        {
          message: {
            content: "",
            tool_calls: [
              {
                id: "call_exec_1",
                type: "function",
                function: {
                  name: "exec",
                  arguments: JSON.stringify({ input: "await tools.exec_command({cmd:'ls'})" }),
                },
              },
              {
                id: "call_spawn_1",
                type: "function",
                function: {
                  name: "collaboration__spawn_agent",
                  arguments: JSON.stringify({ message: "go" }),
                },
              },
            ],
          },
        },
      ],
    },
    "gpt-6.2-sol",
    toolRegistry,
  );
  assert.equal(resp.output[0].type, "custom_tool_call");
  assert.equal(resp.output[0].name, "exec");
  assert.equal("namespace" in resp.output[0], false);
  assert.equal(resp.output[0].input, "await tools.exec_command({cmd:'ls'})");
  assert.equal(resp.output[1].type, "function_call");
  assert.equal(resp.output[1].namespace, "collaboration");
  assert.equal(resp.output[1].name, "spawn_agent");

  // Streaming SSE translation for custom_tool_call & namespaced function_call
  const tr = new ResponsesStreamTranslator("gpt-6.2-sol", toolRegistry);
  const sseRaw =
    tr.pushOpenAIChunk({
      choices: [
        {
          delta: {
            tool_calls: [
              {
                id: "call_exec_2",
                type: "function",
                function: {
                  name: "exec",
                  arguments: JSON.stringify({ input: "text('ok')" }),
                },
              },
              {
                id: "call_spawn_2",
                type: "function",
                function: {
                  name: "collaboration__spawn_agent",
                  arguments: JSON.stringify({ message: "sub" }),
                },
              },
            ],
          },
        },
      ],
    }) + tr.finish();
  const events = sseRaw
    .trim()
    .split("\n\n")
    .map((block) => ({
      ev: block.match(/^event: (.+)$/m)?.[1],
      data: JSON.parse(block.match(/^data: (.+)$/m)?.[1] ?? "{}"),
    }));
  assert.deepEqual(
    events.map((e) => e.ev),
    [
      "response.created",
      "response.in_progress",
      "response.output_item.added",
      "response.custom_tool_call_input.delta",
      "response.custom_tool_call_input.done",
      "response.output_item.done",
      "response.output_item.added",
      "response.function_call_arguments.delta",
      "response.function_call_arguments.done",
      "response.output_item.done",
      "response.completed",
    ],
  );
  assert.equal(events[3].data.delta, "text('ok')");
  assert.equal(events[4].data.input, "text('ok')");
  assert.equal(events[5].data.item.type, "custom_tool_call");
  assert.equal(events[9].data.item.namespace, "collaboration");
  assert.equal(events[9].data.item.name, "spawn_agent");
});
