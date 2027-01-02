import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildToolEnvelopeReminder,
  buildToolEnvelopeSystemPrompt,
  createCortexToolStreamParser,
  detectDegenerateLoop,
  formatToolCallsAsEnvelope,
  parseToolEnvelopeResponse,
  stripStrayDsmlWrappers,
} from "@cortex/protocol";

describe("tool-envelope protocol helper", () => {
  it("builds <cortex_tool> instructions warning against native <tool_call>", () => {
    const prompt = buildToolEnvelopeSystemPrompt([
      { name: "read_file", description: "Read a file", parameters: { type: "object" } },
    ]);
    assert.ok(prompt.includes("<cortex_tool>"));
    assert.ok(prompt.includes("ZERO native tools registered"));
    assert.ok(prompt.includes("DO NOT invoke any native function call"));
    assert.ok(!prompt.includes("｜DSML｜"));
    assert.ok(!buildToolEnvelopeReminder().includes("｜DSML｜"));
    assert.ok(!prompt.includes("gateway_result_"));
    assert.ok(!prompt.includes("gateway_text_"));
    assert.ok(prompt.includes("plain text without <cortex_tool> tags"));

    const reqPrompt = buildToolEnvelopeSystemPrompt(
      [{ name: "read_file", parameters: { type: "object" } }],
      "required",
    );
    assert.ok(reqPrompt.includes("MUST request at least one client tool"));

    const forcedPrompt = buildToolEnvelopeSystemPrompt(
      [{ name: "read_file", parameters: { type: "object" } }],
      { type: "function", function: { name: "read_file" } },
    );
    assert.ok(forcedPrompt.includes('MUST request "read_file"'));
    assert.ok(buildToolEnvelopeReminder().includes("<cortex_tool>"));

    const formatted = formatToolCallsAsEnvelope([
      { id: "c1", name: "read_file", arguments: '{"path":"a.ts"}' },
    ]);
    assert.equal(formatted, '<cortex_tool>{"name":"read_file","arguments":{"path":"a.ts"}}</cortex_tool>');
    const roundTrip = parseToolEnvelopeResponse(formatted, ["read_file"]);
    assert.equal(roundTrip.calls.length, 1);
    assert.equal(roundTrip.calls[0].name, "read_file");
    assert.deepEqual(JSON.parse(roundTrip.calls[0].arguments), { path: "a.ts" });
  });

  it("parses <cortex_tool> and JSON <tool_call> blocks including fenced and parallel calls", () => {
    const cortexParsed = parseToolEnvelopeResponse(
      'Searching.\n```json\n<cortex_tool>{"name":"websearch","arguments":{"query":"tibo"}}</cortex_tool>\n```\n<cortex_tool>{"name":"webfetch","arguments":{"url":"https://example.com"}}</cortex_tool>',
      ["websearch", "webfetch"],
    );
    assert.equal(cortexParsed.text, "Searching.");
    assert.equal(cortexParsed.calls.length, 2);
    assert.equal(cortexParsed.calls[0].name, "websearch");
    assert.deepEqual(JSON.parse(cortexParsed.calls[0].arguments), { query: "tibo" });
    assert.equal(cortexParsed.calls[1].name, "webfetch");
    assert.deepEqual(JSON.parse(cortexParsed.calls[1].arguments), { url: "https://example.com" });
    assert.notEqual(cortexParsed.calls[0].id, cortexParsed.calls[1].id);

    const parsed = parseToolEnvelopeResponse(
      'Checking files.\n```xml\n<tool_call>{"name":"read_file","arguments":{"path":"a.ts"}}</tool_call>\n```\n<tool_call>{"name":"list_dir","arguments":{"path":"src"}}</tool_call>',
      ["read_file", "list_dir"],
    );
    assert.equal(parsed.text, "Checking files.");
    assert.equal(parsed.calls.length, 2);
    assert.equal(parsed.calls[0].name, "read_file");
    assert.deepEqual(JSON.parse(parsed.calls[0].arguments), { path: "a.ts" });
    assert.equal(parsed.calls[1].name, "list_dir");
    assert.deepEqual(JSON.parse(parsed.calls[1].arguments), { path: "src" });
    assert.notEqual(parsed.calls[0].id, parsed.calls[1].id);
  });

  it("parses XML <function=...><parameter=...> blocks with omitted closing tags", () => {
    const searchRes = parseToolEnvelopeResponse(
      '我来搜索一下相关信息。 <tool_call><function=ToolSearch><parameter=tool_names>["WebSearch", "WebFetch"]</tool_call>',
      ["ToolSearch", "DeferExecuteTool"],
    );
    assert.equal(searchRes.text, "我来搜索一下相关信息。");
    assert.equal(searchRes.calls.length, 1);
    assert.equal(searchRes.calls[0].name, "ToolSearch");
    assert.deepEqual(JSON.parse(searchRes.calls[0].arguments), {
      tool_names: ["WebSearch", "WebFetch"],
    });

    const deferRes = parseToolEnvelopeResponse(
      '抱歉，刚才的搜索没有执行成功，我现在重新搜索。 <tool_call><function=DeferExecuteTool><parameter=params>{"query": "Twitter X viral creator Tibo who is he"}<parameter=toolName>WebSearch</tool_call>',
      ["ToolSearch", "DeferExecuteTool"],
    );
    assert.equal(deferRes.text, "抱歉，刚才的搜索没有执行成功，我现在重新搜索。");
    assert.equal(deferRes.calls.length, 1);
    assert.equal(deferRes.calls[0].name, "DeferExecuteTool");
    assert.deepEqual(JSON.parse(deferRes.calls[0].arguments), {
      params: { query: "Twitter X viral creator Tibo who is he" },
      toolName: "WebSearch",
    });

    const closedXml = parseToolEnvelopeResponse(
      "<tool_call><function=read_file><parameter=path>src/a.ts</parameter></function></tool_call>",
      ["read_file"],
    );
    assert.equal(closedXml.text, "");
    assert.equal(closedXml.calls.length, 1);
    assert.equal(closedXml.calls[0].name, "read_file");
    assert.deepEqual(JSON.parse(closedXml.calls[0].arguments), { path: "src/a.ts" });
  });

  it("parses Anthropic-style <invoke> tags and respects declared tool whitelist", () => {
    const invokeRes = parseToolEnvelopeResponse(
      '<function_calls><invoke name="read_file"><parameter name="path">a.ts</parameter></invoke></function_calls>',
      ["read_file"],
    );
    assert.equal(invokeRes.text, "");
    assert.equal(invokeRes.calls.length, 1);
    assert.equal(invokeRes.calls[0].name, "read_file");
    assert.deepEqual(JSON.parse(invokeRes.calls[0].arguments), { path: "a.ts" });

    const undeclaredRaw = '<tool_call>{"name":"evil_undeclared","arguments":{}}</tool_call>';
    const blocked = parseToolEnvelopeResponse(undeclaredRaw, ["read_file"]);
    assert.equal(blocked.calls.length, 0);
    assert.equal(blocked.text, undeclaredRaw);

    const plain = parseToolEnvelopeResponse("你好世界，没有工具调用。", ["read_file"]);
    assert.equal(plain.text, "你好世界，没有工具调用。");
    assert.equal(plain.calls.length, 0);

    // DeepSeek DSML variant wrapping <cortex_tool> JSON inside <｜｜DSML｜｜ invoke name="cortex_tool">...</｜｜DSML｜｜ parameter>
    const dsmlWrapped = [
      "<｜｜DSML｜｜ calls>",
      '<｜｜DSML｜｜ invoke name="cortex_tool">{"name":"read","arguments":{"path":"/Users/zengxiaohui/tongban/project/project_back_sh_ybsl/src/main/java/com/tongtech/smzy/born/service/SocialService.java","offset":389,"limit":240}}</｜｜DSML｜｜ parameter>',
      "</｜｜DSML｜｜ invoke>",
      "</｜｜DSML｜｜ calls>",
    ].join("\n");
    const dsmlRes = parseToolEnvelopeResponse(dsmlWrapped, ["read"]);
    assert.equal(dsmlRes.text, "");
    assert.equal(dsmlRes.calls.length, 1);
    assert.equal(dsmlRes.calls[0].name, "read");
    assert.deepEqual(JSON.parse(dsmlRes.calls[0].arguments), {
      path: "/Users/zengxiaohui/tongban/project/project_back_sh_ybsl/src/main/java/com/tongtech/smzy/born/service/SocialService.java",
      offset: 389,
      limit: 240,
    });

    // Standard DeepSeek DSML parameter form (preserving string="true" on numeric strings)
    const dsmlParams = [
      "准备检索代码。",
      "<｜DSML｜function_calls>",
      '<｜DSML｜invoke name="grep">',
      '<｜DSML｜parameter name="pattern" string="true">00789</｜DSML｜parameter>',
      '<｜DSML｜parameter name="limit" string="false">50</｜DSML｜parameter>',
      "</｜DSML｜invoke>",
      "<|DSML|invoke name=\"read\">",
      "<|DSML|parameter name=\"path\" string=\"true\">src/main.java</|DSML|parameter>",
      "</｜DSML｜function_calls>",
    ].join("\n");
    const dsmlParamRes = parseToolEnvelopeResponse(dsmlParams, ["grep", "read"]);
    assert.equal(dsmlParamRes.text, "准备检索代码。");
    assert.equal(dsmlParamRes.calls.length, 2);
    assert.equal(dsmlParamRes.calls[0].name, "grep");
    assert.deepEqual(JSON.parse(dsmlParamRes.calls[0].arguments), {
      pattern: "00789",
      limit: 50,
    });
    assert.equal(dsmlParamRes.calls[1].name, "read");
    assert.deepEqual(JSON.parse(dsmlParamRes.calls[1].arguments), { path: "src/main.java" });

    // Undeclared tool inside DSML wrapper must still be rejected
    const dsmlBlocked = parseToolEnvelopeResponse(dsmlWrapped, ["write"]);
    assert.equal(dsmlBlocked.calls.length, 0);
    assert.equal(dsmlBlocked.text, dsmlWrapped);

    // Even with empty declared list, wrapper name "cortex_tool" unwraps cleanly instead of emitting a fake tool named "cortex_tool"
    const dsmlUnwrappedEmpty = parseToolEnvelopeResponse(dsmlWrapped, []);
    assert.equal(dsmlUnwrappedEmpty.calls.length, 1);
    assert.equal(dsmlUnwrappedEmpty.calls[0].name, "read");

    // Parameterized DSML wrapper form (`name="cortex_tool"` + `<｜DSML｜parameter name="name">` + `arguments`)
    const dsmlParamWrapped = [
      "<｜DSML｜calls>",
      '<｜DSML｜invoke name="cortex_tool">',
      '<｜DSML｜parameter name="name" string="true">read</｜DSML｜parameter>',
      '<｜DSML｜parameter name="arguments" string="false">{"path":"/a.java","offset":1}</｜DSML｜parameter>',
      "</｜DSML｜invoke>",
      "</｜DSML｜calls>",
    ].join("\n");
    const dsmlParamWrappedRes = parseToolEnvelopeResponse(dsmlParamWrapped, ["read"]);
    assert.equal(dsmlParamWrappedRes.text, "");
    assert.equal(dsmlParamWrappedRes.calls.length, 1);
    assert.equal(dsmlParamWrappedRes.calls[0].name, "read");
    assert.deepEqual(JSON.parse(dsmlParamWrappedRes.calls[0].arguments), {
      path: "/a.java",
      offset: 1,
    });
  });

  it("allows 3 parallel calls and detects real degenerate loops for both tags", () => {
    const threeParallel = [
      '<cortex_tool>{"name":"a","arguments":{"i":1}}</cortex_tool>',
      '<cortex_tool>{"name":"a","arguments":{"i":2}}</cortex_tool>',
      '<cortex_tool>{"name":"a","arguments":{"i":3}}</cortex_tool>',
    ].join("\n");
    assert.equal(detectDegenerateLoop("normal text\nline two"), null);
    assert.equal(detectDegenerateLoop(threeParallel), null);
    assert.ok(detectDegenerateLoop("<cortex_tool>\n<cortex_tool>\n<cortex_tool>\n<cortex_tool>\n<cortex_tool>"));
    assert.ok(detectDegenerateLoop("<tool_call>\n<tool_call>\n<tool_call>\n<tool_call>\n<tool_call>"));
    assert.ok(
      detectDegenerateLoop(
        Array.from({ length: 5 }, () => '<cortex_tool>{"name":"a","arguments":{}}</cortex_tool>').join("\n"),
      ),
    );
    assert.ok(
      detectDegenerateLoop(
        Array.from({ length: 5 }, () => '<tool_call>{"name":"a","arguments":{}}</tool_call>').join("\n"),
      ),
    );
    assert.ok(detectDegenerateLoop(Array.from({ length: 15 }, () => "stuck line").join("\n")));

    // 5 parallel DeepSeek DSML invokes without </｜｜DSML｜｜ invoke> must NOT false-positive as unclosed
    const fiveParallelDsml = [
      "<｜｜DSML｜｜ calls>",
      ...Array.from(
        { length: 5 },
        (_, i) =>
          `<｜｜DSML｜｜ invoke name="read">\n<｜｜DSML｜｜ parameter name="path" string="true">/tmp/f${i}.java</｜｜DSML｜｜ parameter>`,
      ),
      "</｜｜DSML｜｜ calls>",
    ].join("\n");
    assert.equal(detectDegenerateLoop(fiveParallelDsml), null);

    // Valid DSML invoke followed by 15 repeated wrapper lines is tolerated so parser can strip them,
    // while 15 wrapper lines with NO invoke is still caught as a degenerate loop.
    const dsmlWithTrailingNoise = [
      "<｜｜DSML｜｜ calls>",
      '<｜｜DSML｜｜ invoke name="read">',
      '<｜｜DSML｜｜ parameter name="path" string="true">/tmp/a.java</｜｜DSML｜｜ parameter>',
      "</｜｜DSML｜｜ calls>",
      ...Array.from({ length: 15 }, () => "<｜｜DSML｜｜ calls>"),
    ].join("\n");
    assert.equal(detectDegenerateLoop(dsmlWithTrailingNoise), null);
    assert.ok(
      detectDegenerateLoop(Array.from({ length: 15 }, () => "<｜｜DSML｜｜ calls>").join("\n")),
    );
    // 5 identical DSML tool calls are caught uniformly by dialect-agnostic call deduplication
    const fiveIdenticalDsml = [
      "<｜｜DSML｜｜ calls>",
      ...Array.from(
        { length: 5 },
        () =>
          '<｜｜DSML｜｜ invoke name="read">\n<｜｜DSML｜｜ parameter name="path" string="true">/tmp/same.java</｜｜DSML｜｜ parameter>',
      ),
      "</｜｜DSML｜｜ calls>",
    ].join("\n");
    assert.ok(detectDegenerateLoop(fiveIdenticalDsml));
  });

  it("classifies primary vs fallback_clean vs degraded health and parses GLM arg_key/arg_value fallback", () => {
    const primaryTool = parseToolEnvelopeResponse(
      '<cortex_tool>{"name":"read","arguments":{"path":"a.ts"}}</cortex_tool>',
      ["read"],
    );
    assert.equal(primaryTool.health, "primary");
    assert.equal(primaryTool.calls.length, 1);

    const primaryPlain = parseToolEnvelopeResponse("普通文本回答。", ["read"]);
    assert.equal(primaryPlain.health, "primary");
    assert.equal(primaryPlain.calls.length, 0);

    const cleanToolCall = parseToolEnvelopeResponse(
      '<tool_call>{"name":"read","arguments":{"path":"a.ts"}}</tool_call>',
      ["read"],
    );
    assert.equal(cleanToolCall.health, "fallback_clean");

    const glmFallback = parseToolEnvelopeResponse(
      "<tool_call>read<arg_key>path</arg_key><arg_value>src/Main.java</arg_value><arg_key>limit</arg_key><arg_value>120</arg_value></tool_call>",
      ["read"],
    );
    assert.equal(glmFallback.health, "fallback_clean");
    assert.equal(glmFallback.text, "");
    assert.equal(glmFallback.calls.length, 1);
    assert.equal(glmFallback.calls[0].name, "read");
    assert.deepEqual(JSON.parse(glmFallback.calls[0].arguments), {
      path: "src/Main.java",
      limit: 120,
    });

    const cleanDsml = parseToolEnvelopeResponse(
      [
        "<｜DSML｜function_calls>",
        '<｜DSML｜invoke name="read">',
        '<｜DSML｜parameter name="path" string="true">a.java</｜DSML｜parameter>',
        "</｜DSML｜invoke>",
        "</｜DSML｜function_calls>",
      ].join("\n"),
      ["read"],
    );
    assert.equal(cleanDsml.health, "fallback_clean");
    assert.equal(cleanDsml.text, "");
    assert.equal(cleanDsml.calls.length, 1);
  });

  it("strips unbalanced/repeated DSML calls wrappers and repairs missing '</' on DSML parameter closes", () => {
    // Exact production pattern from WorkBuddy CN DeepSeek V4.1 Flash:
    // omitted </invoke>, missing '</' before '｜｜DSML｜｜ parameter>', and 10+ repeated <｜｜DSML｜｜ calls>
    const raw = [
      "",
      "<｜｜DSML｜｜ calls>",
      '<｜｜DSML｜｜ invoke name="grep">',
      '<｜｜DSML｜｜ parameter name="pattern" string="true">@RequestMapping|@PostMapping</｜｜DSML｜｜ parameter>',
      '<｜｜DSML｜｜ parameter name="path" string="true">/src/BornController.java｜｜DSML｜｜ parameter>',
      '<｜｜DSML｜｜ parameter name="limit" string="false">60｜｜DSML｜｜ parameter>',
      "</｜｜DSML｜｜ calls>",
      "<｜｜DSML｜｜ calls>",
      "</｜｜DSML｜｜ calls>",
      "<｜｜DSML｜｜ calls>",
      "<｜｜DSML｜｜ calls>",
      "<｜｜DSML｜｜ calls>",
      "<｜｜DSML｜｜ calls>",
      "</｜｜DSML｜｜ calls>",
    ].join("\n");
    const parsed = parseToolEnvelopeResponse(raw, ["grep", "read"]);
    assert.equal(parsed.health, "degraded");
    assert.equal(parsed.text, "");
    assert.equal(parsed.calls.length, 1);
    assert.equal(parsed.calls[0].name, "grep");
    assert.deepEqual(JSON.parse(parsed.calls[0].arguments), {
      pattern: "@RequestMapping|@PostMapping",
      path: "/src/BornController.java",
      limit: 60,
    });

    // Double closing </｜｜DSML｜｜ calls> must leave zero text residue
    const doubleClose = [
      "<｜｜DSML｜｜ calls>",
      '<｜｜DSML｜｜ invoke name="glob">',
      '<｜｜DSML｜｜ parameter name="pattern" string="true">**/*.java</｜｜DSML｜｜ parameter>',
      "</｜｜DSML｜｜ calls>",
      "</｜｜DSML｜｜ calls>",
    ].join("\n");
    const doubleParsed = parseToolEnvelopeResponse(doubleClose, ["glob"]);
    assert.equal(doubleParsed.health, "degraded");
    assert.equal(doubleParsed.text, "");
    assert.equal(doubleParsed.calls.length, 1);
    assert.deepEqual(JSON.parse(doubleParsed.calls[0].arguments), { pattern: "**/*.java" });

    // Stray DSML wrapper lines on a plain-text turn (from poisoned history) are stripped,
    // while inline prose mentions and fenced code blocks remain intact.
    const strayPlain = parseToolEnvelopeResponse(
      "<｜｜DSML｜｜ calls>\n<｜｜DSML｜｜ calls> <｜｜DSML｜｜ calls>\n\n最终结论如下。",
      ["read"],
    );
    assert.equal(strayPlain.health, "degraded");
    assert.equal(strayPlain.calls.length, 0);
    assert.equal(strayPlain.text, "最终结论如下。");

    const proseMention = "原因是 `<｜｜DSML｜｜ calls>` 标签未剥离。\n```xml\n<｜｜DSML｜｜ calls>\n```";
    assert.equal(stripStrayDsmlWrappers(proseMention), proseMention);

    // Fused consecutive DSML parameter tags (dropped `</...>\n<` or `>\n<` seen in real DeepSeek traces)
    const fusedParams = [
      "<｜｜DSML｜｜ calls>",
      '<｜｜DSML｜｜ invoke name="read">',
      '<｜｜DSML｜｜ parameter name="path" string="true">/src/FlowService.java｜｜DSML｜｜ parameter name="offset" string="false">100</｜｜DSML｜｜ parameter>',
      '<｜｜DSML｜｜ parameter name="limit" string="false">80</｜｜DSML｜｜ parameter>',
      "</｜｜DSML｜｜ invoke>",
      '<｜｜DSML｜｜ invoke name="read">',
      '<｜｜DSML｜｜ parameter name="path" string="true">/src/SubmitManager.java</｜｜DSML｜｜ parameter name="offset" string="false">130</｜｜DSML｜｜ parameter>',
      '<｜｜DSML｜｜ parameter name="limit" string="false">70</｜｜DSML｜｜ parameter>',
      "</｜｜DSML｜｜ invoke>",
      "</｜｜DSML｜｜ calls>",
    ].join("\n");
    const fusedRes = parseToolEnvelopeResponse(fusedParams, ["read"]);
    assert.equal(fusedRes.health, "degraded");
    assert.equal(fusedRes.text, "");
    assert.equal(fusedRes.calls.length, 2);
    assert.deepEqual(JSON.parse(fusedRes.calls[0].arguments), {
      path: "/src/FlowService.java",
      offset: 100,
      limit: 80,
    });
    assert.deepEqual(JSON.parse(fusedRes.calls[1].arguments), {
      path: "/src/SubmitManager.java",
      offset: 130,
      limit: 70,
    });
  });

  it("tolerates raw control characters inside JSON strings and streams <cortex_tool> cleanly", () => {
    const withNewline =
      'Dispatching\n<cortex_tool>{"name":"task","arguments":{"description":"fix","prompt":"line1\nline2\tindented"}}</cortex_tool>';
    const reparsed = parseToolEnvelopeResponse(withNewline, ["task"]);
    assert.equal(reparsed.text, "Dispatching");
    assert.equal(reparsed.calls.length, 1);
    assert.equal(reparsed.calls[0].name, "task");
    assert.deepEqual(JSON.parse(reparsed.calls[0].arguments), {
      description: "fix",
      prompt: "line1\nline2\tindented",
    });

    // Streaming parser splits `<cortex_tool>` across chunk boundaries while passing plain text & <tool_call> through
    const parser = createCortexToolStreamParser(["task"]);
    const chunks = [
      "Init <cortex_tool_foo>bar</cortex_tool_foo> ",
      "<tool_call>{\"name\":\"task\",\"arguments\":{}}</tool_call>\n",
      "Calling <cor",
      "tex_tool>{\"name\":\"task\",\"arguments\":{\"prompt\":\"a\nb\"",
      ",\"subagent_type\":\"dev\"}}</cortex_to",
      "ol> done.",
    ];
    const emitted = chunks.flatMap((c) => parser.push(c));
    emitted.push(...parser.flush());

    const textCombined = emitted
      .filter((e): e is { type: "text_delta"; text: string } => e.type === "text_delta")
      .map((e) => e.text)
      .join("");
    const toolCalls = emitted
      .filter((e) => e.type === "tool_call")
      .map((e) => (e as { type: "tool_call"; call: { name: string; arguments: string } }).call);

    assert.equal(
      textCombined,
      'Init <cortex_tool_foo>bar</cortex_tool_foo> <tool_call>{"name":"task","arguments":{}}</tool_call>\nCalling  done.',
    );
    assert.equal(toolCalls.length, 1);
    assert.equal(toolCalls[0].name, "task");
    assert.deepEqual(JSON.parse(toolCalls[0].arguments), {
      prompt: "a\nb",
      subagent_type: "dev",
    });

    // Undeclared tools & empty whitelists must never be intercepted
    const undeclaredParser = createCortexToolStreamParser(["read"]);
    const undeclaredOut = [
      ...undeclaredParser.push('<cortex_tool>{"name":"task","arguments":{}}</cortex_tool>'),
      ...undeclaredParser.flush(),
    ];
    assert.equal(undeclaredOut.length, 1);
    assert.deepEqual(undeclaredOut[0], {
      type: "text_delta",
      text: '<cortex_tool>{"name":"task","arguments":{}}</cortex_tool>',
    });

    const emptyParser = createCortexToolStreamParser([]);
    assert.deepEqual(
      emptyParser.push('<cortex_tool>{"name":"task","arguments":{}}</cortex_tool>'),
      [{ type: "text_delta", text: '<cortex_tool>{"name":"task","arguments":{}}</cortex_tool>' }],
    );

    // Unclosed tag flushes intact at stream end
    const unclosedParser = createCortexToolStreamParser(["task"]);
    const partial = unclosedParser.push("Hello <cortex_tool>{\"name\":\"task\"");
    const flushed = unclosedParser.flush();
    assert.deepEqual([...partial, ...flushed], [
      { type: "text_delta", text: "Hello " },
      { type: "text_delta", text: '<cortex_tool>{"name":"task"' },
    ]);
  });
});
