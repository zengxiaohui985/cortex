import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildToolEnvelopeReminder,
  buildToolEnvelopeSystemPrompt,
  detectDegenerateLoop,
  parseToolEnvelopeResponse,
} from "@cortex/protocol";

describe("tool-envelope protocol helper", () => {
  it("builds direct <tool_call> instructions and toolChoice directives", () => {
    const prompt = buildToolEnvelopeSystemPrompt([
      { name: "read_file", description: "Read a file", parameters: { type: "object" } },
    ]);
    assert.ok(prompt.includes("<tool_call>"));
    assert.ok(!prompt.includes("gateway_result_"));
    assert.ok(!prompt.includes("gateway_text_"));
    assert.ok(prompt.includes("plain text without <tool_call> tags"));

    const reqPrompt = buildToolEnvelopeSystemPrompt(
      [{ name: "read_file", parameters: { type: "object" } }],
      "required",
    );
    assert.ok(reqPrompt.includes("MUST invoke at least one available tool"));

    const forcedPrompt = buildToolEnvelopeSystemPrompt(
      [{ name: "read_file", parameters: { type: "object" } }],
      { type: "function", function: { name: "read_file" } },
    );
    assert.ok(forcedPrompt.includes('MUST invoke the tool "read_file"'));
    assert.ok(buildToolEnvelopeReminder().includes("<tool_call>"));
  });

  it("parses JSON <tool_call> blocks including fenced and parallel calls", () => {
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
  });

  it("allows 3 parallel <tool_call> blocks and detects real degenerate loops", () => {
    const threeParallel = [
      '<tool_call>{"name":"a","arguments":{"i":1}}</tool_call>',
      '<tool_call>{"name":"a","arguments":{"i":2}}</tool_call>',
      '<tool_call>{"name":"a","arguments":{"i":3}}</tool_call>',
    ].join("\n");
    assert.equal(detectDegenerateLoop("normal text\nline two"), null);
    assert.equal(detectDegenerateLoop(threeParallel), null);
    assert.ok(detectDegenerateLoop("<tool_call>\n<tool_call>\n<tool_call>\n<tool_call>\n<tool_call>"));
    assert.ok(
      detectDegenerateLoop(
        Array.from({ length: 5 }, () => '<tool_call>{"name":"a","arguments":{}}</tool_call>').join("\n"),
      ),
    );
    assert.ok(detectDegenerateLoop(Array.from({ length: 15 }, () => "stuck line").join("\n")));
  });
});
