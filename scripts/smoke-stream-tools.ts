import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { createGateway } from "../apps/gateway/main.ts";
const config = JSON.parse(
  await readFile(process.env.GATEWAY_CONFIG ?? "config.local.json", "utf8"),
);
const key = randomBytes(32).toString("hex"),
  server = createGateway(config, key);
server.listen(0, "127.0.0.1");
await once(server, "listening");
const port = (server.address() as any).port,
  results: any[] = [];
const tool = {
  type: "function",
  function: {
    name: "caller_nonce",
    description: "Return a caller-owned random nonce. Do not invent it.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
  },
};
async function call(model: string, messages: any[], required = false) {
  const start = performance.now();
  let first: number | null = null,
    pending = "",
    done = false,
    finish: string | null = null;
  const message: any = { role: "assistant", content: "" };
  const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${key}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model,
      messages,
      tools: [tool],
      stream: true,
      ...(required
        ? { tool_choice: "required", parallel_tool_calls: false }
        : {}),
    }),
    signal: AbortSignal.timeout(180000),
  });
  if (response.status !== 200) throw new Error(`HTTP ${response.status}`);
  const decoder = new TextDecoder();
  for await (const bytes of response.body!) {
    pending += decoder.decode(bytes, { stream: true });
    let newline: number;
    while ((newline = pending.indexOf("\n")) >= 0) {
      const line = pending.slice(0, newline);
      pending = pending.slice(newline + 1);
      if (line === "data: [DONE]") {
        done = true;
        continue;
      }
      if (!line.startsWith("data: {")) continue;
      const chunk = JSON.parse(line.slice(6));
      assert.equal(chunk.model, model);
      const choice = chunk.choices[0],
        delta = choice.delta;
      if (delta.content || delta.tool_calls?.length)
        first ??= performance.now() - start;
      if (delta.content) message.content += delta.content;
      if (delta.tool_calls)
        message.tool_calls = delta.tool_calls.map(
          ({ index, ...value }: any) => value,
        );
      finish = choice.finish_reason ?? finish;
    }
  }
  assert.equal(done, true);
  assert.equal(finish, required ? "tool_calls" : "stop");
  return {
    message,
    firstContentMs: Math.round(first ?? -1),
    totalMs: Math.round(performance.now() - start),
  };
}
try {
  for (const [model, route] of Object.entries(config.aliases) as [
    string,
    any,
  ][]) {
    if (!route.enabled || !route.capabilities?.tools) continue;
    const messages: any[] = [
      {
        role: "user",
        content:
          "Call caller_nonce exactly once, then reply only with the nonce it returns. Do not fabricate the value.",
      },
    ];
    const first = await call(model, messages, true);
    assert.equal(first.message.tool_calls?.length, 1);
    assert.equal(first.message.tool_calls[0].function.name, "caller_nonce");
    const nonce = randomBytes(12).toString("hex");
    messages.push(first.message, {
      role: "tool",
      tool_call_id: first.message.tool_calls[0].id,
      content: nonce,
    });
    const second = await call(model, messages);
    assert.equal(second.message.content.trim(), nonce);
    assert.ok(!second.message.tool_calls?.length);
    const result = {
      model,
      effort: route.effort ?? "backend default",
      passed: true,
      rounds: [
        { firstContentMs: first.firstContentMs, totalMs: first.totalMs },
        { firstContentMs: second.firstContentMs, totalMs: second.totalMs },
      ],
    };
    results.push(result);
    console.log(JSON.stringify(result));
  }
} finally {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}
if (process.env.GATEWAY_SMOKE_REPORT)
  await writeFile(
    process.env.GATEWAY_SMOKE_REPORT,
    JSON.stringify(
      {
        date: "2026-11-27",
        scope: "local HTTP SSE; client-owned tool roundtrip",
        results,
      },
      null,
      2,
    ) + "\n",
  );
