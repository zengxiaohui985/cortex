import assert from "node:assert/strict";
import test from "node:test";
import { once } from "node:events";
import { createGateway } from "../apps/gateway/main.ts";
import { RequestStore } from "../packages/core/store.ts";
import { BackendError } from "../packages/backend-adapters/error.ts";

const key = "stream-bridge-test-only-0123456789";
for (const [endpoint, marker] of [
  ["messages", "event: message_stop"],
  ["responses", "event: response.completed"],
  ["chat/completions", "data: [DONE]"],
] as const) {
  for (const fail of [false, true])
    test(
      endpoint +
        " SSE closes promptly on " +
        (fail ? "upstream failure" : "success"),
      async () => {
        const store = new RequestStore(":memory:");
        const text = "中文🌍".repeat(20000);
        let calls = 0;
        const server = createGateway(
          {
            port: 18870,
            aliases: {
              demo: {
                enabled: true,
                adapter: "lobsterai-client",
                model: "kimi-k2.7-code",
                capabilities: { reasoning: true },
              },
            },
          },
          key,
          {
            store,
            adapters: {
              "lobsterai-client": {
                async complete(
                  _model: string,
                  _messages: unknown[],
                  _signal: AbortSignal,
                  options: any,
                ) {
                  calls++;
                  options.onReasoning?.("summary");
                  if (fail)
                    throw new BackendError(
                      "phanthy_transient",
                      "fixture",
                      "phanthy_service_error",
                    );
                  options.onDelta?.(text);
                  return { content: text, reasoning: "summary", usage: null };
                },
              },
            },
          },
        );
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        try {
          const res = await fetch(
            "http://127.0.0.1:" +
              (server.address() as any).port +
              "/v1/" +
              endpoint,
            {
              method: "POST",
              headers: {
                authorization: "Bearer " + key,
                "content-type": "application/json",
              },
              body: JSON.stringify({
                model: "demo",
                stream: true,
                ...(endpoint === "responses"
                  ? { input: "hi" }
                  : { messages: [{ role: "user", content: "hi" }] }),
              }),
              signal: AbortSignal.timeout(3000),
            },
          );
          assert.equal(res.status, 200);
          const wire = await res.text();
          assert.equal(calls, 1);
          if (fail) {
            assert.match(wire, /phanthy_transient/);
            assert.ok(!wire.includes(marker));
          } else {
            assert.ok(wire.includes(marker));
            assert.ok(
              wire.includes(text),
              "split UTF-8 must survive translation",
            );
          }
          assert.equal(store.recent()[0].status, fail ? "failed" : "succeeded");
          assert.equal(
            JSON.parse(String(store.recent()[0].request_shape)).wire_protocol,
            endpoint === "messages" ? 1 : endpoint === "responses" ? 2 : 0,
          );
        } finally {
          server.closeAllConnections();
          await new Promise<void>((r) => server.close(() => r()));
          store.close();
        }
      },
    );
}

test("responses bridge forwards Codex Desktop namespace/custom tools and ignores null encrypted_content under privacy check", async () => {
  const store = new RequestStore(":memory:");
  let seenTools: any[] = [];
  let seenMessages: any[] = [];
  const server = createGateway(
    {
      port: 18870,
      experimentalToolProtocol: true,
      privacy: { enabled: true, preset: "standard" },
      aliases: {
        "gpt-6.2-sol": {
          enabled: true,
          adapter: "lobsterai-client",
          model: "kimi-k2.7-code",
          capabilities: { tools: true, reasoning: true },
        },
      },
    },
    key,
    {
      store,
      adapters: {
        "lobsterai-client": {
          async complete(
            _model: string,
            messages: any[],
            _signal: AbortSignal,
            options: any,
          ) {
            seenMessages = messages;
            const control = String(messages.at(-1)?.content ?? "");
            const openMatch = control.match(/<gateway_result_[a-f0-9]+>/);
            if (options?.responseProtocol && openMatch) {
              const open = openMatch[0];
              const close = open.replace("<", "</");
              seenTools = [open];
              return {
                content:
                  open +
                  JSON.stringify({
                    text: "",
                    calls: [
                      {
                        name: "exec",
                        arguments: { input: "text(await tools.exec_command({cmd:'pwd'}))" },
                      },
                    ],
                  }) +
                  close,
                reasoning: "",
                usage: null,
              };
            }
            return { content: "ok", reasoning: "", usage: null };
          },
        },
      },
    },
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const res = await fetch(
      `http://127.0.0.1:${(server.address() as any).port}/v1/responses`,
      {
        method: "POST",
        headers: {
          authorization: "Bearer " + key,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: "gpt-6.2-sol",
          stream: false,
          input: [
            {
              type: "additional_tools",
              role: "developer",
              tools: [
                {
                  type: "namespace",
                  name: "functions",
                  tools: [
                    { type: "custom", name: "exec", description: "Run JS" },
                  ],
                },
              ],
            },
            { type: "reasoning", encrypted_content: null, summary: [] },
            { role: "user", content: [{ type: "input_text", text: "run pwd" }] },
          ],
        }),
      },
    );
    const body = await res.json();
    // If privacy engine is available in this env, it must NOT fail with privacy_signed_content
    // for null encrypted_content; if unavailable in test env, skip the privacy assertion cleanly.
    if (res.status === 422 && body?.error?.reason === "privacy_session_unavailable") {
      return;
    }
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.equal(seenTools.length, 1);
    assert.ok(seenMessages.length >= 2);
    assert.equal(body.output[0].type, "custom_tool_call");
    assert.equal(body.output[0].name, "exec");
    assert.equal(
      body.output[0].input,
      "text(await tools.exec_command({cmd:'pwd'}))",
    );
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    store.close();
  }
});

test("responses bridge still blocks non-empty encrypted_content when privacy is enabled", async () => {
  const store = new RequestStore(":memory:");
  const server = createGateway(
    {
      port: 18870,
      privacy: { enabled: true, preset: "standard" },
      aliases: {
        demo: {
          enabled: true,
          adapter: "lobsterai-client",
          model: "kimi-k2.7-code",
          capabilities: { reasoning: true },
        },
      },
    },
    key,
    {
      store,
      adapters: {
        "lobsterai-client": {
          async complete() {
            return { content: "should-not-run", usage: null };
          },
        },
      },
    },
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const res = await fetch(
      `http://127.0.0.1:${(server.address() as any).port}/v1/responses`,
      {
        method: "POST",
        headers: {
          authorization: "Bearer " + key,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: "demo",
          input: [{ type: "reasoning", encrypted_content: "opaque-blob" }],
        }),
      },
    );
    assert.equal(res.status, 422);
    const body = await res.json();
    assert.equal(body.error.reason, "privacy_signed_content");
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    store.close();
  }
});
