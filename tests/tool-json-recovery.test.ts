import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createGateway } from "../apps/gateway/main.ts";
import { RequestStore } from "../packages/core/store.ts";
import { BackendError } from "../packages/backend-adapters/error.ts";
import {
  compileTools,
  nativeToolResult,
  toolProtocol,
} from "../packages/core/protocol.ts";
import {
  parseToolJson,
  toolJsonCorrectionHint,
  toolJsonDiagnosticKeys,
} from "../packages/core/tool-json.ts";
const key = "owned-tool-json-recovery-key-".repeat(2);
const tool = {
  type: "function",
  function: {
    name: "save",
    parameters: {
      type: "object",
      properties: { content: { type: "string" } },
      required: ["content"],
      additionalProperties: false,
    },
  },
};
const content =
  'C:\\work\\file.ts\n"中文🙂"\t'.repeat(2400) + "END_OF_OWNED_FILE";
function envelope(control: string, payload: string) {
  const tag = control.match(/<gateway_result_[a-f0-9]+>/)![0];
  return tag + payload + tag.replace("<", "</");
}
const malformed =
  '{"text":"PRIVATE_MARKER\n' + "x".repeat(50000) + '","calls":[]}';
function captureParseError(payload: string) {
  try {
    parseToolJson(payload);
    assert.fail("Expected rejection");
  } catch (error) {
    assert.ok(error instanceof BackendError);
    return error;
  }
}
test("large tool arguments preserve newlines, Unicode, quotes and Windows paths exactly", () => {
  const protocol = toolProtocol(compileTools([tool]))!;
  const payload = JSON.stringify({
    text: "",
    calls: [{ name: "save", arguments: { content } }],
  });
  const result = protocol.parse(envelope(protocol.instruction, payload));
  assert.equal(
    JSON.parse(result.toolCalls[0].function.arguments).content,
    content,
  );
  assert.match(protocol.instruction, /valid JSON escaping/);
  assert.ok(payload.length > 50000);
});
test("invalid JSON retains only bounded numeric diagnostics, never the V8 response excerpt", () => {
  const error = captureParseError(malformed);
  assert.equal(error.reason, "invalid_json");
  assert.equal(error.diagnostics.tool_json_error_category, 1);
  assert.equal(error.diagnostics.tool_json_chars, malformed.length);
  assert.ok(error.diagnostics.tool_json_error_offset >= 0);
  assert.match(toolJsonCorrectionHint(error.diagnostics), /control characters/);
  assert.ok(!JSON.stringify(error).includes("PRIVATE_MARKER"));
  assert.ok(!error.message.includes("PRIVATE_MARKER"));
  for (const [k, v] of Object.entries(error.diagnostics)) {
    assert.ok((toolJsonDiagnosticKeys as readonly string[]).includes(k));
    assert.ok(Number.isSafeInteger(v) && v >= 0);
  }
  assert.equal(
    captureParseError('{"value":"bad\\q"}').diagnostics
      .tool_json_error_category,
    2,
  );
  assert.equal(
    captureParseError('{"value":"unfinished').diagnostics
      .tool_json_error_category,
    3,
  );
  assert.equal(
    captureParseError('{"value":').diagnostics.tool_json_error_category,
    4,
  );
});
for (const mode of ["recover", "fails_twice", "no_budget"] as const)
  test(`five-minute format failure: ${mode}`, async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 2) });
    const store = new RequestStore();
    let calls = 0;
    const nonces: string[] = [];
    const originalUser = "ORIGINAL_REQUEST_中文🙂";
    const server = createGateway(
      {
        port: 18870,
        experimentalToolProtocol: true,
        streamToolReasoning: false,
        aliases: {
          public: {
            enabled: true,
            adapter: "antigravity-client",
            model: "fixture",
            capabilities: { tools: true, reasoning: true },
          },
        },
      },
      key,
      {
        store,
        adapters: {
          "antigravity-client": {
            async complete(
              _model: any,
              messages: any[],
              _signal: any,
              options: any,
            ) {
              calls++;
              assert.ok(
                messages.some(
                  (m) => m.role === "user" && m.content === originalUser,
                ),
              );
              const control = messages.at(-1).content;
              nonces.push(control.match(/gateway_result_[a-f0-9]+/)[0]);
              options.onReasoning?.(
                calls === 1 ? "DISCARDED_DISPLAY" : "CORRECTED_DISPLAY",
              );
              if (calls === 1)
                t.mock.timers.tick(mode === "no_budget" ? 699900 : 300000);
              const usage = {
                inputTokens: 100,
                outputTokens: 20,
                totalTokens: 120,
              };
              if (calls === 1 || mode === "fails_twice")
                return { content: envelope(control, malformed), usage };
              assert.match(control, /control characters/);
              assert.equal(options.responseProtocol.repair, true);
              assert.ok(!control.includes("PRIVATE_MARKER"));
              return {
                content: envelope(
                  control,
                  JSON.stringify({
                    calls: [{ name: "save", arguments: { content } }],
                  }),
                ),
                usage,
              };
            },
          },
        },
      },
    );
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const response = await fetch(
        `http://127.0.0.1:${(server.address() as any).port}/v1/chat/completions`,
        {
          method: "POST",
          headers: {
            authorization: "Bearer " + key,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            model: "public",
            messages: [{ role: "user", content: originalUser }],
            tools: [tool],
            stream: true,
            stream_options: { include_usage: true },
          }),
        },
      );
      const raw = await response.text();
      assert.ok(!raw.includes("PRIVATE_MARKER"));
      assert.ok(!raw.includes("DISCARDED_DISPLAY"));
      assert.equal(calls, mode === "no_budget" ? 1 : 2);
      const row = store.recent()[0] as any,
        shape = JSON.parse(row.request_shape);
      assert.ok(!JSON.stringify(store.recent()).includes("PRIVATE_MARKER"));
      assert.equal(shape.tool_json_failures, mode === "fails_twice" ? 2 : 1);
      assert.equal(shape.tool_json_error_category, 1);
      if (mode !== "no_budget") {
        assert.notEqual(nonces[0], nonces[1]);
        assert.ok(shape.format_repair_started_ms >= 300000);
        assert.ok(shape.format_repair_remaining_ms <= 400000);
        assert.equal(shape.additional_total_tokens, 120);
        assert.equal(row.total_tokens, 240);
      }
      if (mode === "recover") {
        assert.equal(response.status, 200);
        assert.match(raw, /\[DONE\]/);
        const chunks = raw
          .split("\n")
          .filter((l) => l.startsWith("data: {"))
          .map((l) => JSON.parse(l.slice(6)));
        const toolChunk = chunks.find((c) => c.choices?.[0]?.delta?.tool_calls);
        assert.equal(
          JSON.parse(
            toolChunk.choices[0].delta.tool_calls[0].function.arguments,
          ).content,
          content,
        );
        assert.equal(chunks.find((c) => c.usage).usage.total_tokens, 120);
        assert.equal(row.status, "succeeded");
      } else {
        assert.equal(response.status, 422);
        assert.ok(!raw.includes("[DONE]"));
        assert.equal(row.status, "failed");
        assert.equal(row.error_reason, "invalid_json");
      }
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
      store.close();
    }
  });
