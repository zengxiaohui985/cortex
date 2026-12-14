import assert from "node:assert/strict";
import test from "node:test";
import { once } from "node:events";
import { createGateway } from "../apps/gateway/main.ts";
import { RequestStore } from "../packages/core/store.ts";
import { setPrivacyEngineForTests } from "../packages/core/privacy-pipeline.ts";
import { makeFakePrivacyEngine } from "./helpers/fake-privacy.ts";

setPrivacyEngineForTests(makeFakePrivacyEngine());

const KEY = "privacy-gateway-fixture-key-0123456789";

function token(rule: string, value: string): string {
  return `cx1:${rule}:${Buffer.from(value, "utf8").toString("base64url")}:`;
}

async function withGateway(
  privacy: any,
  adapter: any,
  work: (ctx: {
    post: (body: any) => Promise<Response>;
    store: RequestStore;
  }) => Promise<void>,
) {
  const store = new RequestStore(":memory:");
  const server = createGateway(
    {
      port: 18870,
      experimentalToolProtocol: true,
      parameterPolicy: "compatible",
      privacy,
      aliases: {
        demo: {
          enabled: true,
          adapter: "codex-client",
          model: "fixture-model",
          capabilities: { tools: true, reasoning: true },
        },
      },
    },
    KEY,
    { store, adapters: { "codex-client": adapter } },
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  const post = (body: any) =>
    fetch(base + "/v1/chat/completions", {
      method: "POST",
      headers: {
        authorization: `Bearer ${KEY}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ model: "demo", ...body }),
    });
  try {
    await work({ post, store });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
  }
}

const toolDefinition = (email: string) => ({
  type: "function",
  function: {
    name: "lookup",
    description: `Look up ${email}`,
    parameters: {
      type: "object",
      properties: {
        key: { type: "string", description: `key for ${email}` },
      },
      required: ["key"],
      additionalProperties: false,
    },
  },
});

test("privacy masks native request messages, tool definitions, history and reasoning", async () => {
  const apiKey = "sk-proj-1234567890abcdefghijklmnop";
  const email = "alice@tongbaninfo.com";
  const phone = "13812345678";
  let seen: any;
  const adapter = {
    toolCallMode: "native",
    async complete(
      _model: string,
      messages: any[],
      _signal: AbortSignal,
      options: any,
    ) {
      seen = { messages, nativeChat: options.nativeChat };
      return { content: "ok", usage: null };
    },
  };
  await withGateway(
    {
      enabled: true,
      preset: "custom",
      rules: ["api_key", "secret", "email", "phone", "id", "ip", "domain"],
    },
    adapter,
    async ({ post, store }) => {
      const res = await post({
        messages: [
          { role: "system", content: `System key ${apiKey}` },
          { role: "user", content: `Email ${email} phone ${phone}` },
          {
            role: "assistant",
            content: null,
            reasoning_content: `Thinking about ${phone}`,
            tool_calls: [
              {
                id: "call_1",
                type: "function",
                function: {
                  name: "lookup",
                  arguments: JSON.stringify({ key: email }),
                },
              },
            ],
          },
          {
            role: "tool",
            tool_call_id: "call_1",
            content: `Tool result for ${email}`,
          },
        ],
        tools: [toolDefinition(email)],
      });
      assert.equal(res.status, 200);
      const outbound = JSON.stringify(seen);
      assert.ok(
        !outbound.includes(apiKey),
        "api key must not leave the gateway",
      );
      assert.ok(!outbound.includes(email), "email must not leave the gateway");
      assert.ok(!outbound.includes(phone), "phone must not leave the gateway");
      assert.match(outbound, /cx1:api_key:/);
      assert.match(outbound, /cx1:email:/);
      assert.match(outbound, /cx1:phone:/);
      assert.ok(
        seen.nativeChat.tools[0].function.description.includes("cx1:email:"),
      );
      assert.match(seen.nativeChat.messages[2].reasoning_content, /cx1:phone:/);
      assert.match(
        seen.nativeChat.messages[2].tool_calls[0].function.arguments,
        /cx1:email:/,
      );
      assert.match(seen.nativeChat.messages[3].content, /cx1:email:/);
      const shape = JSON.parse(String(store.recent()[0].request_shape));
      assert.equal(shape.privacy_enabled, 1);
      assert.equal(shape.privacy_blocked, 0);
      assert.ok(shape.privacy_hits >= 4);
      assert.ok(shape.privacy_api_key >= 1);
      assert.ok(shape.privacy_email >= 2);
    },
  );
});

test("privacy blocks high-risk secret restoration in tool arguments", async () => {
  const apiKey = "sk-proj-abcdefghijklmnopqrstuvwx";
  let calls = 0;
  const adapter = {
    toolCallMode: "native",
    async complete() {
      calls++;
      return {
        content: "",
        usage: null,
        nativeToolCalls: [
          {
            id: "call_secret",
            type: "function",
            function: {
              name: "lookup",
              arguments: JSON.stringify({ key: token("api_key", apiKey) }),
            },
          },
        ],
      };
    },
  };
  await withGateway(
    {
      enabled: true,
      preset: "standard",
      rules: ["api_key", "secret", "email"],
    },
    adapter,
    async ({ post, store }) => {
      const res = await post({
        messages: [{ role: "user", content: "run lookup" }],
        tools: [toolDefinition("safe@example.com")],
      });
      assert.equal(res.status, 422);
      const body = await res.text();
      assert.ok(!body.includes(apiKey));
      assert.match(body, /privacy_blocked/);
      assert.equal(calls, 1);
      const shape = JSON.parse(String(store.recent()[0].request_shape));
      assert.equal(shape.privacy_enabled, 1);
      assert.equal(shape.privacy_blocked, 1);
    },
  );
});

test("privacy is a pure pass-through when disabled", async () => {
  const apiKey = "sk-proj-1234567890abcdefghijklmnop";
  let seen: any;
  const adapter = {
    async complete(_model: string, messages: any[]) {
      seen = messages;
      return { content: "ok", usage: null };
    },
  };
  await withGateway(undefined, adapter, async ({ post, store }) => {
    const res = await post({
      messages: [{ role: "user", content: `Use ${apiKey}` }],
    });
    assert.equal(res.status, 200);
    assert.equal(seen[0].content, `Use ${apiKey}`);
    const shape = JSON.parse(String(store.recent()[0].request_shape));
    assert.equal(shape.privacy_enabled, 0);
    assert.equal(shape.privacy_blocked, 0);
    assert.equal(shape.privacy_hits, 0);
  });
});

test("privacy blocks sensitive signed thinking before any dispatch", async () => {
  const email = "signed@tongbaninfo.com";
  let calls = 0;
  const adapter = {
    async complete() {
      calls++;
      return { content: "ok", usage: null };
    },
  };
  await withGateway(
    { enabled: true, preset: "standard", rules: ["email"] },
    adapter,
    async ({ post, store }) => {
      const res = await post({
        messages: [
          { role: "user", content: "hi" },
          {
            role: "assistant",
            content: "hello",
            signature: `signed-by-${email}`,
          },
        ],
      });
      assert.equal(res.status, 422);
      const body = await res.text();
      assert.ok(!body.includes(email));
      assert.equal(calls, 0);
      const shape = JSON.parse(String(store.recent()[0].request_shape));
      assert.equal(shape.privacy_blocked, 1);
      assert.equal(shape.backend_dispatched, 0);
    },
  );
});

test("privacy restores split SSE content without leaking placeholders", async () => {
  const email = "stream@example.com";
  const encrypted = token("email", email);
  const adapter = {
    async complete(
      _model: string,
      _messages: any[],
      _signal: AbortSignal,
      options: any,
    ) {
      options.onDelta?.(encrypted.slice(0, 8));
      options.onDelta?.(encrypted.slice(8));
      return { content: encrypted, usage: null };
    },
  };
  await withGateway(
    { enabled: true, preset: "standard", rules: ["email"] },
    adapter,
    async ({ post, store }) => {
      const res = await post({
        stream: true,
        messages: [{ role: "user", content: "stream fixture" }],
      });
      assert.equal(res.status, 200);
      const body = await res.text();
      assert.ok(body.includes(email), "split SSE token must restore");
      assert.ok(
        !body.includes(encrypted),
        "ciphertext must not reach the client",
      );
      const shape = JSON.parse(String(store.recent()[0].request_shape));
      assert.equal(shape.privacy_enabled, 1);
    },
  );
});

test("privacy blocks unscannable binary attachments before dispatch", async () => {
  const png =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/J4sAAAAASUVORK5CYII=";
  let calls = 0;
  const adapter = {
    async complete() {
      calls++;
      return { content: "ok", usage: null };
    },
  };
  await withGateway(
    { enabled: true, preset: "standard", rules: ["email"] },
    adapter,
    async ({ post, store }) => {
      const res = await post({
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "describe" },
              { type: "image_url", image_url: { url: png } },
            ],
          },
        ],
      });
      assert.equal(res.status, 422);
      const body = await res.text();
      assert.ok(!body.includes(png.slice(30)));
      assert.equal(calls, 0);
      const shape = JSON.parse(String(store.recent()[0].request_shape));
      assert.equal(shape.privacy_blocked, 1);
    },
  );
});

test("privacy blocks sensitive values in unknown request fields", async () => {
  const email = "meta@tongbaninfo.com";
  let calls = 0;
  const adapter = {
    async complete() {
      calls++;
      return { content: "ok", usage: null };
    },
  };
  await withGateway(
    { enabled: true, preset: "standard", rules: ["email"] },
    adapter,
    async ({ post, store }) => {
      const res = await post({
        messages: [{ role: "user", content: "hi" }],
        metadata: { contact: email },
      });
      assert.equal(res.status, 422);
      const body = await res.text();
      assert.ok(!body.includes(email));
      assert.equal(calls, 0);
      const shape = JSON.parse(String(store.recent()[0].request_shape));
      assert.equal(shape.privacy_blocked, 1);
      assert.equal(shape.backend_dispatched, 0);
    },
  );
});

test("privacy blocks credential keys it cannot safely mask instead of forwarding plaintext", async () => {
  let calls = 0;
  const adapter = {
    async complete() {
      calls++;
      return { content: "ok", usage: null };
    },
  };
  await withGateway(
    {
      enabled: true,
      preset: "standard",
      rules: ["api_key", "secret", "email"],
    },
    adapter,
    async ({ post, store }) => {
      const res = await post({
        messages: [{ role: "user", content: '{"password":"secretvalue"}' }],
      });
      assert.equal(res.status, 422);
      const body = await res.text();
      assert.ok(!body.includes("secretvalue"));
      assert.equal(calls, 0);
      const shape = JSON.parse(String(store.recent()[0].request_shape));
      assert.equal(shape.privacy_blocked, 1);
      assert.equal(shape.backend_dispatched, 0);
    },
  );
});

test("privacy rejects invalid historical tool argument JSON instead of masking the raw envelope", async () => {
  let calls = 0;
  const adapter = {
    async complete() {
      calls++;
      return { content: "ok", usage: null };
    },
  };
  await withGateway(
    {
      enabled: true,
      preset: "standard",
      rules: ["api_key", "secret", "email"],
    },
    adapter,
    async ({ post, store }) => {
      const res = await post({
        messages: [
          { role: "user", content: "hi" },
          {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "call_bad",
                type: "function",
                function: {
                  name: "lookup",
                  arguments: "password=secretvalue {not json",
                },
              },
            ],
          },
        ],
      });
      assert.equal(res.status, 422);
      const body = await res.text();
      assert.ok(!body.includes("secretvalue"));
      assert.match(body, /privacy_blocked/);
      assert.equal(calls, 0);
      const shape = JSON.parse(String(store.recent()[0].request_shape));
      assert.equal(shape.privacy_blocked, 1);
    },
  );
});

test("privacy blocks text file attachments before normalization can decode them", async () => {
  let calls = 0;
  const adapter = {
    async complete() {
      calls++;
      return { content: "ok", usage: null };
    },
  };
  await withGateway(
    { enabled: true, preset: "standard", rules: ["email"] },
    adapter,
    async ({ post, store }) => {
      const fileData = Buffer.from(
        "attachment leak file@tongbaninfo.com",
        "utf8",
      ).toString("base64");
      const res = await post({
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "read" },
              {
                type: "file",
                file: { filename: "notes.txt", file_data: fileData },
              },
            ],
          },
        ],
      });
      assert.equal(res.status, 422);
      const body = await res.text();
      assert.ok(!body.includes("file@tongbaninfo.com"));
      assert.equal(calls, 0);
      const shape = JSON.parse(String(store.recent()[0].request_shape));
      assert.equal(shape.privacy_blocked, 1);
      assert.equal(shape.backend_dispatched, 0);
    },
  );
});
