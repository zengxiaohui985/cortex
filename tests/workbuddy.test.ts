import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  WorkBuddyRuntime,
  WorkBuddyClient,
  workBuddyDesktopCatalog,
  workBuddyDesktopProcess,
  validateWorkBuddyProduct,
  workBuddyCatalog,
  workBuddyLaunch,
  validateWorkBuddyRuntime,
} from "../packages/backend-adapters/workbuddy-client.ts";
import {
  WorkBuddyAdapter,
  workBuddyUsage,
} from "../packages/backend-adapters/workbuddy.ts";
import { createGateway } from "../apps/gateway/main.ts";
import { BackendError } from "../packages/backend-adapters/error.ts";
const rawModel = {
  modelId: "glm-fixture",
  name: "GLM",
  _meta: {
    supportsImages: true,
    supportsReasoning: true,
    maxInputTokens: 200000,
  },
};
const product = {
  models: [{ id: "glm-fixture", maxOutputTokens: 48000 }, { id: "auto" }],
};
test("WorkBuddy catalogue uses current desktop context and output, excludes Auto and custom proxies", () => {
  const result = workBuddyCatalog(
    {
      models: {
        availableModels: [
          rawModel,
          { modelId: "auto" },
          { modelId: "fast-model" },
          { modelId: "balanced-model" },
          { modelId: "deep-model" },
          { modelId: "custom-local:aether" },
          { modelId: "unpublished" },
        ],
      },
    },
    product,
    "5.8.3",
  );
  assert.equal(result.length, 2);
  assert.equal(result[1].id, "unpublished");
  assert.equal(result[1].limits, undefined);
  assert.deepEqual(result[0].limits.limit, { context: 200000, output: 48000 });
  assert.deepEqual(result[0].reasoningEfforts, []);
  assert.equal(
    workBuddyCatalog(
      { models: { availableModels: [{ modelId: "glm-fixture" }] } },
      product,
      "5.8.3",
    )[0].limits,
    undefined,
  );
});
test("WorkBuddy counters use explicit per-message usage, not context occupancy or credit points", () => {
  assert.equal(workBuddyUsage({ used: 200000, cost: { amount: 20 } }), null);
  const usage = workBuddyUsage({
    prompt_tokens: 1000,
    completion_tokens: 50,
    total_tokens: 1050,
    prompt_tokens_details: { cached_tokens: 800 },
    completion_tokens_details: { reasoning_tokens: 25 },
    cache_creation_input_tokens: 10,
  });
  assert.deepEqual(usage, {
    inputTokens: 1000,
    outputTokens: 50,
    totalTokens: 1050,
    source: "workbuddy-client",
    cachedInputTokens: 800,
    cacheWriteInputTokens: 10,
    reasoningOutputTokens: 25,
  });
  assert.equal(
    workBuddyUsage({
      prompt_tokens: 10,
      completion_tokens: 2,
      total_tokens: 100,
    }),
    null,
  );
});
test("WorkBuddy launch disables native tools, MCP, hooks and transcript persistence without disabling auth", () => {
  const launch = workBuddyLaunch(
    {
      app: "/Applications/WorkBuddy.app/Contents",
      version: "5.8.3",
      cli: "/owned/codebuddy",
      product: "/owned/product.json",
      socket: "/owned/sidecar.sock",
      config: "/owned/config",
      sidecarPid: 1,
    },
    "temporary-local-only-secret",
    "/isolated",
    "aether-test",
  );
  assert.equal(launch.args[launch.args.indexOf("--tools") + 1], "");
  assert.ok(launch.args.includes("--no-session-persistence"));
  assert.equal(launch.env.CODEBUDDY_DISABLE_PRODUCT_CACHE, "1");
  assert.equal(launch.env.CODEBUDDY_DISABLE_CUSTOM_MODELS_FILE, "1");
  assert.ok(launch.args.includes("--strict-mcp-config"));
  assert.equal(launch.args[launch.args.indexOf("--setting-sources") + 1], "");
  assert.equal(launch.env.CODEBUDDY_GATEWAY_AUTH, "password");
  assert.equal(JSON.stringify(launch.env).includes("bypassPermissions"), false);
  assert.ok(
    !Object.keys(launch.env).some((k) =>
      /ACCESS_TOKEN|REFRESH_TOKEN|CREDENTIAL.*KEY/.test(k),
    ),
  );
});
test("WorkBuddy returned endpoint must be loopback ACP and must identify its owned runtime", () => {
  const good = {
    acpEndpoint: "http://127.0.0.1:40000/api/v1/acp",
    pid: 123,
    runtimeId: "runtime",
  };
  assert.equal(validateWorkBuddyRuntime(good), "http://127.0.0.1:40000");
  for (const url of [
    "http://example.com/api/v1/acp",
    "http://127.0.0.1:0/api/v1/acp",
    "http://u:p@127.0.0.1:12/api/v1/acp",
    "http://127.0.0.1:12/api/v1/acp?x=1",
    "http://127.0.0.1:12/other",
  ])
    assert.throws(() =>
      validateWorkBuddyRuntime({ ...good, acpEndpoint: url }),
    );
});
async function fixture(work: (runtime: any, calls: any[]) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "aether-workbuddy-test-"));
  const path = join(dir, "product.json");
  await writeFile(path, JSON.stringify(product));
  const calls: any[] = [];
  const runtime: any = {
    cwd: dir,
    endpoint: { product: path, version: "5.8.3" },
    stops: 0,
    async stop() {
      this.stops++;
    },
    async request(method: string, params: any, _signal: any, onUpdate: any) {
      calls.push({ method, params });
      if (method === "session/new")
        return {
          sessionId: "owned-session",
          models: { availableModels: [rawModel] },
        };
      if (method === "session/set_config_option")
        return { configOptions: [{ id: "model", currentValue: params.value }] };
      onUpdate?.({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "OK" },
      });
      return { stopReason: "end_turn" };
    },
  };
  try {
    await work(runtime, calls);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
test("WorkBuddy adapter streams text/thought, forwards exact image, deduplicates usage and cleans owned runtime", async () =>
  fixture(async (r, calls) => {
    const base = r.request.bind(r);
    r.request = async (
      method: string,
      params: any,
      signal: any,
      update: any,
    ) => {
      if (method !== "session/prompt")
        return base(method, params, signal, update);
      calls.push({ method, params });
      update({ sessionUpdate: "usage_update", used: 99999, size: 200000 });
      update({
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "visible summary" },
      });
      update({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "答案" },
      });
      for (let i = 0; i < 2; i++)
        update({
          sessionUpdate: "usage_update",
          _meta: {
            "codebuddy.ai/messageId": "m1",
            usage: {
              prompt_tokens: 100,
              completion_tokens: 10,
              total_tokens: 110,
              prompt_tokens_details: { cached_tokens: 0 },
            },
          },
        });
      return { stopReason: "end_turn" };
    };
    const adapter = new WorkBuddyAdapter(async () => r);
    let body = "",
      reason = "";
    const result = await adapter.complete(
      "glm-fixture",
      [{ role: "user", content: "look" }],
      undefined,
      {
        images: [{ base64: "AQID", mimeType: "image/png" }],
        onDelta: (s: string) => (body += s),
        onReasoning: (s: string) => (reason += s),
      },
    );
    assert.equal(body, "答案");
    assert.equal(reason, "visible summary");
    assert.equal(result.usage?.inputTokens, 100);
    assert.equal(result.usage?.cachedInputTokens, 0);
    assert.equal(r.stops, 1);
    assert.deepEqual(calls.at(-1).params.prompt[1], {
      type: "image",
      data: "AQID",
      mimeType: "image/png",
    });
  }));