test("mangled model-native tool_call tags with gateway_result nonce are rejected instead of leaking as plain text", () => {
  const protocol = toolProtocol(compileTools([tool]))!;
  const nonce = protocol.resultOpen.match(/gateway_result_([a-f0-9]+)/)![1];
  const mangled = `好的，先看代码。<tool_call>gateway_result_${nonce}>{"text":"继续","calls":[{"name":"save","arguments":{"content":"x"}}]}</arg_value>gateway_result_${nonce}>`;
  assert.throws(
    () => protocol.parse(mangled),
    (e: any) =>
      e instanceof BackendError &&
      e.code === "invalid_tool_response" &&
      e.reason === "frame_mismatch",
  );
  const insideText = `${protocol.textOpen}${mangled}${protocol.textClose}`;
  assert.throws(
    () => protocol.parse(insideText),
    (e: any) =>
      e instanceof BackendError &&
      e.code === "invalid_tool_response" &&
      e.reason === "text_frame_invalid",
  );
  const bareNative = `先调用工具：<tool_call>{"name":"save","arguments":{"content":"x"}}</tool_call>`;
  assert.throws(
    () => protocol.parse(bareNative),
    (e: any) =>
      e instanceof BackendError &&
      e.code === "invalid_tool_response" &&
      e.reason === "frame_mismatch",
  );
  for (const sample of [
    `继续：<｜tool▁call▁begin｜>{"name":"save","arguments":{"content":"x"}}`,
    `继续：<minimax:tool_call>{"name":"save","arguments":{"content":"x"}}`,
    `继续：[TOOL_CALLS] {"name":"save","arguments":{"content":"x"}}`,
  ]) {
    assert.throws(
      () => protocol.parse(sample),
      (e: any) =>
        e instanceof BackendError &&
        e.code === "invalid_tool_response" &&
        e.reason === "frame_mismatch",
    );
  }
});
test("uniquely matched nonce-authenticated envelope with leading prose or markdown fence parses cleanly", () => {
  const protocol = toolProtocol(compileTools([tool]))!;
  const open = protocol.resultOpen;
  const close = open.replace("<", "</");
  const withProse = `好的，我先保存文件。\n${open}{"text":"","calls":[{"name":"save","arguments":{"content":"ok"}}]}${close}`;
  const parsed = protocol.parse(withProse);
  assert.equal(parsed.content, "好的，我先保存文件。");
  assert.equal(parsed.toolCalls.length, 1);
  assert.equal(parsed.toolCalls[0].function.name, "save");
  const withFence = "```xml\n" + open + '{"text":"done","calls":[{"name":"save","arguments":{"content":"ok"}}]}' + close + "\n```";
  const parsedFence = protocol.parse(withFence);
  assert.equal(parsedFence.content, "done");
  assert.equal(parsedFence.toolCalls.length, 1);
});
test("prose followed by unframed bare calls JSON is rejected as unframed_tool_call instead of leaking", () => {
  const protocol = toolProtocol(compileTools([tool]))!;
  const leaked =
    '好，我来修。先把剩余目录搬到 D 盘。{"calls":{"arguments":{"content":"x"},"name":"save"}}';
  assert.throws(
    () => protocol.parse(leaked),
    (e: any) =>
      e instanceof BackendError &&
      e.code === "invalid_tool_response" &&
      e.reason === "unframed_tool_call",
  );
  // A fenced code block example inside normal prose must still be allowed as plain text
  const docsExample =
    '示例格式如下：\n```json\n{"calls":[{"name":"save","arguments":{"content":"x"}}]}\n```\n以上仅供参考。';
  assert.deepEqual(protocol.parse(docsExample), {
    content: docsExample,
    toolCalls: [],
  });
});
test("DeepSeek DSML and XML invoke tool tags are rejected instead of leaking as plain text", () => {
  const protocol = toolProtocol(compileTools([tool]))!;
  const dsmlFullwidth = [
    "<｜DSML｜calls>",
    '<｜DSML｜invoke name="save">',
    '<｜DSML｜parameter name="content" string="true">hello</｜DSML｜parameter>',
    "</｜DSML｜invoke>",
    "</｜DSML｜calls>",
  ].join("\n");
  const dsmlDoubleBar = [
    "<｜｜DSML｜｜ calls>",
    '<｜｜DSML｜｜ invoke name="save">',
    '<｜｜DSML｜｜ parameter name="content" string="true">hello</｜｜DSML｜｜ parameter>',
    "</｜｜DSML｜｜ invoke>",
    "</｜｜DSML｜｜ calls>",
  ].join("\n");
  const dsmlAscii =
    '<|DSML|calls><|DSML|invoke name="save"><|DSML|parameter name="content" string="true">hello</|DSML|parameter></|DSML|invoke></|DSML|calls>';
  const xmlInvoke =
    '<invoke name="save"><parameter name="content">hello</parameter></invoke>';
  for (const leaked of [dsmlFullwidth, dsmlDoubleBar, dsmlAscii, xmlInvoke]) {
    assert.throws(
      () => protocol.parse(leaked),
      (e: any) =>
        e instanceof BackendError &&
        e.code === "invalid_tool_response" &&
        e.reason === "frame_mismatch",
    );
    assert.throws(
      () => protocol.parse(`${protocol.textOpen}${leaked}${protocol.textClose}`),
      (e: any) =>
        e instanceof BackendError &&
        e.code === "invalid_tool_response" &&
        e.reason === "text_frame_invalid",
    );
  }
  const fencedDsml = "```xml\n" + dsmlFullwidth + "\n```";
  assert.deepEqual(protocol.parse(fencedDsml), {
    content: fencedDsml,
    toolCalls: [],
  });
});
test("generic tool-name-aware XML/pseudo-tag detector catches novel model formats without false positives", () => {
  const pwshTool = {
    type: "function",
    function: {
      name: "pwsh",
      description: "run powershell",
      parameters: { type: "object", properties: { command: { type: "string" } } },
    },
  };
  const codeTool = {
    type: "function",
    function: {
      name: "code",
      description: "code helper",
      parameters: { type: "object", properties: {} },
    },
  };
  const protocol = toolProtocol(compileTools([pwshTool, codeTool]))!;
  for (const novelLeak of [
    '<|||FUTURE_TAG||| call name="pwsh">git status</|||FUTURE_TAG|||>',
    '<x_call tool="pwsh" arg="ls"/>',
    "<pwsh>git status</pwsh>",
    '<custom_prefix parameter name="command">git status</custom_prefix parameter>',
  ]) {
    assert.throws(
      () => protocol.parse(novelLeak),
      (e: any) =>
        e instanceof BackendError &&
        e.code === "invalid_tool_response" &&
        e.reason === "frame_mismatch",
    );
  }
  // Normal prose mentioning tool name or common HTML tags like <code> must not be rejected
  const normalProse =
    "你可以使用 <code>git status</code> 查看工作区，或者稍后我会调用 pwsh 来执行。";
  assert.deepEqual(protocol.parse(normalProse), {
    content: normalProse,
    toolCalls: [],
  });
});

