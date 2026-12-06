import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { request as httpRequest } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGateway } from "../apps/gateway/main.ts";
import {
  normalizeMessages,
  compileTools,
  toolProtocol,
  digest,
} from "../packages/core/protocol.ts";
import { ToolLedger, Scheduler } from "../packages/core/runtime.ts";
import { ConfigStore } from "../packages/core/config.ts";
import { RequestStore } from "../packages/core/store.ts";
import { BackendError } from "../packages/backend-adapters/antigravity.ts";
const tool = {
  type: "function",
  function: {
    name: "lookup",
    parameters: {
      type: "object",
      properties: { nonce: { type: "string" } },
      required: ["nonce"],
      additionalProperties: false,
    },
  },
};
const user = {
  role: "user",
  content: "Request a nonce from lookup and report the returned value.",
};
function frame(prompt: string, value: any) {
  const tag = prompt.match(/<gateway_result_[a-f0-9]+>/)?.[0];
  assert.ok(tag);
  return tag + JSON.stringify(value) + tag.replace("<", "</");
}
async function harness(
  work: (value: any) => Promise<void>,
  mock: any,
  configOverride: any = {},
) {
  const config = {
    port: 18870,
    experimentalToolProtocol: true,
    aliases: {
      public: {
        enabled: true,
        adapter: "codex-client",
        model: "real-model",
        capabilities: { tools: true, images: true },
      },
    },
    ...configOverride,
  };
  const configs = new ConfigStore(config),
    store = new RequestStore();
  const key = "client-key-".repeat(4),
    adminKey = "admin-key-".repeat(4);
  const server = createGateway(config, key, {
    configStore: configs,
    store,
    adminKey,
    adapters: { "codex-client": mock },
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  const post = (v: any) =>
    fetch(base + "/v1/chat/completions", {
      method: "POST",
      headers: {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ model: "public", ...v }),
    });
  try {
    await work({ post, base, key, adminKey, configs, store });
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    store.close();
  }
}
test("image validation rejects local file URLs, remote URL fetches, bad MIME and unknown blocks", () => {
  for (const url of [
    "file:///etc/passwd",
    "http://127.0.0.1/private",
    "data:image/png;base64,AAAA",
  ])
    assert.throws(() =>
      normalizeMessages([
        { role: "user", content: [{ type: "image_url", image_url: { url } }] },
      ]),
    );
  assert.throws(() =>
    normalizeMessages([
      { role: "user", content: [{ type: "input_audio", data: "x" }] },
    ]),
  );
  assert.throws(() =>
    normalizeMessages([{ role: "tool", content: "no call id" }]),
  );
});
test("tool protocol validates real JSON schemas and never guesses arbitrary JSON as a call", () => {
  const compiled = compileTools([tool]);
  const protocol = toolProtocol(compiled)!;
  assert.throws(() =>
    protocol.parse('{"calls":[{"name":"lookup","arguments":{"nonce":"x"}}]}'),
  );
  assert.throws(() =>
    protocol.parse(
      frame(protocol.instruction, {
        text: "",
        calls: [{ name: "lookup", arguments: { nonce: 123 } }],
      }),
    ),
  );
  assert.throws(() =>
    protocol.parse(
      frame(protocol.instruction, {
        text: "",
        calls: [{ name: "shell", arguments: {} }],
      }),
    ),
  );
  assert.throws(() =>
    compileTools([
      {
        type: "function",
        function: {
          name: "broken",
          parameters: { $ref: "https://invalid.invalid/schema" },
        },
      },
    ]),
  );
  const parsed = protocol.parse(
    frame(protocol.instruction, {
      text: "",
      calls: [{ name: "lookup", arguments: { nonce: "valid" } }],
    }),
  );
  assert.equal(parsed.toolCalls[0].function.name, "lookup");
});
test("tool choice, nonparallel and required semantics are enforced", () => {
  const tools = compileTools([tool]);
  const p = toolProtocol(tools, "required", false)!;
  assert.throws(() =>
    p.parse(frame(p.instruction, { text: "done", calls: [] })),
  );
  assert.throws(() =>
    p.parse(
      frame(p.instruction, {
        text: "",
        calls: [
          { name: "lookup", arguments: { nonce: "a" } },
          { name: "lookup", arguments: { nonce: "b" } },
        ],
      }),
    ),
  );
  assert.equal(toolProtocol(tools, "none"), null);
});
test("two HTTP rounds return client tool intents and consume actual results only once", async () => {
  let calls = 0;
  await harness(
    async ({ post, store }: any) => {
      const first = await post({
        messages: [user],
        tools: [tool],
        stream: true,
      });
      assert.equal(first.status, 200);
      const chunks = (await first.text())
        .split("\n")
        .filter((l: string) => l.startsWith("data: {"))
        .map((l: string) => JSON.parse(l.slice(6)));
      assert.ok(chunks.every((c: any) => c.model === "public"));
      const pending = chunks[0].choices[0].delta.tool_calls[0];
      delete pending.index;
      const history = [
        user,
        { role: "assistant", content: null, tool_calls: [pending] },
        {
          role: "tool",
          tool_call_id: pending.id,
          content: "SECRET_NONCE_8542",
        },
      ];
      const result = await post({ messages: history, tools: [tool] });
      assert.equal(result.status, 200);
      const answer = await result.json();
      assert.equal(answer.choices[0].message.content, "SECRET_NONCE_8542");
      const duplicate = await post({ messages: history, tools: [tool] });
      assert.equal(duplicate.status, 409);
      assert.equal(calls, 2);
      const metadata = JSON.stringify(store.recent());
      assert.ok(!metadata.includes("SECRET_NONCE_8542"));
    },
    {
      complete: async (_model: string, messages: any[]) => {
        calls++;
        if (calls === 1)
          return {
            content: frame(messages.at(-1).content, {
              text: "",
              calls: [{ name: "lookup", arguments: { nonce: "client" } }],
            }),
          };
        assert.equal(
          messages.findLast((m: any) => m.role === "tool").content,
          "SECRET_NONCE_8542",
        );
        return {
          content: frame(messages.at(-1).content, {
            text: messages.findLast((m: any) => m.role === "tool").content,
            calls: [],
          }),
        };
      },
    },
  );
});
test("unknown, mismatched, and concurrent tool result submissions fail before dispatch", () => {
  const ledger = new ToolLedger();
  const calls = [
    {
      id: "c1",
      type: "function",
      function: { name: "lookup", arguments: "{}" },
    },
  ];
  ledger.register("scope", "defs", [user], "", calls);
  const history = [
    user,
    { role: "assistant", content: "", tool_calls: calls },
    { role: "tool", tool_call_id: "c1", content: "answer" },
  ];
  assert.throws(() => ledger.consume("other", "defs", history));
  assert.throws(() => ledger.consume("scope", "different", history));
  const round = ledger.consume("scope", "defs", history);
  assert.ok(round);
  assert.throws(() => ledger.consume("scope", "defs", history));
  ledger.finish(round);
  assert.throws(() => ledger.consume("scope", "defs", history));
  assert.equal(
    ledger.consume("scope", "defs", [
      ...history,
      { role: "user", content: "next" },
    ]),
    null,
  );
});
test("admin key is independent; config edits use revision checks and reject foreign origins", async () => {
  await harness(
    async ({ base, key, adminKey }: any) => {
      const headers = {
        authorization: `Bearer ${adminKey}`,
        "content-type": "application/json",
      };
      assert.equal(
        (
          await fetch(base + "/admin/api/config", {
            headers: { authorization: `Bearer ${key}` },
          })
        ).status,
        401,
      );
      const config = await (
        await fetch(base + "/admin/api/config", { headers })
      ).json();
      config.config.aliases.public.model = "another-real-model";
      const payload = JSON.stringify({
        revision: config.revision,
        aliases: config.config.aliases,
      });
      assert.equal(
        (
          await fetch(base + "/admin/api/config", {
            method: "PUT",
            headers: { ...headers, origin: "https://foreign.invalid" },
            body: payload,
          })
        ).status,
        403,
      );
      assert.equal(
        (
          await fetch(base + "/admin/api/config", {
            method: "PUT",
            headers,
            body: payload,
          })
        ).status,
        200,
      );
      assert.equal(
        (
          await fetch(base + "/admin/api/config", {
            method: "PUT",
            headers,
            body: payload,
          })
        ).status,
        409,
      );
    },
    { complete: async () => ({ content: "unused" }) },
  );
});
test("config persistence is atomic and preserves the old version when validation fails", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gateway-config-test-"));
  const path = join(directory, "config.json");
  try {
    const config = { port: 18870, aliases: {} };
    const store = new ConfigStore(config, path);
    await store.update(
      { alias: { enabled: true, adapter: "codex-client", model: "gpt-test" } },
      1,
    );
    assert.equal(
      JSON.parse(await readFile(path, "utf8")).aliases.alias.model,
      "gpt-test",
    );
    await assert.rejects(
      store.update(
        { bad: { enabled: true, adapter: "unknown", model: "x" } },
        2,
      ),
    );
    assert.equal(store.revision, 2);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
test("Codex disconnect after output is an explicit failure without a success marker", async () => {
  await harness(
    async ({ post, store }: any) => {
      const response = await post({ messages: [user], stream: true });
      const raw = await response.text();
      assert.match(raw, /partial/);
      assert.match(raw, /"code":"codex_disconnected"/);
      assert.doesNotMatch(raw, /\[DONE\]/);
      assert.equal(store.recent()[0].status, "failed");
    },
    {
      complete: async (_m: any, _messages: any, _signal: any, options: any) => {
        options.onDelta("partial");
        await new Promise((r) => setTimeout(r, 30));
        throw new BackendError("codex_disconnected", "broken");
      },
    },
  );
});

test("negotiated tool response can omit optional user-facing text when it contains calls", () => {
  const protocol = toolProtocol(compileTools([tool]))!;
  const result = protocol.parse(
    frame(protocol.instruction, {
      calls: [{ name: "lookup", arguments: { nonce: "a" } }],
    }),
  );
  assert.equal(result.content, "");
  assert.equal(result.toolCalls.length, 1);
  assert.throws(() =>
    protocol.parse(frame(protocol.instruction, { calls: [] })),
  );
});

test("queue cancellation does not dispatch the cancelled job", async () => {
  const scheduler = new Scheduler(1, 4);
  const first = new AbortController(),
    second = new AbortController();
  let release: () => void = () => {};
  let calls = 0;
  const running = scheduler.run(
    "backend",
    first.signal,
    () =>
      new Promise<void>((r) => {
        release = r;
      }),
  );
  await new Promise((r) => setImmediate(r));
  const waiting = scheduler.run("backend", second.signal, async () => {
    calls++;
  });
  const rejected = assert.rejects(waiting);
  second.abort();
  await rejected;
  release();
  await running;
  assert.equal(calls, 0);
});
test("undispatched tool continuation can be safely released for a later attempt", () => {
  const ledger = new ToolLedger();
  const calls = [
    {
      id: "release-test",
      type: "function",
      function: { name: "lookup", arguments: "{}" },
    },
  ];
  ledger.register("scope", "defs", [user], "", calls);
  const messages = [
    user,
    { role: "assistant", content: "", tool_calls: calls },
    { role: "tool", tool_call_id: "release-test", content: "value" },
  ];
  const id = ledger.consume("scope", "defs", messages);
  ledger.release(id);
  assert.equal(ledger.consume("scope", "defs", messages), id);
});

import { connect } from "node:net";
import { stat } from "node:fs/promises";
test("malformed request URLs fail without crashing the service", async () => {
  await harness(
    async ({ base }: any) => {
      const port = Number(new URL(base).port);
      const reply = await new Promise<string>((resolve, reject) => {
        const socket = connect(port, "127.0.0.1", () =>
          socket.end(
            "GET http://[ HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
          ),
        );
        let value = "";
        socket.on("data", (c) => (value += c.toString()));
        socket.on("end", () => resolve(value));
        socket.on("error", reject);
      });
      assert.match(reply, /HTTP\/1\.1 400/);
      assert.equal((await fetch(base + "/healthz")).status, 200);
    },
    { complete: async () => ({ content: "unused" }) },
  );
});
test("SQLite metadata survives restart and excludes conversation contents", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gateway-db-test-"));
  const path = join(directory, "state.sqlite");
  try {
    let store = new RequestStore(path);
    store.record({
      id: "r",
      alias: "public",
      status: "succeeded",
      durationMs: 5,
      firstContentMs: 2,
      firstReasoningMs: 1,
      reasoningChars: 7,
      reasoning: "PRIVATE_SUMMARY",
      content: "PRIVATE_CONTENT",
    });
    store.close();
    store = new RequestStore(path);
    assert.equal(store.recent()[0].id, "r");
    assert.equal(store.recent()[0].first_content_ms, 2);
    assert.equal(store.recent()[0].first_reasoning_ms, 1);
    assert.equal(store.recent()[0].reasoning_chars, 7);
    assert.ok(!JSON.stringify(store.recent()).includes("PRIVATE_SUMMARY"));
    assert.ok(!JSON.stringify(store.recent()).includes("PRIVATE_CONTENT"));
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    store.close();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

import { gatewayRequest } from "../integrations/opencode-v2/local-gateway/index.ts";
test("OpenCode example disables unsupported settings before transport and preserves tools and auth", async () => {
  const input = new Request("http://127.0.0.1:18870/v1/chat/completions", {
    method: "POST",
    headers: {
      authorization: "Bearer TEST_ONLY",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: "public",
      messages: [user],
      tools: [tool],
      max_tokens: 123,
      temperature: 0.5,
    }),
  });
  const result = await gatewayRequest(input);
  const body = await result.json();
  assert.equal(body.model, "public");
  assert.deepEqual(body.tools, [tool]);
  assert.deepEqual(body.messages, [user]);
  assert.equal(body.max_tokens, undefined);
  assert.equal(body.temperature, undefined);
  assert.equal(result.headers.get("authorization"), "Bearer TEST_ONLY");
  assert.match(
    result.headers.get("x-local-gateway-disabled-options") ?? "",
    /max_tokens/,
  );
});

import { negotiateParameters } from "../packages/core/parameters.ts";
test("strict mode still rejects controls it cannot enforce", () => {
  assert.throws(() => negotiateParameters({ max_tokens: 32000 }, "strict"), {
    code: "unsupported_parameter",
  });
});
test("compatibility mode validates output and sampling control values", () => {
  assert.deepEqual(
    negotiateParameters(
      { max_tokens: 32000, temperature: 0.2, top_p: 1 },
      "compatible",
    ),
    ["max_tokens", "temperature", "top_p"],
  );
  for (const value of [
    { max_tokens: 0 },
    { max_tokens: "10" },
    { max_tokens: 1, max_completion_tokens: 2 },
    { temperature: 3 },
    { top_p: -1 },
    { n: 2 },
  ])
    assert.throws(() => negotiateParameters(value, "compatible"), {
      code: "invalid_request",
    });
});
test("OpenCode max_tokens succeeds with explicit response and metadata warnings", async () => {
  let called = false;
  await harness(
    async ({ post, store }: any) => {
      const response = await post({
        messages: [user],
        max_tokens: 32000,
        temperature: 0.7,
        top_p: 1,
      });
      assert.equal(response.status, 200);
      assert.match(
        response.headers.get("x-gateway-ignored-parameters"),
        /max_tokens/,
      );
      const body = await response.json();
      assert.equal(body.choices[0].message.content, "ok");
      assert.deepEqual(body.gateway_warnings[0].parameters, [
        "max_tokens",
        "temperature",
        "top_p",
      ]);
      assert.deepEqual(JSON.parse(store.recent()[0].ignored_parameters), [
        "max_tokens",
        "temperature",
        "top_p",
      ]);
      assert.ok(called);
    },
    {
      complete: async (
        _model: any,
        _messages: any,
        _signal: any,
        options: any,
      ) => {
        called = true;
        assert.equal(options.max_tokens, undefined);
        return { content: "ok" };
      },
    },
    { parameterPolicy: "compatible" },
  );
});
test("streaming compatibility preserves warning headers and alias", async () => {
  await harness(
    async ({ post }: any) => {
      const response = await post({
        messages: [user],
        max_tokens: 1024,
        stream: true,
      });
      assert.equal(response.status, 200);
      assert.equal(
        response.headers.get("x-gateway-parameter-policy"),
        "compatible",
      );
      const text = await response.text();
      assert.match(text, /parameters_not_applied/);
      assert.match(text, /"model":"public"/);
      assert.match(text, /\[DONE\]/);
    },
    {
      complete: async (
        _model: any,
        _messages: any,
        _signal: any,
        options: any,
      ) => {
        options.onDelta("ok");
        return { content: "ok" };
      },
    },
    { parameterPolicy: "compatible" },
  );
});
test("compatibility does not swallow unknown request fields", async () => {
  let called = false;
  await harness(
    async ({ post }: any) => {
      const response = await post({
        messages: [user],
        max_tokens: 1024,
        invented_parameter: 1,
      });
      assert.equal(response.status, 400);
      assert.equal(called, false);
    },
    {
      complete: async () => {
        called = true;
        return { content: "unused" };
      },
    },
    { parameterPolicy: "compatible" },
  );
});

test("plain text framing streams split delimiters and Unicode without leaking control tags", () => {
  const p = toolProtocol(compileTools([tool]))!;
  const chunks: string[] = [];
  const stream = p.textStream((text) => chunks.push(text));
  const content = "Hello 😀\n<ordinary> text\n";
  for (const unit of (" \n" + p.textOpen + content + p.textClose + " \n").split(
    "",
  ))
    stream.push(unit);
  assert.equal(chunks.join(""), content);
  assert.equal(stream.emitted, content);
  assert.ok(
    chunks.every(
      (c) => !/[\uD800-\uDBFF]$/.test(c) && !/^[\uDC00-\uDFFF]/.test(c),
    ),
  );
  assert.deepEqual(p.parse(p.textOpen + content + p.textClose), {
    content,
    toolCalls: [],
  });
  assert.throws(() => p.parse(p.textOpen + content));
  const other = toolProtocol(compileTools([tool]))!;
  assert.equal(p.prefixInstruction, other.prefixInstruction);
  assert.notEqual(p.instruction, other.instruction);
});

test("function-call JSON stays buffered and required choice rejects plain text", () => {
  const p = toolProtocol(compileTools([tool]))!;
  let released = "";
  const stream = p.textStream((s) => (released += s));
  for (const c of frame(p.instruction, {
    calls: [{ name: "lookup", arguments: { nonce: "x" } }],
  }))
    stream.push(c);
  assert.equal(released, "");
  const required = toolProtocol(compileTools([tool]), "required")!;
  assert.equal(required.canStreamText, false);
  assert.throws(() =>
    required.parse(required.textOpen + "answer" + required.textClose),
  );
});

test("tool-bearing normal SSE answers arrive before backend completion", async () => {
  let release!: () => void;
  let completed = false;
  const pending = new Promise<void>((resolve) => (release = resolve));
  await harness(
    async ({ post }: any) => {
      const response = await post({
        messages: [user],
        tools: [tool],
        stream: true,
      });
      assert.equal(
        response.headers.get("x-gateway-stream-mode"),
        "incremental-text-buffered-tools",
      );
      const reader = response.body!.getReader();
      try {
        const chunk = await reader.read();
        assert.match(new TextDecoder().decode(chunk.value), /Hello/);
        assert.equal(completed, false);
      } finally {
        release();
      }
      let tail = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        tail += new TextDecoder().decode(value);
      }
      assert.match(tail, /\[DONE\]/);
      assert.equal(completed, true);
    },
    {
      async complete(_model: any, messages: any[], _signal: any, options: any) {
        assert.equal(options.reasoningSummary, "auto");
        const footer = messages.at(-1).content;
        const open = footer.match(/<gateway_text_[a-f0-9]+>/)![0];
        const close = open.replace("<", "</");
        options.onDelta(open + "Hello");
        await pending;
        options.onDelta(" world" + close);
        completed = true;
        return { content: open + "Hello world" + close, usage: null };
      },
    },
  );
});

test("malformed completion after partial tool-protocol text aborts SSE without DONE", async () => {
  await harness(
    async ({ post }: any) => {
      const response = await post({
        messages: [user],
        tools: [tool],
        stream: true,
      });
      let received = "";
      try {
        for await (const bytes of response.body)
          received += new TextDecoder().decode(bytes);
      } catch {}
      assert.match(received, /partial/);
      assert.doesNotMatch(received, /\[DONE\]/);
    },
    {
      async complete(_model: any, messages: any[], _signal: any, options: any) {
        const open = messages
          .at(-1)
          .content.match(/<gateway_text_[a-f0-9]+>/)![0];
        options.onDelta(open + "partial");
        await new Promise((r) => setTimeout(r, 20));
        return { content: open + "partial", usage: null };
      },
    },
  );
});

import {
  CodexSummaries,
  SummaryBuffer,
} from "../packages/backend-adapters/reasoning.ts";
import { formatTextMessages } from "../packages/backend-adapters/antigravity.ts";
test("Codex forwards summary deltas and final snapshots once, excluding raw and encrypted reasoning", () => {
  const chunks: string[] = [];
  const summaries = new CodexSummaries((s) => chunks.push(s));
  summaries.handle({
    method: "item/reasoning/textDelta",
    params: { delta: "RAW_PRIVATE" },
  });
  summaries.handle({
    method: "item/reasoning/summaryTextDelta",
    params: { itemId: "a", summaryIndex: 0, delta: "Check " },
  });
  summaries.handle({
    method: "item/reasoning/summaryTextDelta",
    params: { itemId: "a", summaryIndex: 0, delta: "options." },
  });
  summaries.handle({
    method: "item/completed",
    params: {
      item: {
        id: "a",
        type: "reasoning",
        summary: ["Check options.", "Pick one."],
        content: ["RAW_PRIVATE"],
        encrypted_content: "SECRET",
      },
    },
  });
  assert.equal(summaries.finish(), "Check options.\n\nPick one.");
  assert.equal(chunks.join(""), summaries.text);
  assert.ok(!summaries.text.includes("PRIVATE"));
  assert.ok(!summaries.text.includes("SECRET"));
});
test("summary buffers preserve split Unicode and reject rewriting or oversized summaries", () => {
  const chunks: string[] = [];
  const b = new SummaryBuffer((s) => chunks.push(s));
  b.snapshot("a", "A\ud83d");
  b.snapshot("a", "A😀");
  assert.deepEqual(chunks, ["A", "😀"]);
  assert.equal(b.finish(), "A😀");
  assert.throws(() => b.snapshot("a", "changed"));
  assert.throws(() =>
    new SummaryBuffer().snapshot("a", "x".repeat(64 * 1024 * 1024 + 1)),
  );
  const invalid = new SummaryBuffer();
  invalid.snapshot("a", "\ud83d");
  assert.throws(() => invalid.finish());
});
test("tool summaries are held until validation and echoed summaries do not break continuations", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let calls = 0;
  await harness(
    async ({ post, store }: any) => {
      let exposed = false;
      const pending = post({
        messages: [user],
        tools: [tool],
        tool_choice: "required",
        stream: true,
      }).then((r: any) => {
        exposed = true;
        return r;
      });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(
        exposed,
        false,
        "A tool turn cannot expose summary before validation",
      );
      release();
      const r = await pending;
      const raw: string = await r.text();
      assert.match(raw, /\[DONE\]/);
      const events = raw
        .split("\n")
        .filter((l) => l.startsWith("data: {"))
        .map((l) => JSON.parse(l.slice(6)));
      assert.equal(
        events.map((e) => e.choices[0].delta.reasoning_content ?? "").join(""),
        "Check options.",
      );
      const intent = events
        .find((e) => e.choices[0].delta.tool_calls)
        ?.choices[0].delta.tool_calls.map(({ index, ...v }: any) => v);
      assert.equal(intent.length, 1);
      const r2 = await post({
        messages: [
          user,
          {
            role: "assistant",
            content: "",
            tool_calls: intent,
            reasoning_content:
              "Client display summary may be omitted or changed.",
          },
          { role: "tool", tool_call_id: intent[0].id, content: "real-result" },
        ],
        tools: [tool],
      });
      assert.equal(r2.status, 200);
      assert.equal((await r2.json()).choices[0].message.content, "real-result");
      const recorded = store.recent().find((r: any) => r.reasoning_chars > 0);
      assert.equal(recorded.reasoning_chars, 14);
      assert.ok(recorded.first_reasoning_ms !== null);
      assert.ok(!JSON.stringify(store.recent()).includes("Check options."));
    },
    {
      async complete(_m: any, messages: any[], _s: any, options: any) {
        if (calls++ === 0) {
          options.onReasoning("Check options.");
          await gate;
          return {
            content: frame(messages.at(-1).content, {
              calls: [{ name: "lookup", arguments: { nonce: "x" } }],
            }),
            reasoning: "Check options.",
            usage: null,
          };
        }
        return {
          content: frame(messages.at(-1).content, {
            text: "real-result",
            calls: [],
          }),
          reasoning: "",
          usage: null,
        };
      },
    },
  );
});
test("JSON completion separates a final-only summary from body and records metadata only", async () => {
  await harness(
    async ({ post, store }: any) => {
      const r = await post({ messages: [user] });
      assert.equal(r.status, 200);
      const message = (await r.json()).choices[0].message;
      assert.equal(message.content, "Answer.");
      assert.equal(message.reasoning_content, "Check options.");
      assert.equal(store.recent()[0].reasoning_chars, 14);
      assert.ok(store.recent()[0].first_reasoning_ms !== null);
    },
    {
      async complete() {
        return { content: "Answer.", reasoning: "Check options.", usage: null };
      },
    },
  );
});
test("summary opt-out and disabled routes do not emit or return reasoning", async () => {
  for (const disabled of [false, true])
    await harness(
      async ({ post }: any) => {
        const r = await post({
          messages: [user],
          ...(disabled ? {} : { reasoning_summary: "none" }),
          stream: true,
        });
        const raw = await r.text();
        assert.match(raw, /Answer/);
        assert.doesNotMatch(raw, /reasoning_content|Check options/);
      },
      {
        async complete(_m: any, _msg: any, _s: any, options: any) {
          assert.equal(options.reasoningSummary, "none");
          assert.equal(options.onReasoning, undefined);
          return {
            content: "Answer.",
            reasoning: "Check options.",
            usage: null,
          };
        },
      },
      disabled
        ? {
            aliases: {
              public: {
                enabled: true,
                adapter: "codex-client",
                model: "test",
                capabilities: { reasoning: false },
              },
            },
          }
        : {},
    );
});
test("invalid summary settings are rejected before model dispatch and absence is not fabricated", async () => {
  let count = 0;
  await harness(
    async ({ post, store }: any) => {
      assert.equal(
        (await post({ messages: [user], reasoning_summary: "detailed" }))
          .status,
        400,
      );
      const r = await post({ messages: [user] });
      const message = (await r.json()).choices[0].message;
      assert.equal(message.reasoning_content, undefined);
      assert.equal(count, 1);
      assert.equal(store.recent()[0].first_reasoning_ms, null);
    },
    {
      async complete() {
        count++;
        return { content: "Answer.", usage: null };
      },
    },
  );
});
test("failure after summary output terminates SSE without a success marker", async () => {
  await harness(
    async ({ post }: any) => {
      const r = await post({ messages: [user], stream: true });
      let raw = "";
      try {
        for await (const chunk of r.body)
          raw += new TextDecoder().decode(chunk);
      } catch {}
      assert.match(raw, /reasoning_content/);
      assert.doesNotMatch(raw, /\[DONE\]/);
    },
    {
      async complete(_m: any, _msg: any, _s: any, options: any) {
        options.onReasoning("Check options.");
        await new Promise((r) => setTimeout(r, 20));
        throw new BackendError("upstream_timeout", "failed");
      },
    },
  );
});
test("historical display summaries are not inserted into model prompts or tool authorization", () => {
  const messages = [
    { role: "assistant", content: "Answer", reasoning_content: "DISPLAY_ONLY" },
  ];
  assert.ok(!formatTextMessages(messages).includes("DISPLAY_ONLY"));
  assert.throws(() =>
    normalizeMessages([
      { role: "user", content: "hello", reasoning_content: "invalid role" },
    ]),
  );
});

test("backend transport capability cannot be enabled by route flags, and explicit unavailable summaries warn", async () => {
  let calls = 0;
  await harness(
    async ({ post, base, key }: any) => {
      const catalog = await (
        await fetch(base + "/v1/models", {
          headers: { authorization: `Bearer ${key}` },
        })
      ).json();
      assert.equal(catalog.data[0].capabilities.reasoning_summary, false);
      assert.equal(catalog.data[0].capabilities.image_input, false);
      const r = await post({ messages: [user], reasoning_summary: "auto" });
      assert.equal(r.status, 200);
      assert.equal(
        r.headers.get("x-gateway-reasoning-status"),
        "unavailable-for-client-transport",
      );
      const body = await r.json();
      assert.equal(
        body.gateway_warnings[0].code,
        "reasoning_summary_unavailable",
      );
      assert.equal(body.choices[0].message.reasoning_content, undefined);
      assert.equal(calls, 1);
    },
    {
      supportsImages: false,
      supportsReasoningSummary: false,
      async complete(_m: any, _msg: any, _s: any, options: any) {
        calls++;
        assert.equal(options.onReasoning, undefined);
        assert.equal(options.reasoningSummary, "none");
        return { content: "Answer", reasoning: "not forwarded" };
      },
    },
  );
});
import { AntigravityAdapter } from "../packages/backend-adapters/antigravity.ts";
test("Antigravity image requests enforce request-local denial of native tools", async () => {
  const { imageCascadeConfig } =
    await import("../packages/backend-adapters/antigravity.ts");
  assert.equal(new AntigravityAdapter().supportsImages, true);
  assert.equal(new AntigravityAdapter().supportsReasoningSummary, true);
  const config = imageCascadeConfig("MODEL_TEST");
  const tools = config.plannerConfig.toolConfig;
  for (const action of [
    "command",
    "unsandboxed",
    "read_file",
    "write_file",
    "read_url",
    "execute_url",
    "download_url",
    "mcp",
  ])
    assert.ok(
      tools.permissionConfig.effectiveGrants.deny.includes(action + "(*)"),
    );
  assert.deepEqual(tools.permissionConfig.effectiveGrants.allow, []);
  assert.equal(
    tools.autoInteractionBehavior,
    "AUTO_INTERACTION_BEHAVIOR_DENY_ALL",
  );
});
import { rpc } from "../packages/backend-adapters/antigravity.ts";
test("Antigravity global permission changes remain denied before opening a connection", async () => {
  await assert.rejects(
    rpc({ pid: 0, port: 1, csrf: "test-only" }, "UpdatePermissionSettings", {}),
    (error: any) => error.code === "rpc_method_denied",
  );
});

test("local admin page bootstraps a browser session without exposing persistent keys or requiring a login form", async () => {
  await harness(
    async ({ base, key, adminKey }: any) => {
      const page = await fetch(base + "/admin");
      assert.equal(page.status, 200);
      assert.equal(page.headers.get("cache-control"), "no-store");
      const html = await page.text();
      assert.doesNotMatch(
        html,
        /id="loginForm"|id="adminKey"|id="workspace" class="hidden"/,
      );
      assert.ok(!html.includes(key));
      assert.ok(!html.includes(adminKey));
      const session = html.match(/const adminSession = "([a-f0-9]{64})"/)?.[1];
      assert.ok(session);
      assert.equal((await fetch(base + "/admin/api/config")).status, 401);
      const headers = {
        "x-gateway-admin-session": session!,
        origin: base,
        "content-type": "application/json",
      };
      const r = await fetch(base + "/admin/api/config", { headers });
      assert.equal(r.status, 200);
      const snapshot = await r.json();
      assert.equal(
        (
          await fetch(base + "/admin/api/config", {
            method: "PUT",
            headers,
            body: JSON.stringify({
              revision: snapshot.revision,
              aliases: snapshot.config.aliases,
            }),
          })
        ).status,
        200,
      );
      assert.equal(
        (
          await fetch(base + "/admin/api/config", {
            headers: { ...headers, origin: "https://foreign.invalid" },
          })
        ).status,
        403,
      );
      assert.equal(
        (
          await fetch(base + "/admin/api/config", {
            headers: { ...headers, "sec-fetch-site": "cross-site" },
          })
        ).status,
        403,
      );
      // Node fetch normalizes Host. Use a raw HTTP request to test the boundary.
      const hostStatus = (path: string, host: string) =>
        new Promise<number>((resolve, reject) => {
          const req = httpRequest(
            base + path,
            { headers: { ...headers, host } },
            (res) => {
              res.resume();
              res.once("end", () => resolve(res.statusCode!));
            },
          );
          req.once("error", reject);
          req.end();
        });
      assert.equal(
        await hostStatus("/admin", "rebinding.invalid:" + new URL(base).port),
        403,
      );
      assert.equal(await hostStatus("/admin/api/config", "localhost:1"), 403);
    },
    { complete: async () => ({ content: "unused" }) },
  );
});
test("browser admin sessions are scoped to one running gateway instance", async () => {
  let previous = "";
  await harness(
    async ({ base }: any) => {
      previous = (await (await fetch(base + "/admin")).text()).match(
        /const adminSession = "([a-f0-9]{64})"/,
      )![1];
    },
    { complete: async () => ({ content: "unused" }) },
  );
  await harness(
    async ({ base }: any) => {
      const current = (await (await fetch(base + "/admin")).text()).match(
        /const adminSession = "([a-f0-9]{64})"/,
      )![1];
      assert.notEqual(current, previous);
      assert.equal(
        (
          await fetch(base + "/admin/api/config", {
            headers: { "x-gateway-admin-session": previous },
          })
        ).status,
        401,
      );
      assert.equal(
        (
          await fetch(base + "/admin/api/config", {
            headers: { "x-gateway-admin-session": current },
          })
        ).status,
        200,
      );
    },
    { complete: async () => ({ content: "unused" }) },
  );
});

test("ordinary unframed text is buffered as text; bare or stale tool intents never execute", () => {
  const p = toolProtocol(compileTools([tool]))!;
  assert.deepEqual(p.parse("Plain final answer."), {
    content: "Plain final answer.",
    toolCalls: [],
  });
  assert.deepEqual(p.parse('{"answer":42}'), {
    content: '{"answer":42}',
    toolCalls: [],
  });
  for (const value of [
    '{"calls":[{"name":"lookup","arguments":{"nonce":"x"}}]}',
    '```json\n{"calls":[]}\n```',
    '{"text":"x","calls":[',
    '<gateway_result_old>{"text":"x","calls":[]}</gateway_result_old>',
  ])
    assert.throws(
      () => p.parse(value),
      (e: any) => e.code === "invalid_tool_response",
    );
  assert.throws(() =>
    toolProtocol(compileTools([tool]), "required")!.parse("No tool needed"),
  );
});

test("invalid completed continuation permits identical retry without consumed conflicts or changed tool results", async () => {
  let calls = 0;
  await harness(
    async ({ post, store }: any) => {
      const first = await (
        await post({ messages: [user], tools: [tool] })
      ).json();
      const assistant = first.choices[0].message;
      const history = [
        user,
        assistant,
        {
          role: "tool",
          tool_call_id: assistant.tool_calls[0].id,
          content: "ACTUAL_OWNED_RESULT",
        },
      ];
      const bad = await post({ messages: history, tools: [tool] });
      assert.equal(bad.status, 422);
      assert.equal((await bad.json()).error.reason, "frame_mismatch");
      const modified = structuredClone(history);
      modified.at(-1).content = "CHANGED_RESULT";
      const conflict = await post({ messages: modified, tools: [tool] });
      assert.equal(conflict.status, 409);
      assert.equal((await conflict.json()).error.reason, "results_changed");
      const retry = await post({ messages: history, tools: [tool] });
      assert.equal(retry.status, 200);
      assert.equal(
        (await retry.json()).choices[0].message.content,
        "ACTUAL_OWNED_RESULT",
      );
      const repeated = await post({ messages: history, tools: [tool] });
      assert.equal(repeated.status, 409);
      assert.equal((await repeated.json()).error.reason, "already_consumed");
      assert.equal(calls, 4);
      const log = JSON.stringify(store.recent());
      assert.ok(log.includes("frame_mismatch"));
      assert.ok(!log.includes("ACTUAL_OWNED_RESULT"));
    },
    {
      async complete(_m: string, messages: any[]) {
        calls++;
        if (calls === 1)
          return {
            content: frame(messages.at(-1).content, {
              text: "",
              calls: [{ name: "lookup", arguments: { nonce: "owned" } }],
            }),
          };
        if (calls === 2 || calls === 3)
          return {
            content:
              '<gateway_result_wrong>{"text":"broken","calls":[]}</gateway_result_wrong>',
          };
        return {
          content: frame(messages.at(-1).content, {
            text: messages.findLast((m: any) => m.role === "tool").content,
            calls: [],
          }),
        };
      },
    },
  );
});

for (const mode of [
  "invalid_after_summary",
  "invalid_after_body",
  "timeout_after_summary",
] as const)
  test(`continuation recovery distinguishes ${mode} from uncertain or exposed output`, async () => {
    let calls = 0;
    await harness(
      async ({ post, store }: any) => {
        const first = await (
          await post({ messages: [user], tools: [tool] })
        ).json();
        const assistant = first.choices[0].message;
        const history = [
          user,
          assistant,
          {
            role: "tool",
            tool_call_id: assistant.tool_calls[0].id,
            content: "OWNED_RESULT",
          },
        ];
        const response = await post({
          messages: history,
          tools: [tool],
          stream: true,
        });
        let raw = "";
        try {
          for await (const part of response.body)
            raw += new TextDecoder().decode(part);
        } catch {}
        assert.doesNotMatch(raw, /\[DONE\]/);
        assert.equal(
          calls,
          mode === "invalid_after_summary" ? 3 : 2,
          "Only an unexposed completed format failure gets one bounded repair",
        );
        const failed = store.recent().find((r: any) => r.status === "failed");
        assert.equal(failed.tool_round_id, assistant.tool_calls[0].id);
        const restored = new ToolLedger(store.db).rounds.get(
          failed.tool_round_id,
        );
        if (mode === "invalid_after_summary") {
          assert.match(raw, /"code":"invalid_tool_response"/);
          assert.equal(failed.first_content_ms, null);
          assert.equal(JSON.parse(failed.request_shape).backend_completed, 1);
          assert.equal(
            restored.state,
            "pending",
            "Safe release must persist across restart",
          );
          const modified = structuredClone(history);
          modified.at(-1).content = "CHANGED_RESULT";
          const changed = await post({ messages: modified, tools: [tool] });
          assert.equal((await changed.json()).error.reason, "results_changed");
          const retry = await post({ messages: history, tools: [tool] });
          assert.equal(retry.status, 200);
          assert.equal(
            (await retry.json()).choices[0].message.content,
            "Recovered.",
          );
          const replay = await post({ messages: history, tools: [tool] });
          assert.equal((await replay.json()).error.reason, "already_consumed");
          assert.equal(calls, 4);
        } else {
          assert.equal(restored.state, "interrupted");
          const retry = await post({ messages: history, tools: [tool] });
          assert.equal(
            (await retry.json()).error.reason,
            "dispatch_interrupted",
          );
          assert.equal(calls, 2);
        }
      },
      {
        async complete(
          _model: string,
          messages: any[],
          _signal: any,
          options: any,
        ) {
          calls++;
          const instruction = messages.at(-1).content;
          if (calls === 1)
            return {
              content: frame(instruction, {
                calls: [{ name: "lookup", arguments: { nonce: "owned" } }],
              }),
            };
          if (
            calls === 2 ||
            (mode === "invalid_after_summary" && calls === 3)
          ) {
            if (mode === "invalid_after_body") {
              const tag = instruction.match(/<gateway_text_[a-f0-9]+>/)?.[0];
              options.onDelta(tag + "Already visible.");
            } else options.onReasoning("Display-only summary.");
            await new Promise((r) => setTimeout(r, 10));
            if (mode === "timeout_after_summary")
              throw new BackendError(
                "upstream_timeout",
                "Uncertain completion",
              );
            return {
              content:
                '{"calls":[{"name":"lookup","arguments":{"nonce":"x"}}]}',
            };
          }
          return {
            content: frame(instruction, { text: "Recovered.", calls: [] }),
          };
        },
      },
    );
  });

test("toggling display summaries preserves a pending tool round while image capability changes remain bound", async () => {
  let dispatched = 0;
  await harness(
    async ({ post, configs }: any) => {
      const initial = await (
        await post({ messages: [user], tools: [tool] })
      ).json();
      const assistant = initial.choices[0].message;
      const history = [
        user,
        assistant,
        {
          role: "tool",
          tool_call_id: assistant.tool_calls[0].id,
          content: "OWNED_TOOL_RESULT",
        },
      ];
      let snap = configs.snapshot();
      let aliases = structuredClone(snap.config.aliases);
      aliases.public.capabilities.reasoning = false;
      await configs.update(aliases, snap.revision);
      const result = await post({ messages: history, tools: [tool] });
      assert.equal(result.status, 200);
      assert.equal(
        (await result.json()).choices[0].message.content,
        "OWNED_TOOL_RESULT",
      );
      assert.equal(dispatched, 2);
      const next = await (
        await post({ messages: [user], tools: [tool] })
      ).json();
      const nextAssistant = next.choices[0].message;
      const nextHistory = [
        user,
        nextAssistant,
        {
          role: "tool",
          tool_call_id: nextAssistant.tool_calls[0].id,
          content: "OWNED_TOOL_RESULT",
        },
      ];
      snap = configs.snapshot();
      aliases = structuredClone(snap.config.aliases);
      aliases.public.capabilities.images = false;
      await configs.update(aliases, snap.revision);
      const conflict = await post({ messages: nextHistory, tools: [tool] });
      assert.equal(conflict.status, 409);
      assert.equal((await conflict.json()).error.reason, "route_changed");
      assert.equal(dispatched, 3);
    },
    {
      async complete(_model: string, messages: any[]) {
        dispatched++;
        return {
          content: frame(
            messages.at(-1).content,
            dispatched % 2 === 1
              ? {
                  text: "",
                  calls: [{ name: "lookup", arguments: { nonce: "fixture" } }],
                }
              : { text: "OWNED_TOOL_RESULT", calls: [] },
          ),
        };
      },
    },
  );
});

test("a timeout after partial output ends with an explicit failure and no success marker", async () => {
  await harness(
    async ({ post, store }: any) => {
      const response = await post({ messages: [user], stream: true });
      const text = await response.text();
      assert.match(text, /partial/);
      assert.match(text, /"code":"upstream_timeout"/);
      assert.doesNotMatch(text, /\[DONE\]/);
      assert.doesNotMatch(text, /"finish_reason":"stop"/);
      assert.equal(store.recent()[0].status, "failed");
    },
    {
      complete: async (_m: any, _messages: any, _signal: any, options: any) => {
        options.onDelta("partial");
        throw new BackendError(
          "upstream_timeout",
          "Owned stall",
          "model_idle_timeout",
        );
      },
    },
  );
});
