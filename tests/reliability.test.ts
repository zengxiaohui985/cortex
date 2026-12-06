import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createGateway } from "../apps/gateway/main.ts";
import { RequestStore } from "../packages/core/store.ts";
test("cancelled calls are counted separately from failures", () => {
  const store = new RequestStore();
  try {
    for (const [id, status] of ["succeeded", "failed", "cancelled"].entries())
      store.record({ id: String(id), status, durationMs: 1 });
    const s = store.stats();
    assert.ok(s);
    assert.equal(s.requests, 3);
    assert.equal(s.succeeded, 1);
    assert.equal(s.failed, 1);
    assert.equal(s.cancelled, 1);
  } finally {
    store.close();
  }
});
test("fixed-tier effort validation identifies the parameter before any backend dispatch", async () => {
  const store = new RequestStore();
  let calls = 0;
  const server = createGateway(
    {
      port: 18870,
      parameterPolicy: "compatible",
      aliases: {
        fixed: {
          enabled: true,
          adapter: "antigravity-client",
          model: "fixture",
          capabilities: { reasoning: true },
        },
      },
    },
    "owned-fixture-key-for-validation-32",
    {
      store,
      adapters: {
        "antigravity-client": {
          async complete() {
            calls++;
            return { content: "READY" };
          },
        },
      },
    },
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const url = `http://127.0.0.1:${(server.address() as any).port}/v1/chat/completions`;
    const r = await fetch(url, {
      method: "POST",
      headers: {
        authorization: "Bearer owned-fixture-key-for-validation-32",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: "fixed",
        messages: [{ role: "user", content: "fixture" }],
        max_tokens: 32000,
        reasoning_effort: "medium",
      }),
    });
    assert.equal(r.status, 400);
    const data = await r.json();
    assert.equal(data.error.reason, "reasoning_effort_fixed_by_model");
    assert.equal(calls, 0);
    assert.equal(
      store.recent()[0].error_reason,
      "reasoning_effort_fixed_by_model",
    );
    const good = await fetch(url, {
      method: "POST",
      headers: {
        authorization: "Bearer owned-fixture-key-for-validation-32",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: "fixed",
        messages: [{ role: "user", content: "fixture" }],
        max_tokens: 32000,
      }),
    });
    assert.equal(good.status, 200);
    assert.equal(calls, 1);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    store.close();
  }
});
