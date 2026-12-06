import test from "node:test";
import assert from "node:assert/strict";
import { AntigravityAdapter } from "../packages/backend-adapters/antigravity.ts";
import { AntigravitySummaries } from "../packages/backend-adapters/reasoning.ts";
const endpoint = { pid: 0, port: 1, csrf: "fixture-only" };
const models = [
  {
    id: "fixture",
    name: "Fixture",
    rpcModel: "FIXTURE_MODEL",
    inputModalities: ["text", "image"],
    source: "client_catalog",
    verification: "declared",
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
test("Antigravity emits only the display thinking field, deduplicates snapshots and honors redaction", () => {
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
test("Gemini reasoning and text stream before final completion, without waiting for the send RPC acknowledgement", async () => {
  let ack = false,
    done = false,
    polls = 0,
    deleted = false;
  let acknowledge: () => void = () => {};
  const chunks: string[] = [],
    texts: string[] = [];
  const adapter = new AntigravityAdapter({
    discover: async () => endpoint,
    models: async () => models,
    rpc: async (_ep, method, body: any) => {
      if (method === "StartCascade") return { cascadeId: "owned" };
      if (method === "SendUserCascadeMessage") {
        assert.ok(
          body.cascadeConfig.plannerConfig.toolConfig.permissionConfig.effectiveGrants.deny.includes(
            "command(*)",
          ),
        );
        return new Promise((resolve) => {
          acknowledge = () => {
            ack = true;
            resolve({});
          };
        });
      }
      if (method === "GetCascadeTrajectory") {
        polls++;
        if (polls === 1)
          return {
            status: "CASCADE_RUN_STATUS_RUNNING",
            trajectory: { steps: [planner("Check inputs.")] },
          };
        done = true;
        return {
          status: "CASCADE_RUN_STATUS_IDLE",
          trajectory: {
            steps: [planner("Check inputs. Compare options.", "Answer")],
          },
        };
      }
      if (method === "DeleteCascadeTrajectory") {
        deleted = true;
        return {};
      }
      throw new Error("unexpected RPC");
    },
  });
  const out = await adapter.complete(
    "fixture",
    [{ role: "user", content: "fixture" }],
    undefined,
    {
      reasoningSummary: "auto",
      onReasoning: (s: string) => {
        if (!chunks.length) {
          assert.equal(ack, false);
          assert.equal(done, false);
          acknowledge();
        }
        chunks.push(s);
      },
      onDelta: (s: string) => texts.push(s),
    },
  );
  assert.equal(out.reasoning, chunks.join(""));
  assert.equal(out.content, "Answer");
  assert.equal(texts.join(""), "Answer");
  assert.equal(deleted, true);
});
test("Gemini summary opt-out retains raw text RPC without starting an agent session", async () => {
  const calls: string[] = [];
  const adapter = new AntigravityAdapter({
    discover: async () => endpoint,
    models: async () => models,
    rpc: async (_ep, method) => {
      calls.push(method);
      return { response: "Final answer" };
    },
  });
  const out = await adapter.complete(
    "fixture",
    [{ role: "user", content: "fixture" }],
    undefined,
    {
      reasoningSummary: "none",
      onReasoning: () => assert.fail("unexpected summary"),
    },
  );
  assert.deepEqual(calls, ["GetModelResponse"]);
  assert.equal(out.reasoning, "");
  assert.equal(out.content, "Final answer");
});
test("Unexpected native steps are rejected before exposing their accompanying summary and always clean up", async () => {
  let deleted = false;
  const adapter = new AntigravityAdapter({
    discover: async () => endpoint,
    models: async () => models,
    rpc: async (_ep, method) => {
      if (method === "StartCascade") return { cascadeId: "owned" };
      if (method === "SendUserCascadeMessage") return {};
      if (method === "DeleteCascadeTrajectory") {
        deleted = true;
        return {};
      }
      return {
        status: "CASCADE_RUN_STATUS_IDLE",
        trajectory: {
          steps: [
            planner("DO_NOT_FORWARD"),
            { type: "CORTEX_STEP_TYPE_RUN_COMMAND" },
          ],
        },
      };
    },
  });
  await assert.rejects(
    adapter.complete(
      "fixture",
      [{ role: "user", content: "fixture" }],
      undefined,
      {
        reasoningSummary: "auto",
        onReasoning: () => assert.fail("unexpected summary"),
      },
    ),
    (e: any) => e.code === "native_tool_attempt",
  );
  assert.equal(deleted, true);
});
test("Cancelling Gemini summary polling aborts the in-flight send and removes its trajectory", async () => {
  const cancel = new AbortController();
  let deleted = false,
    sendAborted = false;
  const adapter = new AntigravityAdapter({
    discover: async () => endpoint,
    models: async () => models,
    rpc: async (_ep, method, _body, signal) => {
      if (method === "StartCascade") return { cascadeId: "owned" };
      if (method === "SendUserCascadeMessage")
        return new Promise((_r, reject) =>
          signal!.addEventListener(
            "abort",
            () => {
              sendAborted = true;
              reject(new Error("cancelled"));
            },
            { once: true },
          ),
        );
      if (method === "DeleteCascadeTrajectory") {
        deleted = true;
        return {};
      }
      return {
        status: "CASCADE_RUN_STATUS_RUNNING",
        trajectory: { steps: [planner("Check.")] },
      };
    },
  });
  await assert.rejects(
    adapter.complete(
      "fixture",
      [{ role: "user", content: "fixture" }],
      cancel.signal,
      { reasoningSummary: "auto", onReasoning: () => cancel.abort() },
    ),
  );
  assert.equal(deleted, true);
  assert.equal(sendAborted, true);
});