test("nonce-authenticated tool envelope normalizes valid equivalent JSON structures and diagnoses real structure errors", () => {
  const protocol = toolProtocol(compileTools([tool]), "auto", true)!;

  // 1. text: null
  const rNullText = protocol.parse(
    envelope(
      protocol.instruction,
      JSON.stringify({
        text: null,
        calls: [{ name: "save", arguments: { content: "a" } }],
      }),
    ),
  );
  assert.equal(rNullText.content, "");
  assert.equal(rNullText.toolCalls.length, 1);

  // 2. Plain text reply omitting calls in auto mode
  const rTextOnly = protocol.parse(
    envelope(protocol.instruction, JSON.stringify({ text: "done" })),
  );
  assert.equal(rTextOnly.content, "done");
  assert.equal(rTextOnly.toolCalls.length, 0);

  // 3. OpenAI tool_calls style with stringified arguments
  const rToolCalls = protocol.parse(
    envelope(
      protocol.instruction,
      JSON.stringify({
        text: "",
        tool_calls: [
          {
            id: "call_abc",
            type: "function",
            function: {
              name: "save",
              arguments: JSON.stringify({ content: "from_tool_calls" }),
            },
          },
        ],
      }),
    ),
  );
  assert.equal(rToolCalls.toolCalls.length, 1);
  assert.equal(
    JSON.parse(rToolCalls.toolCalls[0].function.arguments).content,
    "from_tool_calls",
  );

  // 4. Single call object at top level
  const rSingle = protocol.parse(
    envelope(
      protocol.instruction,
      JSON.stringify({ name: "save", arguments: { content: "single" } }),
    ),
  );
  assert.equal(rSingle.toolCalls.length, 1);
  assert.equal(
    JSON.parse(rSingle.toolCalls[0].function.arguments).content,
    "single",
  );

  // 5. Top-level array of calls
  const rArray = protocol.parse(
    envelope(
      protocol.instruction,
      JSON.stringify([{ name: "save", arguments: { content: "arr" } }]),
    ),
  );
  assert.equal(rArray.toolCalls.length, 1);

  // 6. Ignorable reasoning/thought metadata key alongside valid text + calls
  const rWithThought = protocol.parse(
    envelope(
      protocol.instruction,
      JSON.stringify({
        thought: "need to save file",
        text: "",
        calls: [{ name: "save", arguments: { content: "ok" } }],
      }),
    ),
  );
  assert.equal(rWithThought.toolCalls.length, 1);

  // 7. More than 16 parallel calls (e.g. 20) now succeed up to 64
  const twentyCalls = Array.from({ length: 20 }, (_, i) => ({
    name: "save",
    arguments: { content: `item-${i}` },
  }));
  const rMany = protocol.parse(
    envelope(
      protocol.instruction,
      JSON.stringify({ text: "", calls: twentyCalls }),
    ),
  );
  assert.equal(rMany.toolCalls.length, 20);

  // 8. Unknown non-meta top-level key still fails with numeric diagnostic code 5
  assert.throws(
    () =>
      protocol.parse(
        envelope(
          protocol.instruction,
          JSON.stringify({ text: "", calls: [], unexpected: 123 }),
        ),
      ),
    (e: any) =>
      e instanceof BackendError &&
      e.code === "invalid_tool_response" &&
      e.reason === "invalid_structure" &&
      e.diagnostics.tool_structure_error === 5,
  );

  // 9. Exceeding 64 calls fails with numeric diagnostic code 4 and calls count
  const tooManyCalls = Array.from({ length: 65 }, (_, i) => ({
    name: "save",
    arguments: { content: `item-${i}` },
  }));
  assert.throws(
    () =>
      protocol.parse(
        envelope(
          protocol.instruction,
          JSON.stringify({ text: "", calls: tooManyCalls }),
        ),
      ),
    (e: any) =>
      e instanceof BackendError &&
      e.code === "invalid_tool_response" &&
      e.reason === "invalid_structure" &&
      e.diagnostics.tool_structure_error === 4 &&
      e.diagnostics.tool_calls_count === 65,
  );
});

