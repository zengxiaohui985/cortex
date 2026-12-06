import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { Scheduler } from "../packages/core/runtime.ts";
import { validateConfig } from "../packages/core/config.ts";
import { createGateway } from "../apps/gateway/main.ts";
import { RequestStore } from "../packages/core/store.ts";
import { AntigravityAdapter } from "../packages/backend-adapters/antigravity.ts";

test("null config explicitly means no proxy concurrency cap; finite opt-in has no hidden eight cap", () => {
  const base = { port: 18870, aliases: {} };
  assert.equal(
    validateConfig({ ...base, maxConcurrency: null }).maxConcurrency,
    null,
  );
  assert.equal(
    validateConfig({ ...base, maxConcurrency: 32 }).maxConcurrency,
    32,
  );
  for (const value of [0, -1, 1.5, "unlimited", Infinity])
    assert.throws(() => validateConfig({ ...base, maxConcurrency: value }));
});
test("unlimited scheduler immediately admits 100 mixed requests despite queue zero and old backend caps", async () => {
  const pool = new Scheduler(null, 0, {
    backendLimits: { codex: 1, google: 1 },
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const pending = Array.from({ length: 100 }, (_, index) =>
    pool.run(
      index % 2 ? "codex" : "google",
      new AbortController().signal,
      async () => {
        await gate;
        return index;
      },
      { workload: index % 3 ? "interactive" : "background" },
    ),
  );
  await Promise.resolve();
  assert.equal(pool.active, 100);
  assert.equal(pool.queue.length, 0);
  assert.equal(pool.snapshot().total_limit, null);
  assert.equal(pool.snapshot().background_limit, null);
  release();
  await Promise.all(pending);
  assert.equal(pool.active, 0);
});
test("default gateway accepts 64 held requests with both backends and all classes without queuing", async () => {
  const store = new RequestStore();
  let calls = 0,
    release!: () => void,
    entered!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const allEntered = new Promise<void>((resolve) => (entered = resolve));
  const adapter = {
    async complete() {
      if (++calls === 64) entered();
      await gate;
      return { content: "READY", usage: null };
    },
  };
  const key = "owned-unlimited-validation-key";
  const server = createGateway(
    {
      port: 18870,
      aliases: {
        a: { enabled: true, adapter: "codex-client", model: "fixture" },
        b: { enabled: true, adapter: "antigravity-client", model: "fixture" },
      },
    },
    key,
    {
      store,
      adapters: { "codex-client": adapter, "antigravity-client": adapter },
    },
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const controller = new AbortController();
  const pending = Array.from({ length: 64 }, (_, index) =>
    fetch(
      `http://127.0.0.1:${(server.address() as any).port}/v1/chat/completions`,
      {
        method: "POST",
        signal: controller.signal,
        headers: {
          authorization: `Bearer ${key}`,
          "content-type": "application/json",
          "x-gateway-workload": index % 3 ? "normal" : "title",
        },
        body: JSON.stringify({
          model: index % 2 ? "a" : "b",
          messages: [{ role: "user", content: "owned fixture" }],
        }),
      },
    ),
  );
  const responses = Promise.all(pending);
  responses.catch(() => {});
  let timer: ReturnType<typeof setTimeout>;
  try {
    await Promise.race([
      allEntered,
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("Proxy retained a hidden concurrency cap")),
          3000,
        );
      }),
    ]);
    assert.equal(calls, 64);
    release();
    for (const response of await responses) {
      assert.equal(response.status, 200);
      await response.text();
    }
    const rows = store.recent();
    assert.equal(new Set(rows.map((row) => row.executor_id)).size, 64);
    assert.ok(
      rows.every(
        (row) =>
          JSON.parse(String(row.request_shape)).scheduler_total_limit === 0,
      ),
    );
  } finally {
    clearTimeout(timer!);
    release();
    controller.abort();
    await responses.catch(() => {});
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
  }
});
test("parallel Antigravity calls keep independent cascade IDs, inputs, answers and cleanup", async () => {
  let ids = 0,
    sends = 0,
    release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const inputs = new Map<string, string>();
  const deleted = new Set<string>();
  const adapter = new AntigravityAdapter({
    discover: async () => ({ pid: 0, port: 1, csrf: "owned" }),
    models: async () => [
      { id: "fixture", rpcModel: "FIXTURE", inputModalities: ["text"] },
    ],
    sleep: async () => {},
    rpc: async (_endpoint, method, body: any) => {
      if (method === "StartCascade") return { cascadeId: "owned_" + ++ids };
      if (method === "SendUserCascadeMessage") {
        inputs.set(body.cascadeId, body.items[0].text);
        if (++sends === 2) release();
        await gate;
        return {};
      }
      if (method === "GetCascadeTrajectory") {
        await gate;
        return {
          status: "CASCADE_RUN_STATUS_IDLE",
          trajectory: {
            steps: [
              {
                type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
                plannerResponse: { response: "ANSWER_" + body.cascadeId },
              },
            ],
          },
        };
      }
      if (method === "DeleteCascadeTrajectory") {
        deleted.add(body.cascadeId);
        return {};
      }
      throw new Error("Unexpected owned RPC");
    },
  });
  const results = await Promise.all([
    adapter.complete("fixture", [{ role: "user", content: "INPUT_A" }]),
    adapter.complete("fixture", [{ role: "user", content: "INPUT_B" }]),
  ]);
  assert.equal(results[0].content, "ANSWER_owned_1");
  assert.equal(results[1].content, "ANSWER_owned_2");
  assert.ok(
    inputs.get("owned_1")!.includes("INPUT_A") &&
      !inputs.get("owned_1")!.includes("INPUT_B"),
  );
  assert.ok(
    inputs.get("owned_2")!.includes("INPUT_B") &&
      !inputs.get("owned_2")!.includes("INPUT_A"),
  );
  assert.deepEqual([...deleted].sort(), ["owned_1", "owned_2"]);
});
