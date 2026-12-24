import test from "node:test";
import assert from "node:assert/strict";
import {
  AntigravityAdapter,
  BackendError,
} from "../packages/backend-adapters/antigravity.ts";
import { AntigravitySummaries } from "../packages/backend-adapters/reasoning.ts";

const models = [
  {
    id: "fixture",
    name: "Fixture",
    inputModalities: ["text", "image"],
    source: "client_catalog" as const,
    verification: "declared" as const,
  },
];

const planner = (thinking: string, text = "") => ({
  type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
  plannerResponse: {
    thinking,
    response: text,
    rawThinking: "PRIVATE_RAW",
    signature: "PRIVATE_SIGNATURE",
    thinkingSignature: "PRIVATE_SIGNATURE",
  },
});

test("AntigravitySummaries emits only display thinking, deduplicates snapshots and honors redaction", () => {
  const chunks: string[] = [];
  const summary = new AntigravitySummaries((s) => chunks.push(s));
  const p = planner("Check inputs.");
  Object.defineProperty(p.plannerResponse, "rawThinking", {
    get() {
      throw new Error("raw reasoning must not be read");
    },
  });
  summary.handle([p]);
  summary.handle([p]);
  summary.handle([planner("Check inputs. Compare options.")]);
  summary.handle([
    {
      type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
      plannerResponse: {
        thinking: "REDACTED_DISPLAY",
        thinkingRedacted: true,
        rawThinking: "PRIVATE_RAW",
      },
    },
  ]);
  assert.equal(summary.finish(), "Check inputs. Compare options.");
  assert.equal(chunks.join(""), summary.finish());
  assert.ok(!chunks.join("").includes("PRIVATE"));
  assert.ok(!chunks.join("").includes("REDACTED"));
});

test("Antigravity ACP streams text chunks and cleans up session when reuse is disabled", async () => {
  let closed = false;
  const texts: string[] = [];
  const adapter = new AntigravityAdapter(
    {
      models: async () => models,
      openSession: async () =>
        ({
          sessionId: "owned",
          availableModels: models,
          pid: 1,
          isAlive: true,
          async prompt(_blocks: any[], opts: any) {
            opts?.hooks?.onDelta?.("Ans");
            opts?.hooks?.onDelta?.("wer");
            return {
              content: "Answer",
              reasoning: "",
              stopReason: "end_turn",
              usage: null,
            };
          },
          async close() {
            closed = true;
          },
        }) as any,
    },
    { reuseSessions: false },
  );
  const out = await adapter.complete(
    "fixture",
    [{ role: "user", content: "fixture" }],
    undefined,
    {
      onDelta: (s: string) => texts.push(s),
    },
  );
  assert.equal(out.content, "Answer");
  assert.equal(texts.join(""), "Answer");
  assert.equal(closed, true);
});

test("Native tool attempt errors reject immediately and always clean up the ACP session", async () => {
  let closed = false;
  const adapter = new AntigravityAdapter({
    models: async () => models,
    openSession: async () =>
      ({
        sessionId: "owned",
        availableModels: models,
        pid: 1,
        isAlive: true,
        async prompt() {
          throw new BackendError(
            "native_tool_attempt",
            "Antigravity ACP attempted a native tool",
          );
        },
        async close() {
          closed = true;
        },
      }) as any,
  });
  await assert.rejects(
    adapter.complete("fixture", [{ role: "user", content: "fixture" }]),
    (e: any) => e.code === "native_tool_attempt",
  );
  assert.equal(closed, true);
});

test("Cancelling an in-flight Antigravity ACP turn aborts the prompt and closes the session", async () => {
  const cancel = new AbortController();
  let closed = false;
  let aborted = false;
  const adapter = new AntigravityAdapter({
    models: async () => models,
    openSession: async () =>
      ({
        sessionId: "owned",
        availableModels: models,
        pid: 1,
        isAlive: true,
        async prompt(_blocks: any[], opts: any) {
          return new Promise((_resolve, reject) => {
            opts?.signal?.addEventListener(
              "abort",
              () => {
                aborted = true;
                reject(new BackendError("cancelled", "Request cancelled"));
              },
              { once: true },
            );
            opts?.hooks?.onDelta?.("partial");
          });
        },
        async close() {
          closed = true;
        },
      }) as any,
  });
  await assert.rejects(
    adapter.complete(
      "fixture",
      [{ role: "user", content: "fixture" }],
      cancel.signal,
      { onDelta: () => cancel.abort() },
    ),
  );
  assert.equal(closed, true);
  assert.equal(aborted, true);
});

