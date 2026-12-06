import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { ProgressRegistry } from "../packages/core/progress.ts";
import { createGateway } from "../apps/gateway/main.ts";
import { RequestStore } from "../packages/core/store.ts";
const pluginURL = new URL(
  "../integrations/opencode-v1/local-gateway-progress.mjs",
  import.meta.url,
).href;
const loadPlugin = async () => (await import(pluginURL)).default;
async function until(predicate: () => boolean) {
  const deadline = Date.now() + 4000;
  while (!predicate()) {
    if (Date.now() > deadline)
      throw new Error("Expected system progress was not observed");
    await new Promise((r) => setTimeout(r, 20));
  }
}
test("progress metadata is key-scoped, monotonic, bounded and expires after completion", () => {
  const r = new ProgressRegistry();
  const id = randomUUID();
  assert.equal(r.begin("owner", id, "alias"), id);
  assert.equal(r.get("other", id), null);
  r.update(id, "receiving_answer");
  r.update(id, "waiting_model");
  assert.equal(r.get("owner", id)?.stage, "receiving_answer");
  r.update(id, "succeeded");
  r.update(id, "failed");
  assert.equal(r.get("owner", id)?.stage, "succeeded");
  assert.equal(r.begin("owner", "invalid", "alias"), null);
  r.entries.get(id)!.expires = Date.now() - 1;
  assert.equal(r.get("owner", id), null);
});
test("OpenCode plugin shows truthful system progress before output without altering model bytes or other providers", async () => {
  const store = new RequestStore();
  const key = "fixture-key-owned-".repeat(3);
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => (release = r));
  let completed = false;
  const toasts: any[] = [];
  const server = createGateway(
    {
      port: 18870,
      aliases: {
        fixture: {
          enabled: true,
          adapter: "codex-client",
          model: "fixture",
          capabilities: { reasoning: true },
        },
      },
    },
    key,
    {
      store,
      adapters: {
        "codex-client": {
          async complete(_m: any, _v: any[], _s: any, options: any) {
            options.onStage("client_ready_ms");
            options.onStage("model_ready_ms");
            await gate;
            completed = true;
            return { content: "READY", reasoning: "" };
          },
        },
      },
    },
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as any).port}/v1`;
  let trace = "";
  const headers = {
    authorization: "Bearer " + key,
    "content-type": "application/json",
  };
  const rawFetch: typeof fetch = async (input, init) => {
    if ((init?.method ?? "GET") === "POST")
      trace = new Headers(init?.headers).get("x-gateway-trace-id") ?? "";
    return fetch(input, init);
  };
  const config: any = {
    provider: {
      "local-gateway": { options: { baseURL: base, fetch: rawFetch } },
      other: {
        options: { baseURL: "http://other.invalid/v1", fetch: rawFetch },
      },
    },
  };
  const plugin = await loadPlugin();
  const hooks = await plugin(
    {
      client: {
        tui: {
          showToast: async (v: any) => {
            toasts.push({ ...v.body, beforeCompletion: !completed });
            return { data: true };
          },
        },
      },
    },
    { pollIntervalMs: 100 },
  );
  await hooks.config(config);
  assert.equal(config.provider.other.options.fetch, rawFetch);
  const body = JSON.stringify({
    model: "fixture",
    messages: [{ role: "user", content: "OWNED_PROMPT" }],
    stream: true,
  });
  const pending = config.provider["local-gateway"].options.fetch(
    base + "/chat/completions",
    { method: "POST", headers, body },
  );
  try {
    await until(() =>
      toasts.some((t) => t.message.includes("等待模型首段输出")),
    );
    assert.ok(toasts.every((t) => t.title === "系统进度（非模型思考）"));
    assert.ok(toasts.some((t) => t.beforeCompletion));
    const unauthorized = await fetch(base + "/progress/" + trace);
    assert.equal(unauthorized.status, 401);
    const unknown = await fetch(base + "/progress/" + randomUUID(), {
      headers,
    });
    assert.equal(unknown.status, 404);
    release();
    const response = await pending;
    const bytes = await response.text();
    assert.ok(bytes.includes('"content":"READY"'));
    assert.ok(!bytes.includes("reasoning_content"));
    assert.ok(!bytes.includes("系统进度"));
    assert.ok(!JSON.stringify(toasts).includes(key));
    assert.ok(!JSON.stringify(toasts).includes("OWNED_PROMPT"));
    assert.equal(store.recent().length, 1);
    const final = await (
      await fetch(base + "/progress/" + trace, { headers })
    ).json();
    assert.equal(final.stage, "succeeded");
  } finally {
    release();
    await new Promise<void>((r) => server.close(() => r()));
    store.close();
  }
});
test("progress polling and toast failures never break the original fetch or response", async () => {
  const plugin = await loadPlugin();
  let trace = "";
  const config: any = {
    provider: {
      "local-gateway": {
        options: {
          baseURL: "http://127.0.0.1:18870/v1",
          fetch: async (_input: any, init: any) => {
            if (init.method === "POST") {
              trace = new Headers(init.headers).get("x-gateway-trace-id") ?? "";
              return new Response("ORIGINAL_RESPONSE", { status: 200 });
            }
            throw new Error("poll unavailable");
          },
        },
      },
    },
  };
  const hooks = await plugin(
    {
      client: {
        tui: {
          showToast: () => {
            throw new Error("no TUI");
          },
        },
      },
    },
    { pollIntervalMs: 100 },
  );
  await hooks.config(config);
  const response = await config.provider["local-gateway"].options.fetch(
    "http://127.0.0.1:18870/v1/chat/completions",
    { method: "POST", body: "EXACT_REQUEST" },
  );
  assert.equal(await response.text(), "ORIGINAL_RESPONSE");
  assert.match(trace, /^[a-f0-9-]{36}$/i);
});