test("WorkBuddy refuses unavailable model and unconfirmed selection before prompting", async () =>
  fixture(async (r, calls) => {
    const adapter = new WorkBuddyAdapter(async () => r);
    await assert.rejects(
      adapter.complete("other", []),
      (e: any) => e.code === "model_unavailable",
    );
    assert.equal(
      calls.some((c) => c.method === "session/prompt"),
      false,
    );
    assert.equal(r.stops, 1);
    const original = r.request.bind(r);
    r.request = (m: string, ...a: any[]) =>
      m === "session/set_config_option"
        ? Promise.resolve({
            configOptions: [{ id: "model", currentValue: "auto" }],
          })
        : original(m, ...a);
    await assert.rejects(
      adapter.complete("glm-fixture", []),
      (e: any) => e.code === "model_mismatch",
    );
    assert.equal(r.stops, 2);
  }));
test("WorkBuddy partial output failures and cancellation do not replay and always clean up", async () =>
  fixture(async (r, calls) => {
    const original = r.request.bind(r);
    let prompts = 0;
    r.request = async (m: string, p: any, s: any, u: any) => {
      if (m !== "session/prompt") return original(m, p, s, u);
      prompts++;
      u({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "partial" },
      });
      throw new Error("PRIVATE_UPSTREAM_BODY");
    };
    const a = new WorkBuddyAdapter(async () => r);
    await assert.rejects(
      a.complete("glm-fixture", [{ role: "user", content: "test" }]),
      (e: any) =>
        e.code === "workbuddy_unavailable" && !e.message.includes("PRIVATE"),
    );
    assert.equal(prompts, 1);
    assert.equal(r.stops, 1);
    const abort = new AbortController();
    abort.abort(new Error("cancelled"));
    await assert.rejects(
      a.complete("glm-fixture", [], abort.signal),
      /cancelled/,
    );
    assert.equal(prompts, 1);
  }));
