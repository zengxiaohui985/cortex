import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { forAll } from "./helpers/prop.ts";
import { DelimitedTextStream } from "../packages/core/protocol.ts";
import { JsonLineReader } from "../packages/backend-adapters/ndjson.ts";
import { OpenAICompatibleAdapter } from "../packages/backend-adapters/openai-compatible.ts";
import { isFailoverEligibleError } from "../packages/core/routing-pool.ts";
import { RequestStore } from "../packages/core/store.ts";
import { locateClients } from "../packages/core/locator.ts";

// Bug #1: DelimitedTextStream split across arbitrary chunk boundaries & multi-byte Unicode
test("Property (Bug #1): DelimitedTextStream is invariant to arbitrary chunk splitting", async () => {
  const open = "<gateway_text_abc123>";
  const close = "</gateway_text_abc123>";
  const alphabet = "abcXYZ0123<>/ \n中文测试🚀✨";

  await forAll(
    (rng) => {
      const body = rng
        .string(alphabet, 1, 80)
        .replaceAll(open, "")
        .replaceAll(close, "");
      const full = open + body + close;
      const chunks = rng.chunkString(full, 20);
      return { body, chunks };
    },
    ({ body, chunks }) => {
      let emitted = "";
      const stream = new DelimitedTextStream(open, close, (delta) => {
        emitted += delta;
      });
      for (const c of chunks) stream.push(c);
      assert.equal(stream.state, "closed");
      assert.equal(emitted, body);
    },
    { runs: 300 },
  );
});

// Bug #2: JsonLineReader with arbitrary UTF-8 raw byte splits (splitting inside 4-byte emoji)
test("Property (Bug #2): JsonLineReader reconstructs exact JSON frames across arbitrary raw byte splits", async () => {
  const alphabet = "abc123中文🎉🔥\t ";
  const enc = new TextEncoder();

  await forAll(
    (rng) => {
      const count = rng.int(1, 8);
      const objs = Array.from({ length: count }, (_, idx) => ({
        id: idx,
        text: rng.string(alphabet, 0, 40),
      }));
      const raw = enc.encode(objs.map((o) => JSON.stringify(o)).join("\n") + "\n");
      const byteChunks = rng.chunkBytes(raw, 25);
      return { objs, byteChunks };
    },
    ({ objs, byteChunks }) => {
      const reader = new JsonLineReader();
      const got: any[] = [];
      for (const chunk of byteChunks) {
        reader.push(Buffer.from(chunk), (line) => {
          got.push(JSON.parse(line));
        });
      }
      assert.deepEqual(got, objs);
    },
    { runs: 300 },
  );
});

// Bug #3: OpenAICompatibleAdapter SSE framing under arbitrary byte splits + HTTP error failover
test("Property (Bug #3): OpenAICompatibleAdapter preserves text/reasoning/tool_calls/cached usage across arbitrary SSE byte splits", async () => {
  const enc = new TextEncoder();
  const alphabet = "hello世界⚡123 ";

  await forAll(
    (rng) => {
      const textParts = Array.from({ length: rng.int(1, 5) }, () =>
        rng.string(alphabet, 1, 16),
      );
      const reasonParts = Array.from({ length: rng.int(0, 3) }, () =>
        rng.string(alphabet, 1, 12),
      );
      const includeDone = rng.bool(0.8);
      const cachedTokens = rng.int(0, 500);
      const promptTokens = cachedTokens + rng.int(10, 500);

      const events: string[] = [];
      for (const r of reasonParts) {
        events.push(
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: r } }] })}\n\n`,
        );
      }
      for (const t of textParts) {
        events.push(
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: t } }] })}\n\n`,
        );
      }
      events.push(
        `data: ${JSON.stringify({
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: {
            prompt_tokens: promptTokens,
            completion_tokens: 20,
            total_tokens: promptTokens + 20,
            prompt_tokens_details: { cached_tokens: cachedTokens },
          },
        })}\n\n`,
      );
      if (includeDone) events.push("data: [DONE]\n\n");

      const raw = enc.encode(events.join(""));
      const chunks = rng.chunkBytes(raw, 24);
      return {
        expectedContent: textParts.join(""),
        expectedReasoning: reasonParts.join(""),
        cachedTokens,
        chunks,
      };
    },
    async ({ expectedContent, expectedReasoning, cachedTokens, chunks }) => {
      const adapter = new OpenAICompatibleAdapter({
        id: "prop",
        provider: {
          name: "PropProvider",
          baseUrl: "https://example.test/v1",
          enabled: true,
        },
        fetchImpl: async () =>
          new Response(
            new ReadableStream({
              start(controller) {
                for (const c of chunks) controller.enqueue(c);
                controller.close();
              },
            }),
            { status: 200, headers: { "content-type": "text/event-stream" } },
          ),
      });
      let streamedText = "";
      let streamedReason = "";
      const res = await adapter.complete("m", [], undefined, {
        nativeChat: { messages: [{ role: "user", content: "hi" }] },
        onDelta: (d: string) => (streamedText += d),
        onReasoning: (r: string) => (streamedReason += r),
      });
      assert.equal(res.content, expectedContent);
      assert.equal(streamedText, expectedContent);
      assert.equal(res.reasoning, expectedReasoning);
      assert.equal(streamedReason, expectedReasoning);
      assert.equal(res.usage?.cachedInputTokens, cachedTokens);
    },
    { runs: 120 },
  );

  // HTTP 401/402/404/429/500/502/503/504 must all map to RoutingPool failover-eligible errors
  for (const status of [401, 402, 404, 429, 500, 502, 503, 504]) {
    const adapter = new OpenAICompatibleAdapter({
      id: "err",
      provider: { name: "Err", baseUrl: "https://example.test/v1", enabled: true },
      fetchImpl: async () => new Response("err", { status }),
    });
    await assert.rejects(
      () =>
        adapter.complete("m", [], undefined, {
          nativeChat: { messages: [{ role: "user", content: "hi" }] },
        }),
      (err: any) => isFailoverEligibleError(err).eligible === true,
    );
  }
});

