import { createGateway } from "../apps/gateway/main.ts";
import { RequestStore } from "../packages/core/store.ts";
import { once } from "node:events";
import { request } from "node:http";
import { createHash } from "node:crypto";
import test from "node:test";
import assert from "node:assert/strict";
import { Writable } from "node:stream";
import {
  readResourceLimits,
  resourcePolicy,
} from "../packages/core/resource-limits.ts";
import { SseWriter } from "../packages/core/sse-writer.ts";
import { SummaryBuffer } from "../packages/backend-adapters/reasoning.ts";

test("resource guards are explicit local policy with validated finite overrides", () => {
  assert.equal(resourcePolicy.vendorLimitVerified, false);
  assert.equal(resourcePolicy.source, "proxy_resource_protection");
  assert.equal(readResourceLimits({}).requestBytes, 16 * 1024 * 1024);
  assert.equal(
    readResourceLimits({ GATEWAY_UPSTREAM_LIMIT_MIB: "128" }).upstreamBytes,
    128 * 1024 * 1024,
  );
  for (const value of ["", "0", "-1", "NaN", "Infinity", "1.5", "257"])
    assert.throws(() =>
      readResourceLimits({ GATEWAY_REQUEST_LIMIT_MIB: value }),
    );
});
test("real Writable backpressure delivers a multi-megabyte Unicode SSE event followed by usage and DONE in order", async () => {
  const chunks: Buffer[] = [];
  let peak = 0;
  const output = new Writable({
    highWaterMark: 8192,
    write(chunk, _encoding, callback) {
      chunks.push(Buffer.from(chunk));
      peak = Math.max(peak, output.writableLength);
      setImmediate(callback);
    },
  });
  const cancel = new AbortController();
  const writer = new SseWriter(output, cancel.signal, () => cancel.abort());
  const event =
    "data: " + JSON.stringify({ content: "中文😀".repeat(400000) }) + "\n\n";
  const usage = 'data: {"usage":{"total_tokens":10}}\n\n';
  writer.write(event);
  writer.write(usage);
  writer.write("data: [DONE]\n\n");
  await writer.flush();
  assert.equal(
    Buffer.concat(chunks).toString("utf8"),
    event + usage + "data: [DONE]\n\n",
  );
  assert.ok(
    peak <= 64 * 1024,
    "write(false) must stop pumping instead of growing Node's socket buffer",
  );
  assert.equal(cancel.signal.aborted, false);
  writer.dispose();
  output.end();
});
test("bounded downstream queues report the local cause and do not silently succeed", async () => {
  const output = new Writable({ highWaterMark: 1, write() {} });
  const cancel = new AbortController();
  const writer = new SseWriter(output, cancel.signal, () => cancel.abort(), {
    limit: 1024,
  });
  writer.write("a".repeat(800));
  const pending = writer.flush();
  const rejected = assert.rejects(pending, { reason: "stream_queue_limit" });
  assert.throws(() => writer.write("b".repeat(800)), {
    reason: "stream_queue_limit",
  });
  await rejected;
  assert.equal(cancel.signal.aborted, true);
  await assert.rejects(writer.flush(), { reason: "stream_queue_limit" });
  output.destroy();
});
test("stalled or cancelled consumers release drain waiters and stop queued writes", async () => {
  for (const mode of ["timeout", "cancel", "close"]) {
    const output = new Writable({ highWaterMark: 1, write() {} });
    const cancel = new AbortController();
    const writer = new SseWriter(output, cancel.signal, () => cancel.abort(), {
      drainTimeoutMs: 15,
    });
    writer.write("owned queued data");
    const waiting = assert.rejects(
      writer.flush(),
      mode === "timeout"
        ? { reason: "stream_drain_timeout" }
        : { code: "cancelled" },
    );
    if (mode === "cancel") cancel.abort();
    if (mode === "close") output.destroy();
    await waiting;
    assert.throws(() => writer.write("data: [DONE]\n\n"));
    output.destroy();
  }
});
test("display summaries can exceed the former 512KiB and 256-section caps without rewriting", () => {
  const summary = new SummaryBuffer();
  for (let i = 0; i < 300; i++) summary.snapshot(String(i), "摘".repeat(1000));
  const result = summary.finish();
  assert.ok(Buffer.byteLength(result) > 512 * 1024);
  assert.equal(summary.parts.size, 300);
});

