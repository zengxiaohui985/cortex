import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { locateClients } from "../packages/core/locator.ts";
import { validateConfig } from "../packages/core/config.ts";
import { OpenAICompatibleAdapter } from "../packages/backend-adapters/openai-compatible.ts";
import { isFailoverEligibleError } from "../packages/core/routing-pool.ts";
import { rotateLogFile } from "../apps/gateway/main.ts";

test("locateClients prioritizes override > env > auto without bundled runtimes and marks unsupported desktop platforms", () => {
  const fakeFiles = new Set([
    "/custom/codex",
    "/env/traecli",
    "/root/data/runtimes/qoder-cli",
    "/root/data/runtimes/qoder-cli/1.0/qodercli",
    "/usr/local/bin/codex",
  ]);
  const exists = (p: string) => fakeFiles.has(p);
  const readdir = (p: string) => (p.endsWith("qoder-cli") ? ["1.0"] : []);

  const linuxResults = locateClients(
    { "codex-client": { path: "/custom/codex" } },
    {
      platform: "linux",
      env: { CORTEX_TRAE_CLI: "/env/traecli", PATH: "/usr/local/bin" },
      rootDir: "/root",
      exists,
      readdir,
    },
  );
  const byId = Object.fromEntries(linuxResults.map((r) => [r.id, r]));

  assert.equal(byId["codex-client"].found, true);
  assert.equal(byId["codex-client"].source, "override");
  assert.equal(byId["codex-client"].path, "/custom/codex");

  assert.equal(byId["trae-client"].found, true);
  assert.equal(byId["trae-client"].source, "env");
  assert.equal(byId["trae-client"].path, "/env/traecli");

  assert.equal(byId["qoder-client"].found, false);
  assert.equal(byId["qoder-client"].source, "unsupported_platform");
  assert.equal(byId["qoder-client"].path, null);

  assert.equal(byId["antigravity-client"].found, false);
  assert.equal(byId["antigravity-client"].source, "not_found");
  assert.equal(byId["workbuddy-client"].found, false);
  assert.equal(byId["workbuddy-client"].source, "not_found");
  assert.equal(byId["phanthy-client"].source, "unsupported_platform");
});

test("validateConfig accepts clients, providers, and openai:<id> routes while rejecting plaintext apiKey", () => {
  const valid = validateConfig({
    port: 18870,
    clients: { "codex-client": { path: "/usr/local/bin/codex" } },
    providers: {
      deepseek: {
        name: "DeepSeek 官方",
        baseUrl: "https://api.deepseek.com/v1",
        enabled: true,
        apiKeyEnv: "CORTEX_PROVIDER_DEEPSEEK_KEY",
        defaultModel: "deepseek-chat",
      },
    },
    aliases: {
      "ds-direct": {
        adapter: "openai:deepseek",
        model: "deepseek-chat",
        enabled: true,
      },
      "smart-pool": {
        adapter: "codex-client",
        model: "gpt-5.4",
        enabled: true,
        fallbackEnabled: true,
          routingStrategy: "smart",
        stages: [
          {
            adapter: "codex-client",
            model: "gpt-5.4",
          },
          {
            adapter: "openai:deepseek",
            model: "deepseek-chat",
          },
        ],
      },
    },
  });
  assert.equal(valid.aliases["ds-direct"].adapter, "openai:deepseek");
  assert.equal(
    valid.aliases["smart-pool"].stages[1].adapter,
    "openai:deepseek",
  );

  assert.throws(
    () =>
      validateConfig({
        port: 18870,
        providers: {
          bad: {
            name: "Bad",
            baseUrl: "https://example.com/v1",
            enabled: true,
            apiKey: "sk-secret-should-fail",
          },
        },
        aliases: {},
      }),
    /Plaintext apiKey/,
  );

  assert.throws(
    () =>
      validateConfig({
        port: 18870,
        providers: {},
        aliases: {
          orphan: { adapter: "openai:missing", model: "m", enabled: true },
        },
      }),
    /Invalid model alias or backend/,
  );
});

