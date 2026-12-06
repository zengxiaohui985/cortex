import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import {
  JsonLineReader,
  MAX_CODEX_FRAME_BYTES,
} from "../packages/backend-adapters/ndjson.ts";
import { CodexRpc, CodexAdapter } from "../packages/backend-adapters/codex.ts";

test("a multi-megabyte Unicode input echo and adjacent frames survive chunk boundaries", () => {
  const reader = new JsonLineReader();
  const text = "中文🙂".repeat(550000);
  const first = JSON.stringify({
    method: "item/started",
    params: { item: { type: "userMessage", content: text } },
  });
  assert.ok(Buffer.byteLength(first) > 4 * 1024 * 1024);
  const payload = Buffer.from(
    first + "\n" + JSON.stringify({ id: 1, result: { ok: true } }) + "\n",
  );
  const messages: any[] = [];
  for (let from = 0; from < payload.length;) {
    const size = from < 30 ? 1 : 65537;
    reader.push(payload.subarray(from, from + size), (line) => {
      messages.push(JSON.parse(line));
    });
    from += size;
  }
  assert.equal(messages.length, 2);
  assert.equal(messages[0].params.item.content, text);
  assert.equal(messages[1].result.ok, true);
});
test("the bound applies to individual frames rather than combined transport chunks", () => {
  const reader = new JsonLineReader(1024);
  const line = JSON.stringify({ owned: "x".repeat(800) }) + "\n";
  let frames = 0;
  reader.push(Buffer.from(line.repeat(4)), () => {
    frames++;
  });
  assert.equal(frames, 4);
  assert.throws(
    () => reader.push(Buffer.alloc(1025, 120), () => {}),
    (e: any) =>
      e.reason === "codex_frame_limit" &&
      e.diagnostics.codex_frame_bytes === 1025,
  );
});
test("invalid UTF-8 is a typed protocol failure", () => {
  assert.throws(
    () => new JsonLineReader().push(Buffer.from([0xff, 10]), () => {}),
    (e: any) => e.reason === "codex_frame_encoding",
  );
});
function fakeProcess() {
  const fake: any = new EventEmitter();
  fake.stdin = new PassThrough();
  fake.stdout = new PassThrough();
  fake.stderr = new PassThrough();
  fake.exitCode = null;
  fake.signalCode = null;
  fake.kills = 0;
  fake.kill = () => {
    fake.kills++;
    fake.signalCode = "SIGTERM";
    queueMicrotask(() => fake.emit("exit", null, "SIGTERM"));
    return true;
  };
  return fake;
}
test("oversize closure preserves its cause after turn acknowledgement and ignores trailing bytes", async () => {
  const child = fakeProcess();
  let rpc: CodexRpc;
  let deltas = 0;
  let queued = false;
  child.stdin.on("data", (chunk: Buffer) => {
    const m = JSON.parse(chunk.toString());
    if (!m.id) return;
    const result =
      m.method === "thread/start"
        ? { thread: { id: "owned" }, model: "fixture" }
        : {};
    queueMicrotask(() => {
      child.stdout.write(JSON.stringify({ id: m.id, result }) + "\n");
      if (m.method === "turn/start" && !queued) {
        queued = true;
        queueMicrotask(() => {
          const part = Buffer.alloc(1024 * 1024, 120);
          for (let n = 0; n <= MAX_CODEX_FRAME_BYTES / part.length; n++)
            child.stdout.write(part);
          child.stdout.write(
            JSON.stringify({
              method: "item/agentMessage/delta",
              params: { threadId: "owned", delta: "DO_NOT_EXPOSE" },
            }) + "\n",
          );
        });
      }
    });
  });
  const adapter = new CodexAdapter(() => {
    rpc = new CodexRpc((() => child) as any);
    return rpc;
  });
  await assert.rejects(
    adapter.complete(
      "fixture",
      [{ role: "user", content: "owned" }],
      undefined,
      {
        onDelta: () => {
          deltas++;
        },
      },
    ),
    (e: any) =>
      e.code === "upstream_too_large" &&
      e.reason === "codex_frame_limit" &&
      e.diagnostics.codex_frame_limit === MAX_CODEX_FRAME_BYTES,
  );
  assert.equal(rpc!.closeReason instanceof Error, true);
  assert.equal(child.kills, 1);
  assert.equal(deltas, 0);
});
test("a forbidden native event prevents later body events in the same batch from leaking", async () => {
  const rpc: any = {
    onEvent: () => {},
    initialize: async () => {},
    close: () => {},
    request: async (method: string) => {
      if (method === "thread/start")
        return { thread: { id: "owned" }, model: "fixture" };
      if (method === "turn/start")
        queueMicrotask(() => {
          rpc.onEvent({
            method: "item/started",
            params: { threadId: "owned", item: { type: "commandExecution" } },
          });
          rpc.onEvent({
            method: "item/agentMessage/delta",
            params: { threadId: "owned", delta: "DO_NOT_EXPOSE" },
          });
          rpc.onEvent({
            method: "turn/completed",
            params: { threadId: "owned", turn: { status: "completed" } },
          });
        });
      return {};
    },
  };
  let exposed = 0;
  await assert.rejects(
    new CodexAdapter(() => rpc).complete(
      "fixture",
      [{ role: "user", content: "owned" }],
      undefined,
      {
        onDelta: () => {
          exposed++;
        },
      },
    ),
    (e: any) => e.code === "unsupported_tools",
  );
  assert.equal(exposed, 0);
});