test("gateway streams a burst larger than the old 1MiB socket cutoff to a paused HTTP client with usage and DONE", async () => {
  const store = new RequestStore();
  const part = "中文😀".repeat(6000);
  const answer = part.repeat(80);
  let calls = 0;
  const key = "owned-slow-consumer-validation-key";
  const server = createGateway(
    {
      port: 18870,
      aliases: {
        owned: {
          enabled: true,
          adapter: "codex-client",
          model: "owned-fixture",
          capabilities: { tools: false },
        },
      },
    },
    key,
    {
      store,
      adapters: {
        "codex-client": {
          async complete(
            _model: string,
            _messages: any[],
            _signal: AbortSignal,
            options: any,
          ) {
            calls++;
            for (let i = 0; i < 80; i++) options.onDelta(part);
            return {
              content: answer,
              usage: { inputTokens: 12, outputTokens: 5, totalTokens: 17 },
            };
          },
        },
      },
    },
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const payload = JSON.stringify({
      model: "owned",
      messages: [{ role: "user", content: "owned fixture" }],
      stream: true,
      stream_options: { include_usage: true },
    });
    const body = await new Promise<string>((resolve, reject) => {
      const req = request(
        {
          hostname: "127.0.0.1",
          port: (server.address() as any).port,
          path: "/v1/chat/completions",
          method: "POST",
          headers: {
            authorization: `Bearer ${key}`,
            "content-type": "application/json",
          },
        },
        (res) => {
          assert.equal(res.statusCode, 200);
          const chunks: Buffer[] = [];
          res.pause();
          setTimeout(() => res.resume(), 50);
          res.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
          res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
          res.on("error", reject);
        },
      );
      req.on("error", reject);
      req.setTimeout(5000, () =>
        req.destroy(new Error("owned slow consumer timeout")),
      );
      req.end(payload);
    });
    const frames = body
      .split("\n\n")
      .filter(Boolean)
      .map((line) => line.slice(6));
    assert.equal(frames.pop(), "[DONE]");
    const parsed = frames.map((frame) => JSON.parse(frame));
    const received = parsed
      .map((frame) => frame.choices[0]?.delta?.content ?? "")
      .join("");
    const hash = (value: string) =>
      createHash("sha256").update(value).digest("hex");
    assert.equal(hash(received), hash(answer));
    assert.equal(parsed.at(-1).usage.total_tokens, 17);
    assert.equal(parsed.at(-2).choices[0].finish_reason, "stop");
    assert.equal(calls, 1);
    assert.equal(store.recent()[0].status, "succeeded");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
  }
});

test("a failing write emits its error without crashing or leaving flush pending", async () => {
  const output = new Writable({
    write(_chunk, _encoding, callback) {
      setImmediate(() => callback(new Error("owned transport failure")));
    },
  });
  const cancel = new AbortController();
  const writer = new SseWriter(output, cancel.signal, () => cancel.abort());
  writer.write("owned event");
  await assert.rejects(writer.flush(), { code: "cancelled" });
  assert.equal(cancel.signal.aborted, true);
});
test("a stalled write below the high-water mark still has a bounded wait", async () => {
  const output = new Writable({ highWaterMark: 65536, write() {} });
  const cancel = new AbortController();
  const writer = new SseWriter(output, cancel.signal, () => cancel.abort(), {
    drainTimeoutMs: 15,
  });
  writer.write("small owned event");
  await assert.rejects(writer.flush(), { reason: "stream_drain_timeout" });
  output.destroy();
});

test("steady write completions refresh the stall deadline until the entire queue drains", async () => {
  const output = new Writable({
    write(_chunk, _encoding, callback) {
      setTimeout(callback, 25);
    },
  });
  const cancel = new AbortController();
  const writer = new SseWriter(output, cancel.signal, () => cancel.abort(), {
    drainTimeoutMs: 150,
  });
  for (let i = 0; i < 10; i++) writer.write("ok");
  await writer.flush();
  assert.equal(cancel.signal.aborted, false);
  writer.dispose();
  output.destroy();
});

test("callback-only write failure settles flush even with a missing or delayed error event", async () => {
  const stream = new Writable();
  stream.write = ((_data: any, cb: any) => {
    setImmediate(() => cb(Error("fixture")));
    return true;
  }) as any;
  const cancel = new AbortController();
  const writer = new SseWriter(stream, cancel.signal, () => cancel.abort(), {
    drainTimeoutMs: 200,
  });
  writer.write("sample");
  await assert.rejects(writer.flush(), { code: "cancelled" });
  stream.emit("error", Error("late fixture"));
  stream.destroy();
});