test("OpenAICompatibleAdapter streams text, reasoning, tool_calls, cached usage, and maps 429 to failover", async () => {
  const sseChunks = [
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: "思考中" } }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "你好，" } }] })}\n\n`,
    `data: ${JSON.stringify({
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              {
                index: 0,
                id: "call_1",
                type: "function",
                function: { name: "get_time", arguments: '{"tz":' },
              },
            ],
          },
        },
      ],
    })}\n\n`,
    `data: ${JSON.stringify({
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [{ index: 0, function: { arguments: '"UTC"}' } }],
          },
          finish_reason: "tool_calls",
        },
      ],
      usage: {
        prompt_tokens: 1000,
        completion_tokens: 50,
        total_tokens: 1050,
        prompt_tokens_details: { cached_tokens: 800 },
      },
    })}\n\n`,
    "data: [DONE]\n\n",
  ];

  const encoder = new TextEncoder();
  const fetchImpl: typeof fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/models")) {
      return new Response(
        JSON.stringify({
          data: [{ id: "deepseek-chat" }, { id: "deepseek-reasoner" }],
        }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      );
    }
    const stream = new ReadableStream({
      start(controller) {
        for (const chunk of sseChunks)
          controller.enqueue(encoder.encode(chunk));
        controller.close();
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  };

  const adapter = new OpenAICompatibleAdapter({
    id: "deepseek",
    provider: {
      name: "DeepSeek",
      baseUrl: "https://api.deepseek.com/v1/",
      enabled: true,
      defaultModel: "deepseek-chat",
    },
    fetchImpl,
  });

  const models = await adapter.listModels();
  assert.deepEqual(
    models.map((m) => m.id),
    ["deepseek-chat", "deepseek-reasoner"],
  );

  const deltas: string[] = [];
  const reasons: string[] = [];
  const result = await adapter.complete("deepseek-chat", [], undefined, {
    nativeChat: { messages: [{ role: "user", content: "hi" }] },
    onDelta: (d: string) => deltas.push(d),
    onReasoning: (r: string) => reasons.push(r),
  });

  assert.equal(result.content, "你好，");
  assert.equal(result.reasoning, "思考中");
  assert.deepEqual(deltas, ["你好，"]);
  assert.deepEqual(reasons, ["思考中"]);
  assert.equal(result.nativeToolCalls.length, 1);
  assert.equal(result.nativeToolCalls[0].function.name, "get_time");
  assert.equal(result.nativeToolCalls[0].function.arguments, '{"tz":"UTC"}');
  assert.equal(result.usage?.cachedInputTokens, 800);

  // 429 maps to rate_limited and is eligible for RoutingPool failover
  const rateLimitedAdapter = new OpenAICompatibleAdapter({
    id: "deepseek",
    provider: {
      name: "DeepSeek",
      baseUrl: "https://api.deepseek.com/v1",
      enabled: true,
    },
    fetchImpl: async () =>
      new Response(
        JSON.stringify({ error: { message: "Too many requests" } }),
        {
          status: 429,
          headers: { "content-type": "application/json" },
        },
      ),
  });
  await assert.rejects(
    () =>
      rateLimitedAdapter.complete("deepseek-chat", [], undefined, {
        nativeChat: { messages: [{ role: "user", content: "hi" }] },
      }),
    (err: any) => {
      assert.equal(err.code, "rate_limited");
      assert.equal(isFailoverEligibleError(err).eligible, true);
      return true;
    },
  );
});

test("rotateLogFile rotates oversized logs and preserves backup chain", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cortex-logrot-"));
  const logPath = join(dir, "service.log");
  try {
    await writeFile(logPath, "x".repeat(2048), "utf8");
    const rotated1 = await rotateLogFile(logPath, 1024, 3);
    assert.equal(rotated1, true);
    assert.equal((await readFile(`${logPath}.1`, "utf8")).length, 2048);
    await assert.rejects(() => stat(logPath));

    await writeFile(logPath, "small", "utf8");
    const rotated2 = await rotateLogFile(logPath, 1024, 3);
    assert.equal(rotated2, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("all client discovery ignores project runtime copies and never provisions software", () => {
  const files = new Set([
    "/root/data/runtimes/trae-cli/0.218.0/traecli",
    "/root/data/runtimes/qoder-cli/1.0/qodercli",
    "/root/data/runtimes/minimax-code/0.8.2/node_modules/@minimax-ai/code/cli.js",
  ]);
  for (const platform of ["darwin", "linux", "win32"] as const) {
    const clients = locateClients(
      {},
      {
        platform,
        env: { PATH: "/empty", HOME: "/user" },
        rootDir: "/root",
        exists: (p) => files.has(p),
        readdir: () => {
          throw Error("No runtime directory scanning");
        },
      },
    );
    assert.ok(clients.every((c) => !c.found));
    assert.ok(
      clients.every(
        (c) => c.source === "not_found" || c.source === "unsupported_platform",
      ),
    );
  }
});
test("TRAE discovers only the user's CLI and Qoder discovers the installed desktop", () => {
  const paths = new Set(["/user/bin/traecli", "/Applications/Qoder.app"]);
  const clients = locateClients(
    {},
    {
      platform: "darwin",
      env: { PATH: "/user/bin" },
      exists: (p) => paths.has(p),
    },
  );
  assert.equal(
    clients.find((c) => c.id === "trae-client")?.path,
    "/user/bin/traecli",
  );
  assert.equal(
    clients.find((c) => c.id === "qoder-client")?.path,
    "/Applications/Qoder.app",
  );
  assert.equal(
    clients.find((c) => c.id === "qoder-client")?.envVar,
    "GATEWAY_QODER_APP",
  );
});