test("invalid_arguments triggers automatic format repair with schema-only hint and recovers", async () => {
  const store = new RequestStore();
  let calls = 0;
  let seenRepairControl = "";
  const server = createGateway(
    {
      port: 18870,
      experimentalToolProtocol: true,
      streamToolReasoning: false,
      aliases: {
        public: {
          enabled: true,
          adapter: "workbuddy-client",
          model: "fixture",
          capabilities: { tools: true, reasoning: true },
        },
      },
    },
    key,
    {
      store,
      adapters: {
        "workbuddy-client": {
          async complete(_model: any, messages: any[], _signal: any, options: any) {
            calls++;
            const control = messages.at(-1).content;
            if (calls === 1) {
              return {
                content: envelope(
                  control,
                  JSON.stringify({
                    text: "",
                    calls: [{ name: "save", arguments: {} }],
                  }),
                ),
                usage: { inputTokens: 50, outputTokens: 10, totalTokens: 60 },
              };
            }
            seenRepairControl = control;
            assert.equal(options.responseProtocol.repair, true);
            return {
              content: envelope(
                control,
                JSON.stringify({
                  text: "",
                  calls: [{ name: "save", arguments: { content: "fixed" } }],
                }),
              ),
              usage: { inputTokens: 60, outputTokens: 12, totalTokens: 72 },
            };
          },
        },
      },
    },
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const response = await fetch(
      `http://127.0.0.1:${(server.address() as any).port}/v1/chat/completions`,
      {
        method: "POST",
        headers: {
          authorization: "Bearer " + key,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: "public",
          messages: [{ role: "user", content: "save something" }],
          tools: [tool],
          stream: false,
        }),
      },
    );
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(calls, 2);
    assert.match(seenRepairControl, /missing required property "content"/);
    assert.equal(
      JSON.parse(body.choices[0].message.tool_calls[0].function.arguments).content,
      "fixed",
    );
    const row = store.recent()[0] as any;
    const shape = JSON.parse(row.request_shape);
    assert.equal(row.status, "succeeded");
    assert.equal(shape.format_repairs, 1);
    assert.equal(shape.model_attempts, 2);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    store.close();
  }
});

