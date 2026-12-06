import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import {
  normalizeUsage,
  antigravityTokenUsage,
  antigravityModelUsage,
  codexTokenUsage,
} from "../packages/core/usage.ts";
import {
  CodexAdapter,
  type CodexRpc,
} from "../packages/backend-adapters/codex.ts";
import { createGateway } from "../apps/gateway/main.ts";
import { RequestStore } from "../packages/core/store.ts";
import { KeyRegistry } from "../packages/core/key-registry.ts";
import { InferenceKeys } from "../packages/core/keys.ts";
import { BackendError } from "../packages/backend-adapters/error.ts";
const measured = {
  inputTokens: 100,
  outputTokens: 30,
  totalTokens: 130,
  cachedInputTokens: 20,
  cacheWriteInputTokens: 0,
  reasoningOutputTokens: 10,
};
test("usage accepts measured counters, never invents zeros and excludes arbitrary fields", () => {
  assert.equal(normalizeUsage(null), null);
  assert.equal(normalizeUsage({ inputTokens: 100 }), null);
  assert.equal(normalizeUsage({ ...measured, totalTokens: 140 }), null);
  assert.equal(normalizeUsage({ inputTokens: -1, outputTokens: 1 }), null);
  assert.equal(normalizeUsage({ inputTokens: NaN, outputTokens: 1 }), null);
  const u = normalizeUsage({
    inputTokens: "100",
    outputTokens: "30",
    secret: "DO_NOT_SAVE",
  })!;
  assert.equal(u.totalTokens, 130);
  assert.equal(u.cachedInputTokens, undefined);
  assert.ok(!JSON.stringify(u).includes("DO_NOT_SAVE"));
  assert.equal(
    normalizeUsage({ inputTokens: 0, outputTokens: 0 })?.totalTokens,
    0,
  );
  const invalidDetail = normalizeUsage({
    ...measured,
    reasoningOutputTokens: 31,
  })!;
  assert.equal(invalidDetail.reasoningOutputTokens, undefined);
  assert.equal(invalidDetail.outputTokens, 30);
});
test("Antigravity counts each planner response once, including thinking in output", () => {
  const one = {
    type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
    metadata: {
      modelUsage: {
        inputTokens: "14453",
        outputTokens: "208",
        thinkingOutputTokens: "203",
        responseOutputTokens: "5",
      },
    },
    plannerResponse: { response: "READY" },
  };
  const u = antigravityTokenUsage([one])!;
  assert.equal(u.totalTokens, 14661);
  assert.equal(u.reasoningOutputTokens, 203);
  assert.equal(u.outputTokens, 208);
  assert.equal(u.cachedInputTokens, 0);
  assert.equal(u.cacheWriteInputTokens, 0);
  assert.equal(
    antigravityTokenUsage([one])!.totalTokens,
    14661,
    "Polling snapshots must replace counters, not accumulate",
  );
  const all = antigravityTokenUsage([one, one])!;
  assert.equal(all.totalTokens, 29322);
  assert.equal(
    antigravityTokenUsage([
      one,
      { plannerResponse: { response: "incomplete" } },
    ]),
    null,
  );
  assert.equal(antigravityTokenUsage([]), null);
});
test("Codex uses fresh-thread cumulative usage and ignores unrelated threads", () => {
  const event = {
    method: "thread/tokenUsage/updated",
    params: {
      threadId: "owned",
      tokenUsage: {
        total: measured,
        last: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      },
    },
  };
  assert.equal(codexTokenUsage(event, "owned")?.totalTokens, 130);
  assert.equal(codexTokenUsage(event, "other"), null);
});
test("Codex adapter requests expanded context per thread and returns the latest usage snapshot without double counting", async () => {
  const events: any[] = [];
  let threadConfig: any;
  const contextStats: any[] = [];
  const rpc: any = {
    onEvent: () => {},
    initialize: async () => {},
    close: () => {},
    request: async (method: string, params: any) => {
      if (method === "thread/start") {
        threadConfig = params.config;
        return { thread: { id: "owned" }, model: "gpt-6-astra" };
      }
      if (method === "turn/start")
        queueMicrotask(() => {
          for (const threadId of ["owned", "owned", "foreign"])
            rpc.onEvent({
              method: "thread/tokenUsage/updated",
              params: {
                threadId,
                tokenUsage: {
                  modelContextWindow: 828400,
                  total:
                    threadId === "owned"
                      ? measured
                      : {
                          inputTokens: 999,
                          outputTokens: 1,
                          totalTokens: 1000,
                        },
                },
              },
            });
          rpc.onEvent({
            method: "item/agentMessage/delta",
            params: { threadId: "owned", delta: "READY" },
          });
          rpc.onEvent({
            method: "turn/completed",
            params: { threadId: "owned", turn: { status: "completed" } },
          });
        });
      return {};
    },
  };
  const out = await new CodexAdapter(() => rpc as CodexRpc).complete(
    "gpt-6-astra",
    [{ role: "user", content: "fixture" }],
    undefined,
    {
      onUsage: (u: any) => events.push(u),
      onInputStats: (stats: any) => contextStats.push(stats),
    },
  );
  assert.equal(out.content, "READY");
  assert.equal(threadConfig.model_context_window, 1050000);
  assert.equal(threadConfig.model_auto_compact_token_limit, 828400);
  assert.equal(
    contextStats.filter((stats) => stats.model_context_window === 828400)
      .length,
    2,
    "Foreign thread windows must not enter diagnostics",
  );
  assert.equal(out.usage.totalTokens, 130);
  assert.equal(events.length, 2);
});
test("JSON and SSE expose final usage, persistence and per-key totals preserve unknowns", async () => {
  const store = new RequestStore(),
    key = "owned-usage-fixture-key-".repeat(2);
  let mode = "measured";
  const registry = new KeyRegistry(new InferenceKeys(key), store.db);
  const server = createGateway(
    {
      port: 18870,
      aliases: {
        public: { enabled: true, adapter: "codex-client", model: "fixture" },
      },
    },
    key,
    {
      store,
      keyRegistry: registry,
      adapters: {
        "codex-client": {
          async complete(_m: any, _messages: any[], _s: any, options: any) {
            if (mode === "partial") {
              options.onUsage(measured);
              throw new BackendError("upstream_timeout", "fixture timeout");
            }
            return {
              content: "READY",
              usage: mode === "measured" ? measured : null,
            };
          },
        },
      },
    },
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${(server.address() as any).port}/v1/chat/completions`;
  const post = (extra: any = {}) =>
    fetch(url, {
      method: "POST",
      headers: {
        authorization: "Bearer " + key,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: "public",
        messages: [{ role: "user", content: "PRIVATE_PROMPT" }],
        ...extra,
      }),
    });
  try {
    let r = await post();
    const json = await r.json();
    assert.equal(json.usage.prompt_tokens, 100);
    assert.equal(json.usage.total_tokens, 130);
    assert.equal(json.usage.completion_tokens_details.reasoning_tokens, 10);
    r = await post({ stream: true, stream_options: { include_usage: true } });
    const chunks = (await r.text())
      .split("\n")
      .filter((l) => l.startsWith("data: {"))
      .map((l) => JSON.parse(l.slice(6)));
    const last = chunks.at(-1);
    assert.deepEqual(last.choices, []);
    assert.equal(last.usage.total_tokens, 130);
    assert.equal(chunks.filter((c) => c.usage).length, 1);
    mode = "unknown";
    const unknown = await (await post()).json();
    assert.equal(unknown.usage, null);
    assert.equal(unknown.gateway_usage_status, "unavailable");
    mode = "partial";
    assert.equal((await post()).status, 422);
    const rows = store.recent();
    assert.equal(rows.filter((r) => r.usage_status === "partial").length, 1);
    assert.equal(
      rows.filter((r) => r.usage_status === "unavailable").length,
      1,
    );
    assert.ok(!JSON.stringify(rows).includes("PRIVATE_PROMPT"));
    const stats = store.stats();
    assert.equal(stats.total_tokens, 390);
    assert.equal(stats.cached_input_tokens, 60);
    assert.equal(stats.usage_reported_requests, 2);
    assert.equal(stats.usage_partial_requests, 1);
    assert.equal(stats.usage_missing_requests, 1);
    const current = registry.list()[0];
    assert.equal(current.tokens.total, 390);
    assert.equal(current.tokens.missingRequests, 1);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    store.close();
  }
});

test("cache aggregation pairs each known cache counter with its own input, including zero hits", () => {
  const store = new RequestStore();
  const samples = [
    ["a", 100, 20],
    ["a", 300, 180],
    ["a", 1000, undefined],
    ["b", 9000, undefined],
    ["c", 50, 0],
    ["d", 0, 0],
  ] as const;
  try {
    samples.forEach(([alias, input, cached], i) =>
      store.record({
        id: "cache-" + i,
        alias,
        backend: "codex-client",
        model: alias,
        status: "succeeded",
        durationMs: 1,
        usage: {
          inputTokens: input,
          outputTokens: 10,
          totalTokens: input + 10,
          ...(cached === undefined ? {} : { cachedInputTokens: cached }),
        },
        usageStatus: "reported",
      }),
    );
    const stats = store.stats() as any;
    assert.equal(stats.cached_input_tokens, 200);
    assert.equal(stats.cache_observed_input_tokens, 450);
    assert.equal(stats.input_tokens, 10450);
    const byAlias = Object.fromEntries(
      stats.usageByModel.map((r: any) => [r.alias, r]),
    );
    assert.equal(byAlias.a.cached_input_tokens, 200);
    assert.equal(byAlias.a.cache_observed_input_tokens, 400);
    assert.equal(byAlias.a.input_tokens, 1400);
    assert.equal(byAlias.b.cached_input_tokens, null);
    assert.equal(byAlias.b.cache_observed_input_tokens, null);
    assert.equal(byAlias.c.cached_input_tokens, 0);
    assert.equal(byAlias.c.cache_observed_input_tokens, 50);
    assert.equal(byAlias.d.cache_observed_input_tokens, 0);
    assert.equal(
      stats.total_tokens,
      10510,
      "Cache must not be counted again in totals",
    );
  } finally {
    store.close();
  }
});

test("Antigravity native cached read and write counters contribute to total input once", () => {
  const u = antigravityModelUsage({
    inputTokens: 5020,
    outputTokens: 33,
    thinkingOutputTokens: 31,
    responseOutputTokens: 2,
    cacheReadTokens: 12779,
  })!;
  assert.deepEqual(u, {
    inputTokens: 17799,
    outputTokens: 33,
    totalTokens: 17832,
    source: "antigravity-client",
    cachedInputTokens: 12779,
    cacheWriteInputTokens: 0,
    reasoningOutputTokens: 31,
  });
  const written = antigravityModelUsage({
    inputTokens: "100",
    outputTokens: "20",
    cacheReadTokens: "200",
    cacheWriteTokens: "300",
  })!;
  assert.equal(written.inputTokens, 600);
  assert.equal(written.totalTokens, 620);
  assert.equal(written.cachedInputTokens, 200);
  assert.equal(written.cacheWriteInputTokens, 300);
});
test("Antigravity proto3 omitted zero fields support full-cache and zero-hit requests without inventing absent usage", () => {
  assert.equal(antigravityModelUsage(undefined), null);
  assert.equal(antigravityModelUsage({}), null);
  assert.equal(antigravityModelUsage({ model: 1 }), null);
  const allCached = antigravityModelUsage({
    cacheReadTokens: 2048,
    outputTokens: 5,
  })!;
  assert.equal(allCached.inputTokens, 2048);
  assert.equal(allCached.cachedInputTokens, 2048);
  const cold = antigravityModelUsage({ inputTokens: 2048, outputTokens: 5 })!;
  assert.equal(cold.cachedInputTokens, 0);
  assert.equal(cold.inputTokens, 2048);
  for (const raw of [
    { inputTokens: 10, outputTokens: 2, cacheReadTokens: -1 },
    { inputTokens: 10, outputTokens: 2, cacheReadTokens: "bad" },
    { inputTokens: 10, outputTokens: 2, cacheWriteTokens: null },
    {
      inputTokens: Number.MAX_SAFE_INTEGER,
      outputTokens: 1,
      cacheReadTokens: 1,
    },
  ])
    assert.equal(antigravityModelUsage(raw), null);
});
test("Antigravity cache snapshots and generator/retry duplicates are not added to planner usage", () => {
  const raw = { inputTokens: 10, outputTokens: 2, cacheReadTokens: 90 };
  const step = {
    type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
    metadata: { modelUsage: raw },
    plannerResponse: { response: "READY" },
  };
  const trajectory = {
    steps: [step],
    generatorMetadata: [
      { chatModel: { usage: raw, retryInfos: [{ usage: raw }] } },
    ],
  };
  const first = antigravityTokenUsage(trajectory.steps)!;
  assert.equal(first.inputTokens, 100);
  assert.equal(first.cachedInputTokens, 90);
  assert.equal(first.totalTokens, 102);
  assert.deepEqual(antigravityTokenUsage(trajectory.steps), first);
  const multi = antigravityTokenUsage([step, step])!;
  assert.equal(multi.inputTokens, 200);
  assert.equal(multi.cachedInputTokens, 180);
  assert.equal(multi.totalTokens, 204);
  assert.equal(
    antigravityTokenUsage([step, { plannerResponse: { response: "missing" } }]),
    null,
  );
});
