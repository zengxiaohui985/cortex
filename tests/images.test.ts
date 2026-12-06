import test from "node:test";
import assert from "node:assert/strict";
import { prepareImages } from "../packages/backend-adapters/images.ts";
import {
  normalizeMessages,
  requestProfile,
} from "../packages/core/protocol.ts";
import { createGateway } from "../apps/gateway/main.ts";
import { once } from "node:events";
import { RequestStore } from "../packages/core/store.ts";
const url =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/J4sAAAAASUVORK5CYII=";
const imageMessage = (urls: string[]) => ({
  role: "user",
  content: urls.map((url) => ({ type: "image_url", image_url: { url } })),
});
test("image and history counts are not mistaken for official limits", () => {
  assert.equal(
    normalizeMessages([imageMessage(Array(40).fill(url))]).images.length,
    40,
  );
  const history = Array.from({ length: 600 }, (_, i) => ({
    role: "user",
    content: String(i),
  }));
  assert.equal(normalizeMessages(history).messages.length, 600);
  const large = Buffer.alloc(5 * 1024 * 1024);
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(large);
  const data = "data:image/png;base64," + large.toString("base64");
  assert.equal(
    normalizeMessages([imageMessage([data, data])]).images.length,
    2,
  );
  assert.throws(
    () => normalizeMessages([imageMessage(["data:image/png;base64,"])]),
    { code: "invalid_request", reason: "empty_image" },
  );
  const profile = requestProfile({
    messages: [imageMessage(Array(40).fill(url))],
    stream: true,
  });
  assert.equal(profile.images_received, 40);
  assert.ok(Object.values(profile).every((v) => typeof v === "number"));
});
test("larger screenshot histories reach the backend; request memory overflow stays HTTP 400 with numeric diagnostics", async () => {
  const store = new RequestStore();
  const key = "owned-media-diagnostics-key-".repeat(2);
  let calls = 0;
  const server = createGateway(
    {
      port: 18870,
      aliases: {
        public: {
          enabled: true,
          adapter: "codex-client",
          model: "fixture",
          capabilities: { images: true },
        },
      },
    },
    key,
    {
      store,
      adapters: {
        "codex-client": {
          async complete() {
            calls++;
            return { content: "READY", usage: null };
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
          authorization: `Bearer ${key}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: "public",
          messages: [imageMessage(Array(33).fill(url))],
          stream: true,
          stream_options: { include_usage: true },
        }),
      },
    );
    assert.equal(res.status, 200);
    await res.text();
    assert.equal(calls, 1);
    const row = store.recent()[0];
    assert.equal(row.status, "succeeded");
    const shape = JSON.parse(row.request_shape as string);
    assert.equal(shape.images_received, 33);
    assert.equal(shape.usage_requested, 1);
    assert.ok(shape.body_bytes > 0);
    assert.ok(!JSON.stringify(row).includes(url));
    const oversized = await fetch(
      `http://127.0.0.1:${(server.address() as any).port}/v1/chat/completions`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${key}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: "public",
          messages: [{ role: "user", content: "x".repeat(16 * 1024 * 1024) }],
        }),
      },
    );
    assert.equal(oversized.status, 400);
    assert.equal(
      (await oversized.json()).error.reason,
      "request_body_size_limit",
    );
    assert.equal(calls, 1);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    store.close();
  }
});
test("identical image bytes are forwarded once with original attachment references preserved", () => {
  const normalized = normalizeMessages([
    { role: "user", content: [{ type: "image_url", image_url: { url } }] },
    { role: "assistant", content: "Image received." },
    { role: "user", content: [{ type: "image_url", image_url: { url } }] },
  ]);
  const history = JSON.stringify(normalized.messages);
  const result = prepareImages(normalized.images);
  assert.equal(result.images.length, 1);
  assert.equal(result.stats.images_received, 2);
  assert.equal(result.stats.images_forwarded, 1);
  assert.equal(
    result.stats.image_bytes_received,
    2 * result.stats.image_bytes_forwarded,
  );
  assert.match(result.referenceNote, /references 1, 2/);
  assert.equal(JSON.stringify(normalized.messages), history);
  assert.match(normalized.messages[2].content, /Attached image 2/);
});
test("distinct detail settings and image bytes are not conflated", () => {
  const image = normalizeMessages([
    { role: "user", content: [{ type: "image_url", image_url: { url } }] },
  ]).images[0];
  const differentHint = { ...image, detail: "low" };
  const result = prepareImages([image, differentHint]);
  assert.equal(result.images.length, 2);
  assert.equal(result.referenceNote, "");
  assert.equal(prepareImages([]).referenceNote, "");
});
test("request profiles persist only numeric measurements and explicit summary availability", () => {
  const store = new RequestStore();
  try {
    store.record({
      id: "profile-owned",
      alias: "public",
      status: "succeeded",
      durationMs: 6000,
      reasoningStatus: "not_provided",
      backendTimings: {
        backend_started_ms: 1,
        client_ready_ms: 50,
        first_body_ms: 5900,
      },
      requestShape: {
        images_received: 2,
        images_forwarded: 1,
        image_bytes_received: 200,
        image_bytes_forwarded: 100,
      },
    });
    const row = store.recent()[0];
    assert.equal(row.reasoning_status, "not_provided");
    assert.equal(JSON.parse(String(row.backend_timings)).client_ready_ms, 50);
    assert.equal(JSON.parse(String(row.request_shape)).images_forwarded, 1);
    assert.ok(!JSON.stringify(row).includes("base64"));
  } finally {
    store.close();
  }
});
