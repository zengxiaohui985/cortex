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
