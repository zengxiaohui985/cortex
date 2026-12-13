import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  PhanthyAdapter,
  phanthyUsage,
} from "../packages/backend-adapters/phanthy.ts";
import { PhanthyClient } from "../packages/backend-adapters/phanthy-client.ts";
import { nativeToolResult, compileTools } from "../packages/core/protocol.ts";
import { createGateway } from "../apps/gateway/main.ts";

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
const measured = {
  prompt_tokens: 100,
  completion_tokens: 20,
  total_tokens: 120,
  prompt_tokens_details: { cached_tokens: 80 },
  completion_tokens_details: { reasoning_tokens: 10 },
};
function sse(chunks: any[], end = true) {
  const raw =
    chunks
      .map((chunk) => "data: " + JSON.stringify(chunk) + "\r\n\r\n")
      .join("") + (end ? "data: [DONE]\r\n\r\n" : "");
  const bytes = new TextEncoder().encode(raw);
  return new Response(
    new ReadableStream({
      start(c) {
        for (let i = 0; i < bytes.length; i += 7)
          c.enqueue(bytes.slice(i, i + 7));
        c.close();
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );
}
const chunk = (delta: any, finish: string | null = null) => ({
  choices: [{ index: 0, delta, finish_reason: finish }],
});
function adapterFor(chat: any) {
  return new PhanthyAdapter({ chat, modelLimits: () => null });
}
test("native stream joins fragmented UTF-8, real reasoning and measured cache usage without guessing missing counters", async () => {
  let request: any;
  const a = adapterFor(async (body: any) => {
    request = body;
    return sse([
      chunk({ reasoning_content: "检查" }),
      chunk({ content: "你好" }),
      chunk({}, "stop"),
      { choices: [], usage: measured },
    ]);
  });
  const text: string[] = [],
    thoughts: string[] = [];
  const out = await a.complete("real", [], undefined, {
    nativeChat: {
      messages: [{ role: "user", content: "hi" }],
      max_tokens: 4096,
      temperature: 0,
    },
    effort: "low",
    onDelta: (t: string) => text.push(t),
    onReasoning: (t: string) => thoughts.push(t),
  });
  assert.equal(out.content, "你好");
  assert.equal(out.reasoning, "检查");
  assert.deepEqual(text, ["你好"]);
  assert.deepEqual(thoughts, ["检查"]);
  assert.equal(request.max_tokens, 4096);
  assert.equal(request.temperature, 0);
  assert.equal(request.reasoning_effort, "low");
  assert.equal(out.usage?.cachedInputTokens, 80);
  assert.equal(out.usage?.reasoningOutputTokens, 10);
  assert.equal(out.usage?.inputTokens, 100);
  assert.equal(phanthyUsage({}), null);
  assert.equal(
    phanthyUsage({ prompt_tokens: 0, completion_tokens: 0 })?.totalTokens,
    0,
  );
  assert.equal(
    phanthyUsage({ prompt_tokens: 10, completion_tokens: 2 })
      ?.cachedInputTokens,
    undefined,
  );
});
test("native tools preserve IDs and concatenate arguments; strict schema and selection constraints remain enforced", async () => {
  const a = adapterFor(async () =>
    sse([
      chunk({
        tool_calls: [
          {
            index: 0,
            id: "original-call",
            type: "function",
            function: { name: "lookup", arguments: '{"key":' },
          },
        ],
      }),
      chunk({
        tool_calls: [{ index: 0, function: { arguments: '"ready"}' } }],
      }),
      chunk({}, "tool_calls"),
    ]),
  );
  const out = await a.complete("real", [], undefined, {
    nativeChat: { messages: [], tools: [tool] },
  });
  const parsed = nativeToolResult(out, compileTools([tool]), "required", false);
  assert.equal(parsed.toolCalls[0].id, "original-call");
  assert.equal(parsed.toolCalls[0].function.arguments, '{"key":"ready"}');
  const unordered = {
    id: "original-order",
    type: "function",
    function: {
      name: "lookup",
      arguments: ' { "b": 1, "a": { "z": 2, "c": "unchanged" } } ',
    },
  };
  const flexible = compileTools([
    {
      type: "function",
      function: { name: "lookup", parameters: { type: "object" } },
    },
  ]);
  const ordered = nativeToolResult(
    { content: "", nativeToolCalls: [unordered] },
    flexible,
  ).toolCalls[0];
  assert.equal(ordered.id, unordered.id);
  assert.equal(
    ordered.function.arguments,
    '{"a":{"c":"unchanged","z":2},"b":1}',
  );
  assert.deepEqual(
    JSON.parse(ordered.function.arguments),
    JSON.parse(unordered.function.arguments),
  );
  for (const result of [
    {
      ...out,
      nativeToolCalls: [
        {
          ...out.nativeToolCalls[0],
          function: { name: "unknown", arguments: "{}" },
        },
      ],
    },
    {
      ...out,
      nativeToolCalls: [
        {
          ...out.nativeToolCalls[0],
          function: { name: "lookup", arguments: '{"key":1}' },
        },
      ],
    },
    {
      ...out,
      nativeToolCalls: [out.nativeToolCalls[0], out.nativeToolCalls[0]],
    },
  ])
    assert.throws(() => nativeToolResult(result, compileTools([tool])));
  assert.throws(() => nativeToolResult(out, compileTools([tool]), "none"));
  assert.throws(() =>
    nativeToolResult(
      { content: "hello", nativeToolCalls: [] },
      compileTools([tool]),
      "required",
    ),
  );
});
test("DONE completes generation even when the HTTP stream has not closed", async () => {
  let cancelled = false;
  const a = adapterFor(
    async () =>
      new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(
              new TextEncoder().encode(
                'data: {"choices":[{"delta":{"content":"READY"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
              ),
            );
          },
          cancel() {
            cancelled = true;
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      ),
  );
  const out = await a.complete("real", [], AbortSignal.timeout(1000), {
    nativeChat: { messages: [] },
  });
  assert.equal(out.content, "READY");
  assert.equal(cancelled, true);
});
test("broken, partial, length-limited or error streams never become successful results and never replay", async () => {
  for (const response of [
    () => new Response("private-upstream-body", { status: 500 }),
    () => sse([chunk({ content: "partial" }), chunk({}, "stop")], false),
    () => sse([chunk({ content: "partial" }), chunk({}, "length")]),
    () =>
      sse([chunk({ reasoning_content: "thought only" }), chunk({}, "stop")]),
    () =>
      sse([chunk({ content: "partial" }), { error: { message: "PRIVATE" } }]),
    () =>
      sse([
        chunk({
          tool_calls: [
            {
              index: 0,
              id: "id",
              function: { name: "lookup", arguments: "{}" },
            },
          ],
        }),
        chunk({}, "stop"),
      ]),
  ]) {
    let calls = 0;
    const a = adapterFor(async () => {
      calls++;
      return response();
    });
    await assert.rejects(
      a.complete("real", [], undefined, { nativeChat: { messages: [] } }),
      (e) => !String(e).includes("PRIVATE"),
    );
    assert.equal(calls, 1);
  }
});
test("caller cancellation interrupts the native response and does not issue a second request", async () => {
  let calls = 0,
    aborted = false;
  const a = adapterFor(async (_body: any, signal: AbortSignal) => {
    calls++;
    return new Response(
      new ReadableStream({
        start(c) {
          signal.addEventListener(
            "abort",
            () => {
              aborted = true;
              c.error(signal.reason);
            },
            { once: true },
          );
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
  });
  const controller = new AbortController();
  const p = a.complete("real", [], controller.signal, {
    nativeChat: { messages: [] },
  });
  setTimeout(() => controller.abort(new Error("owned-cancel")), 5);
  await assert.rejects(p, /owned-cancel/);
  assert.equal(calls, 1);
  assert.equal(aborted, true);
});
test("cancelling shared credential preparation returns promptly and never dispatches a late model request", async () => {
  let release!: (v: string) => void,
    calls = 0;
  const token = new Promise<string>((resolve) => {
    release = resolve;
  });
  const client = new PhanthyClient({
    gateway: { resolveGateway: async () => {} },
    identity: { refresh: async () => ({}) },
    getToken: () => token,
    fetchModel: async () => {
      calls++;
      return new Response();
    },
  });
  const controller = new AbortController();
  const request = client.chat(
    { model: "fixture", messages: [] },
    controller.signal,
  );
  setTimeout(() => controller.abort(new Error("cancel-preparation")), 5);
  await assert.rejects(request, /cancel-preparation/);
  release("owned-fixture-token");
  await new Promise((resolve) => setTimeout(resolve, 1));
  assert.equal(calls, 0);
});
test("native JSON fallback has the same measured usage and summary opt-out only hides display content", async () => {
  const a = adapterFor(
    async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              index: 0,
              message: { content: "READY", reasoning_content: "real" },
              finish_reason: "stop",
            },
          ],
          usage: measured,
        }),
        { headers: { "content-type": "application/json" } },
      ),
  );
  let shown = 0;
  const out = await a.complete("real", [], undefined, {
    nativeChat: { messages: [] },
    reasoningSummary: "none",
    onReasoning: () => shown++,
  });
  assert.equal(out.content, "READY");
  assert.equal(out.reasoning, "");
  assert.equal(shown, 0);
  assert.equal(out.usage?.totalTokens, 120);
});
test("Phanthy model inspection uses the official catalog and no guessed limits; closed desktop never reads credentials", async () => {
  let tokenReads = 0;
  const root = await mkdtemp(join(tmpdir(), "phanthy-catalog-test-"));
  const client = new PhanthyClient({
    cachePath: join(root, "models.json"),
    gateway: { resolveGateway: async () => {} },
    identity: { refresh: async () => ({ version: "0.2.17" }) },
    getToken: async () => {
      tokenReads++;
      return "owned-fixture-token";
    },
    catalogFetch: async () =>
      new Response(
        JSON.stringify({
          schema_version: 1,
          default_model: "fixture",
          models: [
            {
              id: "fixture",
              capabilities: { glm_reasoning_effort: true },
              context_window: 1000000,
              max_output_tokens: 128000,
            },
            { id: "unknown" },
          ],
        }),
      ),
  });
  const models = await client.models();
  await rm(root, { recursive: true, force: true });
  assert.equal(models.length, 2);
  assert.equal(tokenReads, 1);
  assert.equal(models[0].limits.limit.context, 1000000);
  assert.equal(models[1].limits, undefined);
  assert.ok(models[0].inputModalities.includes("image"));
  const closed = new PhanthyClient({
    gateway: {
      resolveGateway: async () => {
        throw Error("closed");
      },
    },
    getToken: async () => {
      tokenReads++;
      return "unused";
    },
  });
  await assert.rejects(closed.models());
  assert.equal(tokenReads, 1);
});
test("Aether native tool roundtrip forwards real messages/images/budgets, preserves IDs, records usage and rejects replay", async () => {
  const seen: any[] = [];
  const model = adapterFor(async (body: any) => {
    seen.push(body);
    return body.messages.at(-1).role === "tool"
      ? sse([
          chunk({ content: "READY" }),
          chunk({}, "stop"),
          { choices: [], usage: measured },
        ])
      : sse([
          chunk({ reasoning_content: "real summary" }),
          chunk({
            tool_calls: [
              {
                index: 0,
                id: "upstream-call",
                type: "function",
                function: {
                  name: "lookup",
                  arguments: ' { "key" : "ready" } ',
                },
              },
            ],
          }),
          chunk({}, "tool_calls"),
          { choices: [], usage: measured },
        ]);
  });
  const server = createGateway(
    {
      port: 18870,
      parameterPolicy: "strict",
      experimentalToolProtocol: false,
      aliases: {
        owned: {
          enabled: true,
          adapter: "phanthy-client",
          model: "fixture",
          capabilities: { tools: true, images: true, reasoning: true },
        },
      },
    },
    "owned-client-key-".repeat(3),
    { adapters: { "phanthy-client": model } },
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  const post = (body: any) =>
    fetch(base + "/v1/chat/completions", {
      method: "POST",
      headers: {
        authorization: "Bearer " + "owned-client-key-".repeat(3),
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: "owned",
        tools: [tool],
        max_tokens: 8192,
        ...body,
      }),
    });
  try {
    const image =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z9S8AAAAASUVORK5CYII=";
    const messages: any[] = [
      {
        role: "user",
        content: [
          { type: "text", text: "Use lookup for ready." },
          { type: "image_url", image_url: { url: image } },
        ],
      },
    ];
    const first = await post({ messages, tool_choice: "required" });
    assert.equal(first.status, 200);
    const json = await first.json();
    const assistant = json.choices[0].message;
    assert.equal(assistant.tool_calls[0].id, "upstream-call");
    assert.equal(assistant.reasoning_content, "real summary");
    assert.equal(json.usage.prompt_tokens_details.cached_tokens, 80);
    assert.deepEqual(seen[0].messages, messages);
    assert.equal(seen[0].max_tokens, 8192);
    assert.equal(seen[0].tools[0].function.name, "lookup");
    assert.equal(
      JSON.stringify(seen[0].messages).includes("gateway_result_"),
      false,
    );
    const continuation = [
      ...messages,
      assistant,
      { role: "tool", tool_call_id: "upstream-call", content: "owned-result" },
    ];
    const next = await post({
      messages: continuation,
      stream: true,
      stream_options: { include_usage: true },
    });
    assert.equal(next.status, 200);
    const stream = await next.text();
    assert.match(stream, /READY/);
    assert.match(stream, /"cached_tokens":80/);
    assert.match(stream, /\[DONE\]/);
    assert.equal(seen[1].messages[1].reasoning_content, "real summary");
    assert.equal(seen[1].messages[2].tool_call_id, "upstream-call");
    assert.equal((await post({ messages: continuation })).status, 409);
    assert.equal(seen.length, 2);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("Phanthy distinguishes safe error categories, honours Retry-After and never echoes private data", async () => {
  for (const [reply, code, reason] of [
    [
      new Response("PRIVATE", { status: 502 }),
      "phanthy_transient",
      "phanthy_http_502",
    ],
    [
      new Response("PRIVATE", {
        status: 429,
        headers: { "Retry-After": "25" },
      }),
      "rate_limited",
      "phanthy_http_429",
    ],
    [
      sse([{ error: { code: "insufficient_quota", message: "PRIVATE" } }]),
      "quota_exceeded",
      "phanthy_quota_exceeded",
    ],
    [
      sse([{ error: { type: "context_length_exceeded" } }]),
      "phanthy_rejected",
      "phanthy_context_exceeded",
    ],
    [
      sse([{ error: { code: "PRIVATE" } }]),
      "phanthy_stream_error",
      "phanthy_upstream_error",
    ],
    [
      sse([chunk({ tool_calls: [{ function: { arguments: "{}" } }] })]),
      "invalid_upstream_response",
      "phanthy_tool_index_invalid",
    ],
  ] as const) {
    await assert.rejects(
      adapterFor(async () => reply).complete("test", [], undefined, {
        nativeChat: { messages: [] },
      }),
      (e: any) =>
        e.code === code &&
        e.reason === reason &&
        !JSON.stringify(e).includes("PRIVATE") &&
        (reply.status !== 429 || e.retryAfterMs === 25000),
    );
  }
});

test("unambiguous single function with an id can omit its stream index", async () => {
  const out = await adapterFor(async () =>
    sse([
      chunk({
        tool_calls: [
          {
            id: "one",
            type: "function",
            function: { name: "lookup", arguments: '{"key":"ok"}' },
          },
        ],
      }),
      chunk({}, "tool_calls"),
    ]),
  ).complete("test", [], undefined, {
    nativeChat: { messages: [], tools: [tool] },
  });
  assert.equal(
    nativeToolResult(out, compileTools([tool])).toolCalls[0].id,
    "one",
  );
});

test("Phai-A1 reconstructs one indexless tool across fragmented argument deltas", async () => {
  for (const idx of [undefined, 3]) {
    const answer = await adapterFor(async () =>
      sse([
        chunk({
          tool_calls: [
            {
              index: idx,
              id: "single",
              type: "function",
              function: { name: "lookup", arguments: '{"ke' },
            },
          ],
        }),
        chunk({ tool_calls: [{ function: { arguments: 'y":"中' } }] }),
        chunk({ tool_calls: [{ function: { arguments: '文"}' } }] }),
        chunk({}, "tool_calls"),
      ]),
    ).complete("Phai-A1", [], undefined, {
      nativeChat: { messages: [], tools: [tool] },
    });
    const parsed = nativeToolResult(answer, compileTools([tool]));
    assert.equal(parsed.toolCalls.length, 1);
    assert.equal(parsed.toolCalls[0].function.arguments, '{"key":"中文"}');
  }
});
test("Phai-A1 never attaches an anonymous fragment to parallel calls", async () => {
  const entries = [0, 1].map((index) => ({
    index,
    id: "id" + index,
    function: { name: "lookup", arguments: "{" },
  }));
  await assert.rejects(
    adapterFor(async () =>
      sse([
        chunk({ tool_calls: entries }),
        chunk({ tool_calls: [{ function: { arguments: "}" } }] }),
        chunk({}, "tool_calls"),
      ]),
    ).complete("Phai-A1", [], undefined, {
      nativeChat: { messages: [], tools: [tool] },
    }),
    { reason: "phanthy_tool_index_invalid" },
  );
});
test("Phanthy string and numeric errors use only exact allowlisted categories", async () => {
  for (const [error, code] of [
    [" rate_limit_exceeded ", "rate_limited"],
    [429, "rate_limited"],
    ["OVERLOADED", "phanthy_transient"],
    ["insufficient_quota", "quota_exceeded"],
    ["PRIVATE_429", "phanthy_stream_error"],
  ] as const) {
    await assert.rejects(
      adapterFor(async () => sse([{ error }])).complete(
        "Phai-A1",
        [],
        undefined,
        { nativeChat: { messages: [] } },
      ),
      (e: any) => e.code === code && !JSON.stringify(e).includes("PRIVATE"),
    );
  }
});

test("Phai-A1 live wire shape preserves the original tool ID when later deltas explicitly send null", async () => {
  const frames = [
    chunk({
      tool_calls: [
        {
          index: 0,
          id: "initial",
          type: "function",
          function: { name: "lookup", arguments: "" },
        },
      ],
    }),
    ...["{", '"key":"ready"', "}"].map((args) =>
      chunk({
        tool_calls: [
          {
            index: 0,
            id: null,
            type: "function",
            function: { name: null, arguments: args },
          },
        ],
      }),
    ),
    chunk({}, "tool_calls"),
  ];
  const run = () =>
    adapterFor(async () => sse(frames)).complete("Phai-A1", [], undefined, {
      nativeChat: { messages: [], tools: [tool] },
    });
  const call = nativeToolResult(await run(), compileTools([tool])).toolCalls[0];
  assert.equal(call.id, "initial");
  assert.equal(call.function.arguments, '{"key":"ready"}');
  frames[2] = chunk({
    tool_calls: [
      { index: 0, id: "different", function: { arguments: '"key":"ready"' } },
    ],
  });
  await assert.rejects(run(), { reason: "phanthy_tool_id_changed" });
});

test("fallback keeps non-stream summaries private and never replays after emitting reasoning", async () => {
  for (const stream of [false, true]) {
    const calls: string[] = [];
    const key = "isolated-test-key-".repeat(3);
    const server = createGateway(
      {
        port: 18870,
        aliases: {
          test: {
            enabled: true,
            adapter: "phanthy-client",
            model: "a",
            fallbackEnabled: true,
            routingStrategy: "ordered",
            stages: [
              { adapter: "phanthy-client", model: "a" },
              { adapter: "phanthy-client", model: "b" },
            ],
            capabilities: { reasoning: true, tools: true },
          },
        },
      },
      key,
      {
        adapters: {
          "phanthy-client": adapterFor(async (body: any) => {
            calls.push(body.model);
            return body.model === "a"
              ? sse([
                  chunk({ reasoning_content: "first-summary" }),
                  { error: "overloaded" },
                ])
              : sse([chunk({ content: "fallback-result" }), chunk({}, "stop")]);
          }),
        },
      },
    );
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const r = await fetch(
        "http://127.0.0.1:" +
          (server.address() as any).port +
          "/v1/chat/completions",
        {
          method: "POST",
          headers: {
            authorization: "Bearer " + key,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            stream,
            model: "test",
            messages: [{ role: "user", content: "ok" }],
          }),
        },
      );
      const text = await r.text();
      assert.deepEqual(calls, stream ? ["a"] : ["a", "b"]);
      assert.equal(text.includes("first-summary"), stream);
      assert.equal(text.includes("fallback-result"), !stream);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  }
});