test("parseToolJson repairs trailing commas and minor tail delimiter mismatches without touching string contents", () => {
  const codeVal = 'const x = { a: [1, 2,], b: ",}" };';
  // Trailing comma in object & array (string literal `,}` untouched)
  assert.deepEqual(
    parseToolJson(
      `{"text":"","calls":[{"name":"save","arguments":{"content":${JSON.stringify(codeVal)},},},],}`,
    ),
    { text: "", calls: [{ name: "save", arguments: { content: codeVal } }] },
  );
  // Missing `]` before final `}` (exact DeepSeek 5729-char tail bug)
  assert.deepEqual(
    parseToolJson(
      `{"text":"","calls":[{"name":"save","arguments":{"content":${JSON.stringify(codeVal)}}}`,
    ),
    { text: "", calls: [{ name: "save", arguments: { content: codeVal } }] },
  );
  // Missing `}` before `]`
  assert.deepEqual(
    parseToolJson(
      `{"text":"","calls":[{"name":"save","arguments":{"content":"ok"}]}`,
    ),
    { text: "", calls: [{ name: "save", arguments: { content: "ok" } }] },
  );
  // Missing outer `}`
  assert.deepEqual(
    parseToolJson(
      `{"text":"","calls":[{"name":"save","arguments":{"content":"ok"}}]}`,
    ),
    { text: "", calls: [{ name: "save", arguments: { content: "ok" } }] },
  );
  // Extra trailing `}`
  assert.deepEqual(
    parseToolJson(
      `{"text":"","calls":[{"name":"save","arguments":{"content":"ok"}}]}}`,
    ),
    { text: "", calls: [{ name: "save", arguments: { content: "ok" } }] },
  );
  // Truncated mid-property/value must still fail
  assert.throws(() => parseToolJson('{"value":'));
  assert.throws(() => parseToolJson('{"value":"unterminated'));
});