test("Antigravity ACP forwards reasoning chunks and final reasoning unless disabled", async () => {
  const reasoningChunks: string[] = [];
  const adapter = new AntigravityAdapter(
    {
      models: async () => models,
      openSession: async () =>
        ({
          sessionId: "owned",
          availableModels: models,
          pid: 1,
          isAlive: true,
          async prompt(_blocks: any[], opts: any) {
            opts?.hooks?.onReasoning?.("Step 1. ");
            opts?.hooks?.onReasoning?.("Step 2.");
            opts?.hooks?.onDelta?.("Final answer");
            return {
              content: "Final answer",
              reasoning: "Step 1. Step 2.",
              stopReason: "end_turn",
              usage: null,
            };
          },
          async close() {},
        }) as any,
    },
    { reuseSessions: false },
  );

  assert.equal(adapter.supportsReasoningSummary, true);
  const out = await adapter.complete(
    "fixture",
    [{ role: "user", content: "fixture" }],
    undefined,
    {
      reasoningSummary: "auto",
      onReasoning: (s: string) => reasoningChunks.push(s),
    },
  );
  assert.equal(out.content, "Final answer");
  assert.equal(out.reasoning, "Step 1. Step 2.");
  assert.equal(reasoningChunks.join(""), "Step 1. Step 2.");

  const suppressedChunks: string[] = [];
  const suppressed = await adapter.complete(
    "fixture",
    [{ role: "user", content: "fixture" }],
    undefined,
    {
      reasoningSummary: "none",
      onReasoning: (s: string) => suppressedChunks.push(s),
    },
  );
  assert.equal(suppressed.reasoning, "");
  assert.equal(suppressedChunks.length, 0);
});

test("Antigravity ACP splits oversized prompts into bounded prefill turns without leaking prefill OKs", async () => {
  const seenPrompts: string[] = [];
  const emittedDeltas: string[] = [];
  const adapter = new AntigravityAdapter(
    {
      models: async () => models,
      openSession: async () =>
        ({
          sessionId: "owned-big",
          availableModels: models,
          pid: 1,
          isAlive: true,
          async prompt(blocks: any[], opts: any) {
            const text = blocks[0]?.text ?? "";
            seenPrompts.push(text);
            if (seenPrompts.length < 3) {
              opts?.hooks?.onDelta?.("OK");
              return { content: "OK", reasoning: "", stopReason: "end_turn", usage: null };
            }
            opts?.hooks?.onDelta?.("FINAL_ANSWER");
            return {
              content: "FINAL_ANSWER",
              reasoning: "THINKING",
              stopReason: "end_turn",
              usage: null,
            };
          },
          async close() {},
        }) as any,
    },
    { reuseSessions: false },
  );

  const bigLine = "X".repeat(1000) + "\n";
  const out = await adapter.complete(
    "fixture",
    [
      { role: "user", content: "HEAD_MARKER\n" + bigLine.repeat(160) },
      { role: "assistant", content: "ACK" },
      { role: "user", content: bigLine.repeat(160) + "TAIL_MARKER" },
    ],
    undefined,
    {
      reasoningSummary: "auto",
      onDelta: (s: string) => emittedDeltas.push(s),
    },
  );
  assert.equal(seenPrompts.length, 3);
  for (const p of seenPrompts) {
    assert.ok(Buffer.byteLength(p) <= 155_000, `chunk exceeded safe limit: ${Buffer.byteLength(p)}`);
  }
  assert.ok(seenPrompts[0].includes("HEAD_MARKER"));
  assert.ok(seenPrompts[2].includes("TAIL_MARKER"));
  assert.equal(out.content, "FINAL_ANSWER");
  assert.equal(emittedDeltas.join(""), "FINAL_ANSWER");
});
