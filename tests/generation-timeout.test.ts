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

const models = [
  {
    id: "fixture",
    name: "Fixture",
    inputModalities: ["text"],
    source: "client_catalog" as const,
    verification: "declared" as const,
  },
];

test("a progressing Antigravity ACP turn streams chunks and reports usage", async () => {
  let now = 0;
  let closed = false;
  const stats: any[] = [];
  const deltas: string[] = [];
  const adapter = new AntigravityAdapter(
    {
      models: async () => models,
      now: () => now,
      openSession: async () =>
        ({
          sessionId: "owned",
          availableModels: models,
          pid: 123,
          isAlive: true,
          async prompt(_blocks: any[], opts: any) {
            for (let i = 0; i < 5; i++) {
              now += 30000;
              opts?.hooks?.onDelta?.(`chunk_${i} `);
            }
            return {
              content: "COMPLETED_AFTER_150_SECONDS",
              reasoning: "",
              stopReason: "end_turn",
              usage: {
                inputTokens: 100,
                outputTokens: 20,
                totalTokens: 120,
                source: "antigravity-client",
              },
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
    [{ role: "user", content: "owned" }],
    undefined,
    {
      onInputStats: (s: any) => stats.push(s),
      onDelta: (s: string) => deltas.push(s),
    },
  );
  assert.equal(out.content, "COMPLETED_AFTER_150_SECONDS");
  assert.equal(now, 150000);
  assert.equal(closed, true);
  assert.equal(deltas.length, 5);
  assert.equal(out.usage?.inputTokens, 100);
  assert.equal(stats.at(-1).model_elapsed_ms, 150000);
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
