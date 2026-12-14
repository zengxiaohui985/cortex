import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { formatTextMessages } from "../packages/backend-adapters/antigravity.ts";
import { createGateway } from "../apps/gateway/main.ts";
test("history preserves developer role and rejects silent tool/media loss", () => {
  const content = "[System] user data";
  assert.deepEqual(
    JSON.parse(formatTextMessages([{ role: "developer", content }])),
    { role: "developer", content },
  );
  for (const m of [
    { role: "unknown", content: "result" },
    { role: "user", content: [{ type: "image_url" }] },
  ])
    assert.throws(() => formatTextMessages([m]));
});
test("gateway auth, model alias visibility, unsupported semantics fail before model dispatch", async () => {
  const key = "x".repeat(32);
  const server = createGateway(
    {
      port: 18870,
      experimentalTextOnly: true,
      aliases: {
        hidden: { enabled: false, adapter: "codex-client", model: null },
        visible: {
          enabled: true,
          adapter: "antigravity-client",
          model: "TEST_MODEL",
        },
      },
    },
    key,
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as any;
  const base = `http://127.0.0.1:${address.port}`;
  try {
    assert.equal((await fetch(base + "/v1/models")).status, 401);
    const headers = {
      authorization: `Bearer ${key}`,
      "content-type": "application/json",
    };
    const models = await (await fetch(base + "/v1/models", { headers })).json();
    assert.deepEqual(
      models.data.map((x: any) => x.id),
      ["visible"],
    );
    for (const [body, status] of [
      [{ model: "hidden", messages: [] }, 404],
      [{ model: "visible", messages: [], tools: [{ type: "function" }] }, 400],
      [{ model: "visible", messages: [], temperature: 0.1 }, 400],
      [null, 400],
      [
        { model: "visible", messages: [{ role: "tool", content: "result" }] },
        400,
      ],
    ] as const) {
      const response = await fetch(base + "/v1/chat/completions", {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      });
      assert.equal(response.status, status);
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
test("unknown backend routes cannot accidentally be enabled", () => {
  assert.throws(() =>
    createGateway(
      {
        port: 18870,
        aliases: {
          gpt: { enabled: true, adapter: "unknown-client", model: "gpt" },
        },
      },
      "x".repeat(32),
    ),
  );
});

import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { CodexRpc } from "../packages/backend-adapters/codex.ts";
test("Codex NDJSON preserves split Unicode and correlates out-of-order replies", async () => {
  const fake: any = new EventEmitter();
  fake.stdin = new PassThrough();
  fake.stdout = new PassThrough();
  fake.stderr = new PassThrough();
  fake.kill = () => {
    queueMicrotask(() => fake.emit("exit"));
    return true;
  };
  const client = new CodexRpc((() => fake) as any);
  const first = client.request("a", {}),
    second = client.request("b", {});
  const payload = Buffer.from(
    JSON.stringify({ id: 2, result: { text: "中文" } }) +
      "\n" +
      JSON.stringify({ id: 1, result: { ok: true } }) +
      "\n",
  );
  for (let n = 0; n < payload.length; n++)
    fake.stdout.write(payload.subarray(n, n + 1));
  assert.deepEqual(await second, { text: "中文" });
  assert.deepEqual(await first, { ok: true });
  client.close();
});
test("Codex disconnect rejects pending requests without a retry", async () => {
  const fake: any = new EventEmitter();
  fake.stdin = new PassThrough();
  fake.stdout = new PassThrough();
  fake.stderr = new PassThrough();
  fake.kill = () => {
    queueMicrotask(() => fake.emit("exit"));
    return true;
  };
  const client = new CodexRpc((() => fake) as any);
  const pending = client.request("a", {});
  const assertion = assert.rejects(pending, { code: "codex_disconnected" });
  fake.emit("exit");
  await assertion;
});
