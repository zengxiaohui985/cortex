import { once } from "node:events";
import { createGateway } from "../apps/gateway/main.ts";
import { RequestStore } from "../packages/core/store.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createPhanthyBackend,
  PhanthyCodex,
} from "../packages/backend-adapters/phanthy.ts";
import { phanthySpawnSpec } from "../packages/backend-adapters/phanthy-acp.ts";
const model = "phanthy/Phai-A1";
const messages = [{ role: "user", content: "hi" }];
function fixture(mode = "ok") {
  const calls: any[] = [];
  let opens = 0;
  const client: any = {
    initialize: async () => {
      opens++;
    },
    shutdown: async () => {
      client.closed = true;
    },
    request: async (method: string, params: any) => {
      calls.push({ method, params });
      if (method === "model/list")
        return {
          data: [{ model: "Phai-A1", inputModalities: ["text", "image"] }],
        };
      if (method === "thread/start")
        return {
          model: mode === "wrong_model" ? "other" : params.model,
          modelProvider:
            mode === "wrong_provider" ? "openai" : "phanthy_launcher",
          thread: { id: "t" },
        };
      if (method === "turn/interrupt") return {};
      assert.equal(method, "turn/start");
      const emit = (method: string, data: any) =>
        client.onEvent({ method, params: { threadId: "t", ...data } });
      if (mode === "plan") {
        emit("error", {
          error: { message: "HTTP 402 免费用户不支持使用 CLI" },
          turnId: "1",
          willRetry: true,
        });
      } else {
        emit("item/agentMessage/delta", { delta: "OK" });
        emit("thread/tokenUsage/updated", {
          tokenUsage: {
            last: { inputTokens: 50, outputTokens: 3, cachedInputTokens: 20 },
            total: { inputTokens: 400, outputTokens: 5 },
          },
        });
        emit("turn/completed", { turn: { status: "completed" } });
      }
      return { turn: { id: "1" } };
    },
  };
  return {
    backend: new PhanthyCodex(() => client),
    calls,
    client,
    opens: () => opens,
  };
}

test("Phanthy defaults to a dedicated Codex backend with OpenCode opt-in", () => {
  assert.equal(createPhanthyBackend().engine, "codex");
  assert.equal(createPhanthyBackend("opencode").engine, "opencode");
  const spec = phanthySpawnSpec(
    "C:/Users/test/pcl.cmd",
    "codex",
    "win32",
    () => true,
  );
  assert.equal(spec.exe, process.execPath);
  assert.deepEqual(spec.args.slice(1, 4), ["codex", "app-server", "--stdio"]);
  assert.ok(spec.args.every((x) => !x.includes("opencode")));
});
test("PCL Codex maps models, reports per-turn usage, streams and isolates tasks", async () => {
  const { backend, calls, opens, client } = fixture();
  try {
    assert.equal((await backend.models())[0].id, model);
    const values: any[] = [];
    const opts = {
      execution: { taskId: "task-1" },
      onDelta: (d: string) => values.push(d),
    };
    const result = await backend.complete(model, messages, undefined, opts);
    assert.equal(result.content, "OK");
    assert.equal(result.usage.source, "phanthy-client");
    assert.equal(result.usage.cachedInputTokens, 20);
    assert.equal(result.usage.inputTokens, 50);
    const next = [
      ...messages,
      { role: "assistant", content: "OK" },
      { role: "user", content: "again" },
    ];
    await backend.complete(model, next, undefined, opts);
    await backend.complete(model, [...next, ...messages], undefined, {
      execution: { taskId: "task-2" },
    });
    assert.deepEqual(values, ["OK", "OK"]);
    assert.equal(opens(), 1);
    assert.equal(calls.filter((x) => x.method === "model/list").length, 1);
    assert.equal(calls.filter((x) => x.method === "thread/start").length, 2);
    assert.equal(
      calls.find((x) => x.method === "thread/start").params.model,
      "Phai-A1",
    );
  } finally {
    await backend.dispose();
  }
  assert.ok(client.closed);
});
for (const mode of ["wrong_model", "wrong_provider", "plan", "missing"])
  test("PCL Codex stops on " + mode, async () => {
    const { backend, calls } = fixture(mode);
    try {
      await assert.rejects(
        backend.complete(
          mode === "missing" ? "phanthy/no-such-model" : model,
          messages,
        ),
        {
          code:
            mode === "missing"
              ? "model_unavailable"
              : mode === "plan"
                ? "phanthy_plan_required"
                : "model_mismatch",
        },
      );
      assert.equal(
        calls.filter((x) => x.method === "turn/start").length,
        mode === "plan" ? 1 : 0,
      );
    } finally {
      await backend.dispose();
    }
  });

for (const mode of ["ok", "plan"])
  test("Cortex HTTP route through PCL Codex: " + mode, async () => {
    const { backend, calls } = fixture(mode);
    const store = new RequestStore(":memory:");
    const key = "test-pcl-codex-gateway-in-memory";
    const server = createGateway(
      {
        port: 18873,
        aliases: { demo: { adapter: "phanthy-client", model, enabled: true } },
      },
      key,
      { store, adapters: { "phanthy-client": backend } },
    );
    try {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const url =
        "http://127.0.0.1:" +
        (server.address() as any).port +
        "/v1/chat/completions";
      const response = await fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer " + key,
        },
        body: JSON.stringify({ model: "demo", messages }),
      });
      const data = (await response.json()) as any;
      assert.equal(
        response.status,
        mode === "ok" ? 200 : 402,
        JSON.stringify(data),
      );
      if (mode === "ok") {
        assert.equal(data.choices[0].message.content, "OK");
        assert.equal(data.usage.prompt_tokens, 50);
        assert.equal(data.usage.prompt_tokens_details.cached_tokens, 20);
      } else assert.equal(data.error.code, "phanthy_plan_required");
      assert.equal(calls.filter((x) => x.method === "turn/start").length, 1);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await backend.dispose();
      store.close();
    }
  });
