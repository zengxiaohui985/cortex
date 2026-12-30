import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { CanonicalEvent } from "@cortex/contracts";
import {
  createAnthropicSseEncoder,
  createOpenAIResponsesSseEncoder,
  decodeAnthropicMessagesRequest,
  decodeOpenAIResponsesRequest,
  encodeAnthropicMessage,
  encodeOpenAIResponsesResult,
} from "@cortex/protocol";

describe("Anthropic /v1/messages & OpenAI /v1/responses protocols", () => {
  it("decodes Anthropic tool_use, tool_result, image, tool_choice and validates max_tokens", () => {
    assert.throws(
      () =>
        decodeAnthropicMessagesRequest({
          model: "claude-test",
          max_tokens: 0,
          messages: [{ role: "user", content: "hi" }],
        }),
      /max_tokens/,
    );

    const req = decodeAnthropicMessagesRequest({
      model: "claude-test",
      max_tokens: 1024,
      system: "You are helpful",
      tools: [
        {
          name: "read_file",
          description: "Reads a file",
          input_schema: { type: "object", properties: { path: { type: "string" } } },
        },
      ],
      tool_choice: { type: "tool", name: "read_file" },
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "Check this" },
            { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
          ],
        },
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "hmm" },
            { type: "text", text: "Calling tool" },
            { type: "tool_use", id: "toolu_1", name: "read_file", input: { path: "a.ts" } },
          ],
        },
        {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "file-body" }],
        },
      ],
    });

    assert.equal(req.systemText, undefined);
    assert.equal(req.messages[0].role, "system");
    assert.equal(req.messages[0].content, "You are helpful");
    assert.ok(Array.isArray(req.messages[1].content));
    assert.equal(req.messages[2].role, "assistant");
    assert.equal(req.messages[2].reasoningContent, "hmm");
    assert.equal(req.messages[2].toolCalls?.[0].name, "read_file");
    assert.equal(req.messages[3].role, "tool");
    assert.equal(req.messages[3].toolCallId, "toolu_1");
    assert.equal(req.messages[3].content, "file-body");
    assert.deepEqual(req.toolChoice, { type: "function", function: { name: "read_file" } });
  });

  it("encodes Anthropic non-streaming & SSE responses with thinking, text, and tool_use (no [DONE])", () => {
    const events: CanonicalEvent[] = [
      { type: "reasoning_delta", text: "thinking..." },
      { type: "text_delta", text: "Let me check." },
      { type: "tool_call", call: { id: "toolu_9", name: "get_time", arguments: '{"tz":"UTC"}' } },
      { type: "usage", usage: { promptTokens: 10, completionTokens: 20, totalTokens: 30, cachedTokens: 5 } },
      { type: "done", finishReason: "tool_calls" },
    ];

    const nonStream = encodeAnthropicMessage("abc123", "my-route", events) as {
      id: string;
      stop_reason: string;
      content: Array<Record<string, unknown>>;
      usage: Record<string, number>;
    };
    assert.equal(nonStream.id, "msg_abc123");
    assert.equal(nonStream.stop_reason, "tool_use");
    assert.equal(nonStream.content[0].type, "thinking");
    assert.equal(nonStream.content[0].signature, "");
    assert.equal(nonStream.content[1].type, "text");
    assert.equal(nonStream.content[2].type, "tool_use");
    assert.deepEqual(nonStream.content[2].input, { tz: "UTC" });
    assert.equal(nonStream.usage.cache_read_input_tokens, 5);

    const enc = createAnthropicSseEncoder("abc123", "my-route");
    let sse = enc.start();
    for (const ev of events) sse += enc.push(ev);
    sse += enc.finish();

    assert.ok(sse.includes("event: message_start"));
    assert.ok(sse.includes("thinking_delta"));
    assert.ok(sse.includes("text_delta"));
    assert.ok(sse.includes('"type":"tool_use"'));
    assert.ok(sse.includes("input_json_delta"));
    assert.ok(sse.includes('"stop_reason":"tool_use"'));
    assert.ok(sse.includes("event: message_stop"));
    assert.ok(!sse.includes("[DONE]"));
  });

  it("decodes OpenAI Responses tools/function_call/output and rejects previous_response_id & unknown items", () => {
    assert.throws(
      () =>
        decodeOpenAIResponsesRequest({
          model: "codex-route",
          previous_response_id: "resp_prev",
          input: "hi",
        }),
      /previous_response_id/,
    );

    assert.throws(
      () =>
        decodeOpenAIResponsesRequest({
          model: "codex-route",
          input: [{ type: "mcp_call", name: "x" }],
        }),
      /mcp_call/,
    );

    const req = decodeOpenAIResponsesRequest({
      model: "codex-route",
      instructions: "Be concise",
      tools: [
        { type: "function", name: "ls", description: "list", parameters: { type: "object" } },
      ],
      input: [
        { type: "message", role: "user", content: [{ type: "input_text", text: "list files" }] },
        { type: "function_call", call_id: "fc_1", name: "ls", arguments: "{}" },
        { type: "function_call_output", call_id: "fc_1", output: "README.md" },
      ],
    });

    assert.equal(req.systemText, undefined);
    assert.equal(req.messages[0].role, "system");
    assert.equal(req.messages[1].role, "user");
    assert.equal(req.messages[1].content, "list files");
    assert.equal(req.messages[2].role, "assistant");
    assert.equal(req.messages[2].toolCalls?.[0].name, "ls");
    assert.equal(req.messages[3].role, "tool");
    assert.equal(req.messages[3].toolCallId, "fc_1");
    assert.equal(req.tools?.[0].name, "ls");
  });

  it("encodes OpenAI Responses non-streaming & SSE with reasoning, message, and function_call (no [DONE])", () => {
    const events: CanonicalEvent[] = [
      { type: "reasoning_delta", text: "plan" },
      { type: "text_delta", text: "Running tool" },
      { type: "tool_call", call: { id: "call_1", name: "ls", arguments: '{"dir":"."}' } },
      { type: "usage", usage: { promptTokens: 50, completionTokens: 15, totalTokens: 65, cachedTokens: 10 } },
      { type: "done", finishReason: "tool_calls" },
    ];

    const nonStream = encodeOpenAIResponsesResult("xyz789", "codex-route", events) as {
      id: string;
      status: string;
      output: Array<Record<string, unknown>>;
      usage: Record<string, unknown>;
    };
    assert.equal(nonStream.id, "resp_xyz789");
    assert.equal(nonStream.status, "completed");
    assert.equal(nonStream.output[0].type, "reasoning");
    assert.equal(nonStream.output[1].type, "message");
    assert.equal(nonStream.output[2].type, "function_call");
    assert.equal(nonStream.output[2].call_id, "call_1");

    const enc = createOpenAIResponsesSseEncoder("xyz789", "codex-route");
    let sse = enc.start();
    for (const ev of events) sse += enc.push(ev);
    sse += enc.finish();

    assert.ok(sse.includes("event: response.created"));
    assert.ok(sse.includes("event: response.reasoning_summary_text.delta"));
    assert.ok(sse.includes("event: response.output_text.delta"));
    assert.ok(sse.includes("event: response.function_call_arguments.delta"));
    assert.ok(sse.includes("event: response.completed"));
    assert.ok(!sse.includes("[DONE]"));
  });
});
