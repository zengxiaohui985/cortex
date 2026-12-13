import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { Writable } from "node:stream";
import { SseWriter } from "../packages/core/sse-writer.ts";
import {
  FAILURE_STAGES,
  SSE_CLOSE_CAUSES,
  WORKBUDDY_INIT_DETAILS,
  setErrorLogSink,
} from "../packages/core/error-log.ts";
import { PhanthyAdapter } from "../packages/backend-adapters/phanthy.ts";
import { compileTools, nativeToolResult } from "../packages/core/protocol.ts";
import { createGateway } from "../apps/gateway/main.ts";
import { RequestStore } from "../packages/core/store.ts";
import { WorkBuddyBootstrapHost } from "../packages/backend-adapters/workbuddy-bootstrap.ts";
import { BackendError } from "../packages/backend-adapters/error.ts";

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
  const adapter = new PhanthyAdapter({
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
  const adapter = new PhanthyAdapter({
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
          adapter: "phanthy-client",
          model: "DeepSeek-V4",
          capabilities: { tools: true, reasoning: true, images: false },
        },
      },
    },
    KEY,
    {
      store,
      adapters: {
        "phanthy-client": {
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
