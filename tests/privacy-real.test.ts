import assert from "node:assert/strict";
import test from "node:test";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { createGateway } from "../apps/gateway/main.ts";
import { RequestStore } from "../packages/core/store.ts";
import { setPrivacyEngineForTests } from "../packages/core/privacy-pipeline.ts";

// These tests exercise the real AES-256-SIV engine end to end. Each test file
// runs in its own process, so the fake engine used by privacy-gateway.test.ts
// cannot leak into this suite.
setPrivacyEngineForTests(undefined);

const KEY = "privacy-real-fixture-key-0123456789";
let storeSeq = 0;

type Adapter = {
  toolCallMode?: "native";
  complete: (...args: any[]) => Promise<any>;
};

async function withGateway(
  privacy: any,
  adapter: Adapter,
  work: (ctx: {
    base: string;
    store: RequestStore;
    post: (path: string, body: any) => Promise<Response>;
  }) => Promise<void>,
) {
  const store = new RequestStore(":memory:");
  const server = createGateway(
    {
      port: 18871,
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
  const post = (path: string, body: any) =>
    fetch(base + path, {
      method: "POST",
      headers: {
        authorization: `Bearer ${KEY}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
  try {
    await work({ base, store, post });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
  }
}

function standard(): any {
  return {
    enabled: true,
    preset: "standard",
    keyStoreId: `real-${++storeSeq}`,
  };
}

function chatMessages(text: string) {
  return [{ role: "user", content: text }];
}

function requestFor(
  protocol: "chat" | "anthropic" | "responses",
  text: string,
) {
  if (protocol === "anthropic")
    return {
      path: "/v1/messages",
      body: {
        model: "demo",
        max_tokens: 256,
        messages: [{ role: "user", content: [{ type: "text", text }] }],
      },
    };
  if (protocol === "responses")
    return {
      path: "/v1/responses",
      body: {
        model: "demo",
        input: [
          {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text }],
          },
        ],
      },
    };
  return {
    path: "/v1/chat/completions",
    body: { model: "demo", messages: chatMessages(text) },
  };
}

const SECRET_TEXT =
  '{"password":"secretvalue"} password=1234 Authorization: Bearer mysecrettoken1234 Cookie: session=abcde1234 alice@corp.com';

test("real engine masks JSON password, assignments, Bearer, Cookie and email before every protocol", async () => {
  let captured: any;
  const adapter: Adapter = {
    async complete(
      _model: string,
      messages: any[],
      _signal: AbortSignal,
      options: any,
    ) {
      captured = JSON.stringify({ messages, nativeChat: options.nativeChat });
      return { content: "ok", usage: null };
    },
  };
  await withGateway(standard(), adapter, async ({ post }) => {
    for (const protocol of ["chat", "anthropic", "responses"] as const) {
      const request = requestFor(protocol, SECRET_TEXT);
      const res = await post(request.path, request.body);
      assert.equal(res.status, 200, protocol);
      await res.text();
      const wire = captured;
      for (const secret of [
        "secretvalue",
        "mysecrettoken1234",
        "abcde1234",
        "alice@corp.com",
      ])
        assert.ok(!wire.includes(secret), `${protocol} leaked ${secret}`);
      assert.match(wire, /cx1:secret:/, protocol);
      assert.match(wire, /cx1-e-[A-Za-z0-9_-]+@example\.com/, protocol);
      assert.match(wire, /password[^,}]*cx1:secret:/, protocol);
    }
  });
});

test("real engine restores split SSE ciphertext for all three protocols", async () => {
  const adapter: Adapter = {
    async complete(
      _model: string,
      messages: any[],
      _signal: AbortSignal,
      options: any,
    ) {
      const token = JSON.stringify(messages).match(
        /cx1-e-[A-Za-z0-9_-]+@example\.com/,
      )?.[0];
      assert.ok(token, "request must be masked before the adapter");
      const content = `echo ${token}`;
      options.onDelta?.(content.slice(0, 9));
      options.onDelta?.(content.slice(9));
      return { content, usage: null };
    },
  };
  await withGateway(standard(), adapter, async ({ post }) => {
    for (const protocol of ["chat", "anthropic", "responses"] as const) {
      const request = requestFor(protocol, "stream-real@example.com");
      (request.body as any).stream = true;
      const res = await post(request.path, request.body);
      assert.equal(res.status, 200, protocol);
      const wire = await res.text();
      assert.ok(wire.includes("stream-real@example.com"), protocol);
      assert.ok(!wire.includes("cx1-e-"), protocol);
    }
  });
});

test("real engine masks tool argument credential keys and blocks email ciphertext in tools", async () => {
  const email = "tool-real@example.com";
  let captured: any;
  let calls = 0;
  const adapter: Adapter = {
    toolCallMode: "native",
    async complete(
      _model: string,
      messages: any[],
      _signal: AbortSignal,
      options: any,
    ) {
      calls++;
      captured = JSON.stringify({ messages, nativeChat: options.nativeChat });
      const token = JSON.stringify(messages).match(
        /cx1-e-[A-Za-z0-9_-]+@example\.com/,
      )?.[0];
      return {
        content: "",
        usage: null,
        nativeToolCalls: [
          {
            id: "call_real",
            type: "function",
            function: {
              name: "lookup",
              arguments: JSON.stringify({ key: token }),
            },
          },
        ],
      };
    },
  };
  await withGateway(standard(), adapter, async ({ post }) => {
    const lookupTool = {
      type: "function",
      function: {
        name: "lookup",
        description: "lookup",
        parameters: {
          type: "object",
          properties: { key: { type: "string" } },
          required: ["key"],
          additionalProperties: false,
        },
      },
    };
    const first = await post("/v1/chat/completions", {
      model: "demo",
      tools: [lookupTool],
      messages: [
        { role: "user", content: `look up ${email}` },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_hist",
              type: "function",
              function: {
                name: "lookup",
                arguments: JSON.stringify({
                  password: "secretvalue",
                  Authorization: "Bearer mysecrettoken1234",
                  Cookie: "session=abcde1234",
                  email,
                }),
              },
            },
          ],
        },
      ],
    });
    assert.equal(first.status, 200);
    assert.equal(calls, 1);
    const body = await first.json();
    const restoredArgs = JSON.parse(
      body.choices[0].message.tool_calls[0].function.arguments,
    );
    assert.equal(restoredArgs.key, email);
    for (const secret of [
      "secretvalue",
      "mysecrettoken1234",
      "abcde1234",
      email,
    ])
      assert.ok(!captured.includes(secret), `leaked ${secret}`);
    const args = JSON.parse(
      JSON.parse(captured).nativeChat.messages[1].tool_calls[0].function
        .arguments,
    );
    assert.deepEqual(Object.keys(args).sort(), [
      "Authorization",
      "Cookie",
      "email",
      "password",
    ]);
    assert.match(args.password, /^cx1:secret:/);
    assert.match(args.Authorization, /^cx1:secret:/);
    assert.match(args.Cookie, /^cx1:secret:/);
    assert.match(args.email, /^cx1-e-/);
  });
});

test("real engine blocks oversized secret values before dispatch with type and byte count", async () => {
  let calls = 0;
  const adapter: Adapter = {
    async complete() {
      calls++;
      return { content: "ok", usage: null };
    },
  };
  await withGateway(standard(), adapter, async ({ post, store }) => {
    const secret = `password=${"x".repeat(1100)}`;
    const res = await post("/v1/chat/completions", {
      model: "demo",
      messages: chatMessages(secret),
    });
    assert.equal(res.status, 422);
    assert.equal(calls, 0);
    const body = await res.text();
    assert.match(body, /privacy_blocked/);
    assert.match(body, /privacy_value_too_large/);
    assert.match(body, /secret/);
    assert.match(body, /1\d{3} bytes/);
    assert.ok(!body.includes("x".repeat(32)));
    const shape = JSON.parse(String(store.recent()[0].request_shape));
    assert.equal(shape.privacy_blocked, 1);
  });
});

test("real engine blocks text and binary attachments before normalization and in bridges", async () => {
  let calls = 0;
  const adapter: Adapter = {
    async complete() {
      calls++;
      return { content: "ok", usage: null };
    },
  };
  await withGateway(standard(), adapter, async ({ post }) => {
    const textFile = Buffer.from(
      "attachment leak attachment@corp.com",
    ).toString("base64");
    const png =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/J4sAAAAASUVORK5CYII=";

    const textRes = await post("/v1/chat/completions", {
      model: "demo",
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "read this" },
            {
              type: "file",
              file: {
                filename: "notes.txt",
                file_data: textFile,
              },
            },
          ],
        },
      ],
    });
    assert.equal(textRes.status, 422);
    assert.ok(!(await textRes.text()).includes("attachment@corp.com"));

    const imageRes = await post("/v1/chat/completions", {
      model: "demo",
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
    assert.equal(imageRes.status, 422);
    assert.ok(!(await imageRes.text()).includes(png.slice(30)));

    const documentRes = await post("/v1/messages", {
      model: "demo",
      max_tokens: 64,
      messages: [
        {
          role: "user",
          content: [
            {
              type: "document",
              source: {
                type: "base64",
                media_type: "text/plain",
                data: textFile,
              },
            },
          ],
        },
      ],
    });
    assert.equal(documentRes.status, 422);
    assert.match(await documentRes.text(), /privacy_blocked/);

    const inputFileRes = await post("/v1/responses", {
      model: "demo",
      input: [
        {
          type: "message",
          role: "user",
          content: [
            { type: "input_text", text: "read" },
            { type: "input_file", file_data: textFile, filename: "a.txt" },
          ],
        },
      ],
    });
    assert.equal(inputFileRes.status, 422);
    assert.equal(calls, 0);
  });
});

test("real engine blocks signed thinking and encrypted reasoning before bridge conversion", async () => {
  let calls = 0;
  const adapter: Adapter = {
    async complete() {
      calls++;
      return { content: "ok", usage: null };
    },
  };
  await withGateway(standard(), adapter, async ({ post }) => {
    const thinking = await post("/v1/messages", {
      model: "demo",
      max_tokens: 64,
      messages: [
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "signed", signature: "sig-block" },
          ],
        },
      ],
    });
    assert.equal(thinking.status, 422);
    assert.match(await thinking.text(), /privacy_signed_content/);

    const reasoning = await post("/v1/responses", {
      model: "demo",
      input: [
        {
          type: "reasoning",
          encrypted_content: "opaque-signed-reasoning",
        },
      ],
    });
    assert.equal(reasoning.status, 422);
    assert.match(await reasoning.text(), /privacy_signed_content/);
    assert.equal(calls, 0);
  });
});

test("privacy_ms measures protection work only, not model generation time", async () => {
  let calls = 0;
  const adapter: Adapter = {
    async complete() {
      calls++;
      await delay(120);
      return { content: "ok", usage: null };
    },
  };
  await withGateway(standard(), adapter, async ({ post, store }) => {
    const res = await post("/v1/chat/completions", {
      model: "demo",
      messages: chatMessages("timing alice@corp.com"),
    });
    assert.equal(res.status, 200);
    await res.text();
    assert.equal(calls, 1);
    const shape = JSON.parse(String(store.recent()[0].request_shape));
    assert.equal(shape.privacy_enabled, 1);
    assert.ok(shape.privacy_ms >= 0);
    assert.ok(
      shape.privacy_ms < 60,
      `privacy_ms ${shape.privacy_ms} must exclude model time`,
    );
  });
});

test("authenticated credential tokens stay idempotent while adjacent plaintext cannot leak", async () => {
  let calls = 0;
  let lastContent = "";
  const adapter: Adapter = {
    toolCallMode: "native",
    async complete(
      _model: string,
      _messages: any[],
      _signal: AbortSignal,
      options: any,
    ) {
      calls++;
      lastContent = options.nativeChat.messages[0].content;
      return { content: "ok", usage: null };
    },
  };
  await withGateway(standard(), adapter, async ({ post }) => {
    const first = await post("/v1/chat/completions", {
      model: "demo",
      messages: chatMessages(JSON.stringify({ password: "secretvalue" })),
    });
    assert.equal(first.status, 200);
    await first.text();
    const token = JSON.parse(lastContent).password;
    assert.match(token, /^cx1:secret:/);

    const second = await post("/v1/chat/completions", {
      model: "demo",
      messages: chatMessages(JSON.stringify({ password: token })),
    });
    assert.equal(second.status, 200);
    await second.text();
    assert.equal(JSON.parse(lastContent).password, token);

    const before = calls;
    const third = await post("/v1/chat/completions", {
      model: "demo",
      messages: chatMessages(
        JSON.stringify({ password: `${token}XYZsecret12345` }),
      ),
    });
    assert.equal(third.status, 422);
    const body = await third.text();
    assert.match(body, /privacy_blocked/);
    assert.ok(!body.includes("XYZsecret12345"));
    assert.equal(calls, before);
  });
});