test("protocol tolerates missing closing nonce tag, optional null args, and lossless scalar string args", () => {
  const readTool = {
    type: "function",
    function: {
      name: "read_file",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string" },
          offset: { type: "integer" },
          limit: { type: "integer" },
          recursive: { type: "boolean" },
        },
        required: ["path"],
        additionalProperties: false,
      },
    },
  };
  const protocol = toolProtocol(compileTools([readTool]), "auto", true)!;

  // Missing closing nonce tag + optional null + stringified integer & boolean
  const raw =
    protocol.resultOpen +
    JSON.stringify({
      text: "",
      calls: [
        {
          name: "read_file",
          arguments: {
            path: "a.ts",
            offset: "10",
            limit: null,
            recursive: "true",
          },
        },
      ],
    });
  const parsed = protocol.parse(raw);
  assert.equal(parsed.toolCalls.length, 1);
  assert.deepEqual(JSON.parse(parsed.toolCalls[0].function.arguments), {
    offset: 10,
    path: "a.ts",
    recursive: true,
  });
});

test("nativeToolResult normalizes optional null/scalars, repairs minor JSON tails, and diagnoses exact failures", () => {
  const readTool = {
    type: "function",
    function: {
      name: "read_file",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string" },
          offset: { type: "integer" },
          limit: { type: "integer" },
          recursive: { type: "boolean" },
        },
        required: ["path"],
        additionalProperties: false,
      },
    },
  };
  const compiled = compileTools([readTool]);

  // Normalizes optional null + stringified integer/boolean + trailing comma
  const ok = nativeToolResult(
    {
      content: "",
      nativeToolCalls: [
        {
          id: "call_1",
          type: "function",
          function: {
            name: "read_file",
            arguments: '{"path":"a.ts","offset":"10","limit":null,"recursive":"true",}',
          },
        },
      ],
    },
    compiled,
  );
  assert.equal(ok.toolCalls.length, 1);
  assert.deepEqual(JSON.parse(ok.toolCalls[0].function.arguments), {
    offset: 10,
    path: "a.ts",
    recursive: true,
  });

  // Diagnoses exact native_tool_error codes: 1=id, 2=type, 3=unknown tool, 4=non-object, 5=schema
  const cases: Array<[any, number]> = [
    [{ id: "", type: "function", function: { name: "read_file", arguments: '{"path":"a"}' } }, 1],
    [{ id: "c1", type: "custom", function: { name: "read_file", arguments: '{"path":"a"}' } }, 2],
    [{ id: "c1", type: "function", function: { name: "nope", arguments: "{}" } }, 3],
    [{ id: "c1", type: "function", function: { name: "read_file", arguments: "[]" } }, 4],
    [{ id: "c1", type: "function", function: { name: "read_file", arguments: "{}" } }, 5],
  ];
  for (const [call, code] of cases) {
    assert.throws(
      () => nativeToolResult({ content: "", nativeToolCalls: [call] }, compiled),
      (e: any) =>
        e instanceof BackendError &&
        e.code === "invalid_tool_response" &&
        e.reason === "native_invalid_arguments" &&
        e.diagnostics.native_tool_error === code,
    );
  }
});