// Bug #4: RequestStore daily_usage_rollup conservation & cache ratio invariants
test("Property (Bug #4): RequestStore usageAnalytics conserves totals and never inflates cached tokens", async () => {
  await forAll(
    (rng) =>
      Array.from({ length: rng.int(1, 20) }, (_, i) => {
        const input = rng.int(10, 5000);
        const output = rng.int(5, 2000);
        const hasCache = rng.bool(0.7);
        const cached = hasCache ? rng.int(0, input) : null;
        return {
          id: `req-${i}`,
          alias: rng.pick(["m1", "m2"]),
          backend: rng.pick(["codex-client", "trae-client"]),
          status: rng.pick(["succeeded", "failed"] as const),
          duration_ms: rng.int(100, 10000),
          input,
          output,
          cached,
        };
      }),
    (records) => {
      const store = new RequestStore(":memory:");
      try {
        let expectedTotalTokens = 0;
        let expectedSucceeded = 0;
        for (const r of records) {
          store.record({
            id: r.id,
            alias: r.alias,
            backend: r.backend,
            model: "m",
            status: r.status,
            durationMs: r.duration_ms,
            usage: {
              inputTokens: r.input,
              outputTokens: r.output,
              totalTokens: r.input + r.output,
              cachedInputTokens: r.cached,
              status: "complete",
              source: "upstream",
            },
          });
          expectedTotalTokens += r.input + r.output;
          if (r.status === "succeeded") expectedSucceeded++;
        }
        const analytics = store.usageAnalytics(30);
        const totalCalls = analytics.days.reduce((s, d) => s + d.calls, 0);
        const totalSucceeded = analytics.days.reduce((s, d) => s + d.succeeded, 0);
        const totalTokens = analytics.days.reduce((s, d) => s + d.totalTokens, 0);
        const totalCached = analytics.days.reduce((s, d) => s + d.cachedInputTokens, 0);
        const totalObserved = analytics.days.reduce((s, d) => s + d.cacheObservedInputTokens, 0);
        assert.equal(totalCalls, records.length);
        assert.equal(totalSucceeded, expectedSucceeded);
        assert.equal(totalTokens, expectedTotalTokens);
        assert.ok(totalCached <= totalObserved);
      } finally {
        store.close();
      }
    },
    { runs: 80 },
  );
});

// Bug #5: locateClients strict 3-tier priority across all OSes (override > env > auto)
test("Property (Bug #5): locateClients strictly enforces override > env > auto across OSes", async () => {
  await forAll(
    (rng) => ({
      platform: rng.pick(["darwin", "win32", "linux"] as const),
      hasOverride: rng.bool(),
      hasEnv: rng.bool(),
      hasAuto: rng.bool(),
    }),
    ({ platform, hasOverride, hasEnv, hasAuto }) => {
      const bin = platform === "win32" ? "traecli.exe" : "traecli";
      const sep = platform === "win32" ? ";" : ":";
      const files = new Set<string>();
      if (hasOverride) files.add("/override/trae");
      if (hasEnv) files.add("/env/trae");
      if (hasAuto) files.add(`/auto/${bin}`);

      const res = locateClients(
        hasOverride ? { "trae-client": { path: "/override/trae" } } : {},
        {
          platform,
          env: {
            ...(hasEnv ? { CORTEX_TRAE_CLI: "/env/trae" } : {}),
            PATH: hasAuto ? `/auto${sep}/other` : "",
          },
          rootDir: "/root",
          exists: (p) => files.has(p),
          readdir: () => [],
        },
      );
      const trae = res.find((c) => c.id === "trae-client")!;
      const expectedSource = hasOverride
        ? "override"
        : hasEnv
          ? "env"
          : hasAuto
            ? "auto"
            : "not_found";
      assert.equal(trae.source, expectedSource);
      assert.equal(trae.found, expectedSource !== "not_found");
    },
    { runs: 120 },
  );
});

// Bug #6: Qoder helper must explicitly ban mcp_call/mcp_get/mcp_list and override systemPrompt
test("Regression Lock (Bug #6): Qoder helper explicitly blocks MCP meta-tools and sets neutral systemPrompt", async () => {
  const src = await readFile("packages/backend-adapters/qoder-sdk-helper.mjs", "utf8");
  for (const banned of ['"*"', '"mcp_call"', '"mcp_get"', '"mcp_list"', "systemPrompt:"]) {
    assert.ok(src.includes(banned), `qoder-sdk-helper.mjs missing ${banned}`);
  }
});
