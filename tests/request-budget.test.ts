import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createGateway } from "../apps/gateway/main.ts";
import { RequestStore } from "../packages/core/store.ts";

test("end-to-end expiry includes queue wait and prevents late completion from releasing new output", async () => {
  const store = new RequestStore();
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered: () => void = () => {};
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let calls = 0;
  const key = "owned-request-budget-fixture-key";
  const server = createGateway(
    {
      port: 18870,
      maxConcurrency: 1,
      aliases: {
        owned: { enabled: true, adapter: "codex-client", model: "fixture" },
      },
    },
    key,
    {
      store,
      requestTimeoutMs: 60,
      adapters: {
        "codex-client": {
          async complete() {
            calls++;
            entered();
            await gate;
            return { content: "MUST_NOT_LEAK", usage: null };
          },
        },
      },
    },
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const post = () =>
    fetch(
      `http://127.0.0.1:${(server.address() as any).port}/v1/chat/completions`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${key}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: "owned",
          messages: [{ role: "user", content: "owned fixture" }],
        }),
      },
    );
  try {
    const first = post();
    await started;
    const queued = await post();
    assert.equal(queued.status, 422);
    assert.equal((await queued.json()).error.reason, "request_total_timeout");
    assert.equal(calls, 1);
    const queuedRow = store.recent()[0];
    assert.equal(
      JSON.parse(String(queuedRow.request_shape)).backend_dispatched,
      0,
    );
    release();
    const late = await first;
    assert.equal(late.status, 422);
    const lateBody = await late.text();
    assert.ok(!lateBody.includes("MUST_NOT_LEAK"));
    assert.equal(JSON.parse(lateBody).error.reason, "request_total_timeout");
    assert.equal(calls, 1);
  } finally {
    release();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
  }
});

test("model deadline after partial output preserves an explicit SSE error without DONE", async () => {
  const store = new RequestStore();
  const key = "owned-stream-budget-fixture-key";
  const server = createGateway(
    {
      port: 18870,
      aliases: {
        owned: {
          enabled: true,
          adapter: "codex-client",
          model: "fixture",
          capabilities: { tools: false },
        },
      },
    },
    key,
    {
      store,
      requestTimeoutMs: 100,
      adapters: {
        "codex-client": {
          async complete(
            _model: string,
            _messages: any[],
            signal: AbortSignal,
            options: any,
          ) {
            options.onDelta("OWNED_PARTIAL");
            await new Promise((_resolve, reject) => {
              signal.addEventListener("abort", () => reject(signal.reason), {
                once: true,
              });
              if (signal.aborted) reject(signal.reason);
            });
          },
        },
      },
    },
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const response = await fetch(
      `http://127.0.0.1:${(server.address() as any).port}/v1/chat/completions`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${key}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: "owned",
          messages: [{ role: "user", content: "owned fixture" }],
          stream: true,
        }),
      },
    );
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.ok(text.includes("OWNED_PARTIAL"));
    assert.ok(text.includes('"reason":"request_total_timeout"'));
    assert.ok(!text.includes("[DONE]"));
    const row = store.recent()[0];
    assert.equal(row.error_reason, "request_total_timeout");
    assert.equal(row.status, "failed");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
  }
});