test("native tool invalid_arguments auto-repairs once with transient schema hint", async () => {
  const store = new RequestStore(":memory:");
  let calls = 0;
  let seenRepairSys = "";
  const server = createGateway(
    {
      port: 18870,
      experimentalToolProtocol: true,
      aliases: {
        public: {
          enabled: true,
          adapter: "phanthy-client",
          model: "fixture",
          capabilities: { tools: true, reasoning: true },
        },
      },
    },
    key,
    {
      store,
      adapters: {
        "phanthy-client": {
          toolCallMode: "native",
          async complete(_model: any, _messages: any[], _signal: any, options: any) {
            calls++;
            if (calls === 1) {
              return {
                content: "",
                nativeToolCalls: [
                  {
                    id: "call_bad",
                    type: "function",
                    function: { name: "save", arguments: "{}" },
                  },
                ],
                usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
              };
            }
            seenRepairSys = String(options.nativeChat.messages.at(-1)?.content ?? "");
            return {
              content: "",
              nativeToolCalls: [
                {
                  id: "call_fixed",
                  type: "function",
                  function: {
                    name: "save",
                    arguments: JSON.stringify({ content: "ok" }),
                  },
                },
              ],
              usage: { inputTokens: 25, outputTokens: 12, totalTokens: 37 },
            };
          },
        },
      },
    },
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const res = await fetch(
      `http://127.0.0.1:${(server.address() as any).port}/v1/chat/completions`,
      {
        method: "POST",
        headers: {
          authorization: "Bearer " + key,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: "public",
          messages: [{ role: "user", content: "save ok" }],
          tools: [tool],
          stream: false,
        }),
      },
    );
    assert.equal(res.status, 200);
    assert.equal(calls, 2);
    assert.match(seenRepairSys, /missing required property "content"/);
    const row = store.recent()[0] as any;
    const shape = JSON.parse(row.request_shape);
    assert.equal(row.status, "succeeded");
    assert.equal(shape.format_repairs, 1);
    assert.equal(shape.model_attempts, 2);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    store.close();
  }
});

test("long-running format failure skips blind retry when remaining budget lacks 25% headroom", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 25) });
  const store = new RequestStore(":memory:");
  let calls = 0;
  const server = createGateway(
    {
      port: 18870,
      experimentalToolProtocol: true,
      streamToolReasoning: false,
      aliases: {
        public: {
          enabled: true,
          adapter: "workbuddy-client",
          model: "fixture",
          capabilities: { tools: true, reasoning: true },
        },
      },
    },
    key,
    {
      store,
      adapters: {
        "workbuddy-client": {
          async complete(_model: any, messages: any[]) {
            calls++;
            t.mock.timers.tick(322_031);
            const control = messages.at(-1).content;
            return {
              content: envelope(control, malformed),
              usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
            };
          },
        },
      },
    },
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const res = await fetch(
      `http://127.0.0.1:${(server.address() as any).port}/v1/chat/completions`,
      {
        method: "POST",
        headers: {
          authorization: "Bearer " + key,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: "public",
          messages: [{ role: "user", content: "big task" }],
          tools: [tool],
          stream: false,
        }),
      },
    );
    assert.equal(res.status, 422);
    assert.equal(calls, 1);
    const row = store.recent()[0] as any;
    const shape = JSON.parse(row.request_shape);
    assert.equal(row.error_reason, "invalid_json");
    assert.equal(shape.model_attempts, 1);
    assert.equal(shape.format_repairs ?? 0, 0);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    store.close();
  }
});
