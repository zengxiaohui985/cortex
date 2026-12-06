import test from "node:test";
import assert from "node:assert/strict";
import {
  GenerationDeadline,
  codexGenerationTimeouts,
  requestTimeoutMs,
  generationTimeouts,
  clientTimeoutMs,
} from "../packages/backend-adapters/deadline.ts";
import { AntigravityAdapter } from "../packages/backend-adapters/antigravity.ts";

const endpoint = { pid: 0, port: 1, csrf: "owned-fixture" };
const models = [
  { id: "fixture", rpcModel: "FIXTURE", inputModalities: ["text"] },
];
const response = (summary: string, body = "") => ({
  type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
  plannerResponse: { thinking: summary, response: body },
  metadata: { modelUsage: { inputTokens: 100, outputTokens: 20 } },
});

test("a progressing Gemini turn can finish after the old 90-second cutoff", async () => {
  let now = 0,
    polls = 0,
    deleted = false;
  const stats: any[] = [];
  const deltas: string[] = [];
  const adapter = new AntigravityAdapter({
    discover: async () => endpoint,
    models: async () => models,
    now: () => now,
    sleep: async () => {
      now += 30000;
    },
    rpc: async (_e, method) => {
      if (method === "StartCascade") return { cascadeId: "owned" };
      if (method === "SendUserCascadeMessage") return {};
      if (method === "DeleteCascadeTrajectory") {
        deleted = true;
        return {};
      }
      polls++;
      return {
        status:
          polls >= 6 ? "CASCADE_RUN_STATUS_IDLE" : "CASCADE_RUN_STATUS_RUNNING",
        trajectory: {
          steps: [
            response(
              "Owned display progress. ".repeat(polls),
              polls >= 6 ? "COMPLETED_AFTER_150_SECONDS" : "",
            ),
          ],
        },
      };
    },
  });
  const out = await adapter.complete(
    "fixture",
    [{ role: "user", content: "owned" }],
    undefined,
    {
      onInputStats: (s: any) => stats.push(s),
      onReasoning: (s: string) => deltas.push(s),
    },
  );
  assert.equal(out.content, "COMPLETED_AFTER_150_SECONDS");
  assert.equal(now, 150000);
  assert.equal(polls, 6);
  assert.equal(deleted, true);
  assert.ok(deltas.length > 1);
  assert.equal(out.usage?.inputTokens, 100);
  assert.equal(stats.at(-1).model_elapsed_ms, 150000);
});
for (const mode of [
  "no_progress",
  "repeated_snapshot",
  "continuous_progress",
] as const)
  test(`Gemini ${mode} still has an enforced deadline and cleans up`, async () => {
    let now = 0,
      polls = 0,
      deleted = false;
    const adapter = new AntigravityAdapter({
      discover: async () => endpoint,
      models: async () => models,
      now: () => now,
      sleep: async () => {
        now += 30000;
      },
      rpc: async (_e, method) => {
        if (method === "StartCascade") return { cascadeId: "owned" };
        if (method === "SendUserCascadeMessage") return {};
        if (method === "DeleteCascadeTrajectory") {
          deleted = true;
          return {};
        }
        polls++;
        return {
          status: "CASCADE_RUN_STATUS_RUNNING",
          trajectory: {
            steps:
              mode === "no_progress"
                ? []
                : [
                    response(
                      mode === "repeated_snapshot"
                        ? "Unchanged display"
                        : "Progress. ".repeat(polls),
                    ),
                  ],
          },
        };
      },
    });
    await assert.rejects(
      adapter.complete("fixture", [{ role: "user", content: "owned" }]),
      (error: any) => {
        assert.equal(error.code, "upstream_timeout");
        assert.equal(error.completionKnown, false);
        assert.equal(error.retryable, false);
        assert.equal(
          error.reason,
          mode === "no_progress"
            ? "model_first_progress_timeout"
            : mode === "repeated_snapshot"
              ? "model_idle_timeout"
              : "model_total_timeout",
        );
        assert.equal(
          error.diagnostics.model_elapsed_ms,
          mode === "no_progress"
            ? 180000
            : mode === "repeated_snapshot"
              ? 120000
              : 600000,
        );
        return true;
      },
    );
    assert.equal(deleted, true);
  });

test("progress budgets distinguish a stalled turn from a busy turn and the client allows cleanup", () => {
  let now = 0;
  const budget = new GenerationDeadline(() => now);
  now = 179999;
  assert.doesNotThrow(() => budget.check("owned"));
  budget.progress("body", 1);
  now += 119999;
  assert.doesNotThrow(() => budget.check("owned"));
  budget.progress("body", 0);
  now++;
  assert.throws(
    () => budget.check("owned"),
    (e: any) => e.reason === "model_idle_timeout",
  );
  assert.ok(clientTimeoutMs > generationTimeouts.totalMs + 30000);
});

test("Codex public-summary silence is not cut off at three minutes; all budgets remain finite", () => {
  let now = 0;
  const budget = new GenerationDeadline(() => now, codexGenerationTimeouts);
  now = 180001;
  assert.doesNotThrow(() => budget.check("Codex"));
  now = 299999;
  assert.doesNotThrow(() => budget.check("Codex"));
  now++;
  assert.throws(() => budget.check("Codex"), {
    reason: "model_first_progress_timeout",
  });
  assert.equal(budget.diagnostics().timeout_first_progress_ms, 300000);
  assert.ok(requestTimeoutMs < clientTimeoutMs);
  assert.ok(
    120000 + codexGenerationTimeouts.totalMs > requestTimeoutMs,
    "End-to-end budget must stop queue plus model time before the caller deadline",
  );
});
