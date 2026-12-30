import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildToolEnvelopeSystemPrompt,
  detectDegenerateLoop,
  parseToolEnvelopeResponse,
} from "@cortex/protocol";

describe("tool-envelope protocol helper", () => {
  it("builds nonce-scoped instructions and parses tool calls cleanly", () => {
    const prompt = buildToolEnvelopeSystemPrompt(
      [{ name: "read_file", description: "Read a file", parameters: { type: "object" } }],
      "abc123",
    );
    assert.ok(prompt.includes("gateway_result_abc123"));
    assert.ok(prompt.includes("gateway_text_abc123"));

    const parsed = parseToolEnvelopeResponse(
      '```xml\n<gateway_result_abc123>{"text":"Reading...","calls":[{"name":"read_file","arguments":{"path":"a.ts"}}]}</gateway_result_abc123>\n```',
      "abc123",
      ["read_file"],
    );
    assert.equal(parsed.text, "Reading...");
    assert.equal(parsed.calls.length, 1);
    assert.equal(parsed.calls[0].name, "read_file");
    assert.deepEqual(JSON.parse(parsed.calls[0].arguments), { path: "a.ts" });
    assert.equal(parsed.leakDetected, undefined);
  });

  it("extracts gateway_text envelope and flags native XML tool leaks", () => {
    const okText = parseToolEnvelopeResponse(
      "<gateway_text_xyz>你好世界</gateway_text_xyz>",
      "xyz",
      ["shell"],
    );
    assert.equal(okText.text, "你好世界");
    assert.equal(okText.calls.length, 0);

    const leaked = parseToolEnvelopeResponse("<tool_call>{\"name\":\"shell\"}</tool_call>", "xyz", [
      "shell",
    ]);
    assert.ok(leaked.leakDetected?.startsWith("native_tool_tag:"));
  });

  it("detects degenerate repeated tags and identical lines", () => {
    assert.equal(detectDegenerateLoop("normal text\nline two"), null);
    assert.ok(detectDegenerateLoop("<tool_call>\n<tool_call>\n<tool_call>"));
    assert.ok(detectDegenerateLoop(Array.from({ length: 15 }, () => "stuck line").join("\n")));
  });
});