async function transportTest(
  events: (id: number) => any[],
  work: (r: WorkBuddyRuntime) => Promise<void>,
) {
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const b of req) body += b;
    const input = JSON.parse(body);
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const msg of events(input.id)) {
      const buf = Buffer.from("data: " + JSON.stringify(msg) + "\n\n");
      for (let i = 0; i < buf.length; i++) res.write(buf.subarray(i, i + 1));
    }
    res.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const runtime = new WorkBuddyRuntime();
  runtime.base = `http://127.0.0.1:${(server.address() as any).port}`;
  try {
    await work(runtime);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
test("WorkBuddy ACP handles fragmented Unicode and ignores other sessions", async () =>
  transportTest(
    (id) => [
      {
        method: "session/update",
        params: {
          sessionId: "foreign",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "WRONG" },
          },
        },
      },
      {
        method: "session/update",
        params: {
          sessionId: "owned",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "你好🌍" },
          },
        },
      },
      { id, result: { stopReason: "end_turn" } },
    ],
    async (r) => {
      let text = "";
      const result = await r.request(
        "session/prompt",
        { sessionId: "owned" },
        undefined,
        (u) => (text += u.content.text),
      );
      assert.equal(text, "你好🌍");
      assert.equal(result.stopReason, "end_turn");
    },
  ));
test("WorkBuddy ACP blocks native tools and permission requests", async () => {
  for (const event of [
    { method: "session/request_permission", id: 20, params: {} },
    {
      method: "session/update",
      params: { sessionId: "owned", update: { sessionUpdate: "tool_call" } },
    },
  ])
    await transportTest(
      () => [event],
      (r) =>
        assert.rejects(
          r.request("session/prompt", { sessionId: "owned" }),
          (e: any) => e.code === "workbuddy_native_tool_blocked",
        ),
    );
});
test("WorkBuddy ACP truncated stream is an explicit non-retryable error", async () =>
  transportTest(
    () => [],
    (r) =>
      assert.rejects(
        r.request("session/prompt", { sessionId: "owned" }),
        (e: any) =>
          e.code === "workbuddy_stream_incomplete" && e.retryable === false,
      ),
  ));
test("WorkBuddy client-tool roundtrip is validated by the existing gateway ledger", async () =>
  fixture(async (r) => {
    let round = 0;
    const original = r.request.bind(r);
    r.request = async (m: string, p: any, s: any, u: any) => {
      if (m !== "session/prompt") return original(m, p, s, u);
      round++;
      const text = p.prompt[0].text;
      const open = text.match(/<gateway_result_[a-f0-9]+>/)?.[0];
      const out =
        round === 1
          ? {
              text: "",
              calls: [{ name: "lookup", arguments: { key: "fixture" } }],
            }
          : { text: "verified result", calls: [] };
      const content = open + JSON.stringify(out) + open?.replace("<", "</");
      u({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: content },
      });
      return { stopReason: "end_turn" };
    };
    const key = "owned-workbuddy-test-key-".repeat(2);
    const server = createGateway(
      {
        port: 18870,
        experimentalToolProtocol: true,
        aliases: {
          buddy: {
            enabled: true,
            adapter: "workbuddy-client",
            model: "glm-fixture",
            capabilities: { tools: true, reasoning: true },
          },
        },
      },
      key,
      { adapters: { "workbuddy-client": new WorkBuddyAdapter(async () => r) } },
    );
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const base = `http://127.0.0.1:${(server.address() as any).port}`;
    const tool = {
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
    const messages: any[] = [{ role: "user", content: "lookup fixture" }];
    const post = () =>
      fetch(base + "/v1/chat/completions", {
        method: "POST",
        headers: {
          authorization: "Bearer " + key,
          "content-type": "application/json",
        },
        body: JSON.stringify({ model: "buddy", messages, tools: [tool] }),
      });
    try {
      let res = await post();
      assert.equal(res.status, 200);
      const first = await res.json();
      const message = first.choices[0].message;
      assert.equal(message.tool_calls[0].function.name, "lookup");
      messages.push(message, {
        role: "tool",
        tool_call_id: message.tool_calls[0].id,
        content: "verified fixture",
      });
      res = await post();
      assert.equal(res.status, 200);
      const second = await res.json();
      assert.equal(second.choices[0].message.content, "verified result");
      assert.equal(round, 2);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }));

// A timed-out startup cannot be declared cleaned solely because no PID was returned.
test("WorkBuddy uncertain startup cleanup fails closed when official sidecar cannot confirm it", async () => {
  const r: any = new WorkBuddyRuntime();
  let kills = 0;
  r.sidecar = {
    async request(method: string) {
      assert.equal(method, "session.kill");
      kills++;
      throw new Error("private transport failure");
    },
    close() {},
  };
  await assert.rejects(
    r.stop(),
    (e: any) =>
      e.code === "workbuddy_cleanup_failed" &&
      !e.message.includes("private transport"),
  );
  assert.equal(kills, 1);
});

test("WorkBuddy requires the current desktop product export and never treats bundled fallback as account catalogue", () => {
  const live = {
    productName: "WorkBuddy",
    genieVersion: "5.8.3",
    models: [{ id: "glm-5.4", maxOutputTokens: 32768 }],
    agents: [{ name: "cli", models: ["glm-5.4"] }],
  };
  validateWorkBuddyProduct(live, "5.8.3");
  assert.throws(() =>
    validateWorkBuddyProduct({ ...live, genieVersion: "5.7.6" }, "5.8.3"),
  );
  assert.throws(() =>
    validateWorkBuddyProduct({ ...live, agents: [] }, "5.8.3"),
  );
  assert.throws(
    () =>
      workBuddyCatalog(
        { models: { availableModels: [{ modelId: "glm-5.1" }] } },
        live,
        "5.8.3",
      ),
    (e: any) => e.code === "workbuddy_catalog_mismatch",
  );
  const current = workBuddyCatalog(
    {
      models: {
        availableModels: [
          {
            modelId: "glm-5.4",
            name: "GLM-5.4",
            _meta: { maxInputTokens: 1000000 },
          },
        ],
      },
    },
    live,
    "5.8.3",
  );
  assert.equal(current[0].id, "glm-5.4");
  assert.deepEqual(current[0].limits.limit, {
    context: 1000000,
    output: 32768,
  });
});

test("WorkBuddy cold discovery identifies the real same-user app, including staged updates, without choosing a helper or another user", () => {
  const app = "/Applications/.WorkBuddy.app.installing.5.8.3.41334564/Contents";
  const rows = `501 100 1 ${app}/MacOS/Electron\n501 101 100 ${app}/MacOS/Electron\n501 102 101 ${app}/MacOS/Electron\n502 200 1 /Applications/WorkBuddy.app/Contents/MacOS/Electron\n501 300 1 /tmp/WorkBuddy.app/Contents/MacOS/Electron`;
  assert.deepEqual(workBuddyDesktopProcess(rows, 501), {
    pid: 100,
    parent: 1,
    app,
  });
  assert.equal(
    workBuddyDesktopProcess(
      rows + "\n501 301 1 /Applications/WorkBuddy.app/Contents/MacOS/Electron",
      501,
    ),
    null,
  );
  assert.equal(workBuddyDesktopProcess(rows, 999), null);
});
test("WorkBuddy cold catalog comes only from the current desktop CLI model declarations, never a successful authentication probe", () => {
  const desktop = {
    productName: "WorkBuddy",
    genieVersion: "5.8.3",
    models: [
      {
        id: "glm-fixture",
        name: "GLM",
        maxInputTokens: 1000000,
        maxOutputTokens: 32768,
        supportsImages: true,
        supportsReasoning: true,
      },
      { id: "auto" },
      { id: "fast-model" },
      { id: "custom-local:proxy" },
      { id: "other-agent" },
    ],
    agents: [
      {
        name: "cli",
        models: ["glm-fixture", "auto", "fast-model", "custom-local:proxy"],
      },
    ],
  };
  const models = workBuddyDesktopCatalog(desktop, "5.8.3");
  assert.deepEqual(
    models.map((m: any) => m.id),
    ["glm-fixture"],
  );
  assert.equal(models[0].catalogSource, "desktop_export");
  assert.equal(models[0].verification, "declared");
  assert.match(models[0].limits.runtimeSource, /runtime not yet connected/);
  assert.deepEqual(models[0].limits.limit, { context: 1000000, output: 32768 });
  assert.throws(() => workBuddyDesktopCatalog(desktop, "5.9.0"));
});
test("WorkBuddy merges simultaneous cold catalog reads, and never hides corrupt or incompatible runtimes behind a desktop fallback", async () => {
  let opens = 0,
    reads = 0;
  let error = new BackendError(
    "workbuddy_runtime_dormant",
    "waiting",
    "workbuddy_runtime_dormant",
  );
  const client = new WorkBuddyClient({
    open: async () => {
      opens++;
      throw error;
    },
    desktop: async () => ({ version: "5.8.3", product: "fixture" }) as any,
    product: async () => {
      reads++;
      return {
        productName: "WorkBuddy",
        genieVersion: "5.8.3",
        models: [{ id: "glm-fixture" }],
        agents: [{ name: "cli", models: ["glm-fixture"] }],
      };
    },
  });
  const result = await Promise.all(
    Array.from({ length: 12 }, () => client.models(true)),
  );
  assert.equal(opens, 1);
  assert.equal(reads, 1);
  assert.ok(
    result.every((models) => models[0].catalogSource === "desktop_export"),
  );
  error = new BackendError(
    "workbuddy_unavailable",
    "corrupt endpoint",
    "workbuddy_runtime_unavailable",
  );
  await assert.rejects(client.models(true), (e: any) => e === error);
  assert.equal(reads, 1);
});

test("WorkBuddy admin can preview declarations after init failure without marking runtime ready", async () => {
  const error = new BackendError(
    "workbuddy_initialization_failed",
    "failed",
    "workbuddy_init_signature",
  );
  const client = new WorkBuddyClient({
    open: async () => {
      throw error;
    },
    desktop: async () => ({ version: "5.12.3" }) as any,
    product: async () => ({
      productName: "WorkBuddy",
      genieVersion: "5.12.3",
      models: [{ id: "glm-5.4" }],
      agents: [{ name: "cli", models: ["glm-5.4"] }],
    }),
  });
  const [item] = await client.adminModels();
  assert.equal(item.catalogSource, "desktop_export");
  assert.equal(item.runtimeReason, "workbuddy_init_signature");
  await assert.rejects(client.models(), (e) => e === error);
});

test("failed WorkBuddy manual refresh invalidates earlier ACP model limits and never serves a stale runtime", async () => {
  let opens = 0;
  const client = new WorkBuddyClient({
    open: async () => {
      opens++;
      throw new BackendError(
        "workbuddy_initialization_failed",
        "fixture",
        "workbuddy_init_wait_ready",
      );
    },
    desktop: async () => ({ version: "5.12.3" }) as any,
    product: async () => ({
      productName: "WorkBuddy",
      genieVersion: "5.12.3",
      models: [{ id: "preview" }],
      agents: [{ name: "cli", models: ["preview"] }],
    }),
  });
  Object.assign(client, {
    until: Date.now() + 60000,
    catalog: [{ id: "cached", limits: { context: 10 } }],
  });
  assert.equal((await client.adminModels())[0].id, "cached");
  assert.equal(opens, 0);
  assert.equal(
    (await client.adminModels(true))[0].runtimeReason,
    "workbuddy_init_wait_ready",
  );
  assert.equal(client.modelLimits("cached"), null);
  await assert.rejects(client.models(), {
    code: "workbuddy_initialization_failed",
  });
  assert.equal(opens, 2);
});

test("WorkBuddy intl cold-start session/new timeout restarts once and recovers catalog", async () => {
  let opens = 0;
  const stops: number[] = [];
  const timeouts: Array<number | undefined> = [];
  const client = new WorkBuddyClient({
    open: async () => {
      const idx = ++opens;
      return {
        region: "intl",
        cwd: "/tmp/intl-test",
        endpoint: { version: "2.191.1", product: "" },
        request: async (
          _method: string,
          _params: any,
          _signal?: AbortSignal,
          _onUpdate?: any,
          timeoutMs?: number,
        ) => {
          timeouts.push(timeoutMs);
          if (idx === 1) {
            throw new BackendError(
              "upstream_timeout",
              "WorkBuddy 协议请求超时，未自动重发。",
              "workbuddy_rpc_timeout",
            );
          }
          return {
            sessionId: "s-2",
            models: {
              availableModels: [
                { modelId: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" },
              ],
            },
          };
        },
        stop: async () => {
          stops.push(idx);
        },
      } as any;
    },
    desktop: async () => ({ version: "2.191.1" }) as any,
    product: async () => ({}) as any,
  });
  const models = await client.models(true);
  assert.equal(opens, 2);
  assert.deepEqual(timeouts, [8000, undefined]);
  assert.deepEqual(stops, [1, 2]);
  assert.equal(models.length, 1);
  assert.equal(models[0].id, "deepseek-v4.1-flash");
});

test("WorkBuddy reused turns omit repeated tool definitions and auto-recover from stale session rejection", async () => {
  let sessionSeq = 0;
  const promptCalls: Array<{ sessionId: string; text: string }> = [];
  let failFirstReuse = true;
  const runtime = {
    region: "cn",
    cwd: "/tmp/wb-reuse-test",
    endpoint: { version: "2.191.1", product: "" },
    request: async (method: string, params: any, _signal?: AbortSignal, onUpdate?: any) => {
      if (method === "session/new") {
        const sid = `wb-s-${++sessionSeq}`;
        return {
          sessionId: sid,
          models: {
            availableModels: [
              { modelId: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" },
            ],
          },
        };
      }
      if (method === "session/set_config_option") {
        return {
          configOptions: [{ id: "model", currentValue: params.value }],
        };
      }
      if (method === "session/prompt") {
        const text = params.prompt?.[0]?.text ?? "";
        promptCalls.push({ sessionId: params.sessionId, text });
        if (params.sessionId === "wb-s-1" && promptCalls.length === 2 && failFirstReuse) {
          failFirstReuse = false;
          throw new BackendError(
            "workbuddy_turn_failed",
            "WorkBuddy 会话已失效或正忙。",
            "workbuddy_session_invalid",
          );
        }
        onUpdate?.({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `reply-${promptCalls.length}` },
        });
        return { stopReason: "end_turn" };
      }
      return {};
    },
    stop: async () => {},
  } as any;

  const adapter = new WorkBuddyAdapter(async () => runtime, {
    reuseSessions: true,
    region: "cn",
  });
  const proto = {
    prefixInstruction: "UNIQUE_LARGE_TOOL_DEFINITIONS_PAYLOAD",
    instruction: "RETURN_ENVELOPE",
    resultOpen: "<gateway_result_11111111>",
    contextOpen: "<gateway_context_11111111>",
  };

  // Turn 1: fresh session includes full tool definitions
  const r1 = await adapter.complete(
    "deepseek-v4.1-flash",
    [
      { role: "system", content: "prefix" },
      { role: "user", content: "turn-1" },
      { role: "system", content: "suffix" },
    ],
    undefined,
    { execution: { taskId: "task-reuse-1" }, responseProtocol: proto },
  );
  assert.equal(r1.content, "reply-1");
  assert.equal(sessionSeq, 1);
  assert.ok(promptCalls[0].text.includes("UNIQUE_LARGE_TOOL_DEFINITIONS_PAYLOAD"));

  // Turn 2: reuses wb-s-1 without repeating tool definitions -> gets stale session error
  // -> automatically creates wb-s-2 with full history & full tool definitions and succeeds
  const r2 = await adapter.complete(
    "deepseek-v4.1-flash",
    [
      { role: "system", content: "prefix" },
      { role: "user", content: "turn-1" },
      { role: "assistant", content: "reply-1" },
      { role: "user", content: "turn-2" },
      { role: "system", content: "suffix" },
    ],
    undefined,
    { execution: { taskId: "task-reuse-1" }, responseProtocol: proto },
  );
  assert.equal(r2.content, "reply-3");
  assert.equal(sessionSeq, 2);
  assert.equal(promptCalls.length, 3);
  // Attempt on reused wb-s-1 omitted repeated tool definitions
  assert.equal(promptCalls[1].sessionId, "wb-s-1");
  assert.ok(!promptCalls[1].text.includes("UNIQUE_LARGE_TOOL_DEFINITIONS_PAYLOAD"));
  // Fallback fresh session wb-s-2 included full tool definitions + full history
  assert.equal(promptCalls[2].sessionId, "wb-s-2");
  assert.ok(promptCalls[2].text.includes("UNIQUE_LARGE_TOOL_DEFINITIONS_PAYLOAD"));
  assert.ok(promptCalls[2].text.includes("turn-1"));
  assert.ok(promptCalls[2].text.includes("turn-2"));

  // Turn 3: reuses wb-s-2 cleanly without repeating tool definitions
  const r3 = await adapter.complete(
    "deepseek-v4.1-flash",
    [
      { role: "system", content: "prefix" },
      { role: "user", content: "turn-1" },
      { role: "assistant", content: "reply-1" },
      { role: "user", content: "turn-2" },
      { role: "assistant", content: "reply-3" },
      { role: "user", content: "turn-3" },
      { role: "system", content: "suffix" },
    ],
    undefined,
    { execution: { taskId: "task-reuse-1" }, responseProtocol: proto },
  );
  assert.equal(r3.content, "reply-4");
  assert.equal(sessionSeq, 2);
  assert.equal(promptCalls[3].sessionId, "wb-s-2");
  assert.ok(!promptCalls[3].text.includes("UNIQUE_LARGE_TOOL_DEFINITIONS_PAYLOAD"));
  assert.ok(!promptCalls[3].text.includes("turn-1"));
  assert.ok(promptCalls[3].text.includes("turn-3"));
});
