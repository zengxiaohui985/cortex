import { test } from "node:test";
import assert from "node:assert/strict";
import { ConfigStore, isValidAdapter } from "../packages/core/config.ts";
import {
  PhanthyAcpAdapter,
  PhanthyAcpClient,
  phanthyAcpCatalog,
  phanthyAcpUsage,
} from "../packages/backend-adapters/phanthy-acp.ts";

test("phanthy-client is a valid ACP adapter for both single and staged routes", async () => {
  const phanthy = {
    adapter: "phanthy-client",
    model: "phanthy/deepseek-v4.1-flash-1214",
  };
  const active = { adapter: "codex-client", model: "current" };
  const clients = {
    "phanthy-client": { path: "/Applications/PhanthyWork.app" },
  };
  const store = new ConfigStore({ port: 18870, clients, aliases: {} });
  assert.deepEqual(store.value.clients, clients);
  assert.equal(isValidAdapter("phanthy-client"), true);
  await store.update(
    {
      "phanthy-direct": { ...phanthy, enabled: true },
      "phanthy-staged": {
        ...active,
        enabled: true,
        fallbackEnabled: true,
        stages: [active, phanthy],
      },
    },
    store.revision,
  );
  assert.equal(
    store.value.aliases["phanthy-direct"].adapter,
    "phanthy-client",
  );
  assert.equal(
    store.value.aliases["phanthy-staged"].stages?.length,
    2,
  );
});

test("phanthyAcpCatalog parses model and effort configOptions", () => {
  const models = phanthyAcpCatalog(
    {
      configOptions: [
        {
          id: "model",
          options: [
            { value: "phanthy_launcher_compatible/deepseek-v4.1-flash-1214", name: "DeepSeek V4.1" },
            { value: "phanthy_launcher_compatible/glm-5.4", name: "GLM 5.4" },
          ],
        },
        {
          id: "effort",
          options: [{ value: "low" }, { value: "high" }],
        },
      ],
    },
    "0.2.18",
  );
  assert.equal(models.length, 2);
  assert.equal(models[0].id, "phanthy/deepseek-v4.1-flash-1214");
  assert.deepEqual(models[0].reasoningEfforts, ["low", "high"]);
  assert.equal(models[0].catalogSource, "acp");
});

test("phanthyAcpUsage normalizes ACP token counters", () => {
  const usage = phanthyAcpUsage({
    inputTokens: 160,
    outputTokens: 4,
    totalTokens: 10304,
    cachedReadTokens: 10112,
    thoughtTokens: 28,
  });
  assert.equal(usage?.inputTokens, 10272);
  assert.equal(usage?.outputTokens, 32);
  assert.equal(usage?.totalTokens, 10304);
  assert.equal(usage?.cachedInputTokens, 10112);
  assert.equal(usage?.reasoningOutputTokens, 28);
  assert.equal(usage?.source, "phanthy-client");
});

test("PhanthyAcpClient caches catalog and stops runtime cleanly", async () => {
  let opens = 0;
  let stops = 0;
  const client = new PhanthyAcpClient(async () => {
    opens++;
    return {
      cwd: "/tmp/phanthy-test",
      version: "0.2.18",
      request: async () => ({
        sessionId: "s-1",
        configOptions: [
          {
            id: "model",
            options: [{ value: "phanthy_launcher_compatible/glm-5.4", name: "GLM 5.4" }],
          },
        ],
      }),
      stop: async () => {
        stops++;
      },
    } as any;
  });
  const first = await client.models();
  const second = await client.models();
  assert.equal(first.length, 1);
  assert.equal(second.length, 1);
  assert.equal(opens, 1);
  assert.equal(stops, 1);
});

test("PhanthyAcpAdapter streams deltas, reasoning, and usage", async () => {
  const deltas: string[] = [];
  const thoughts: string[] = [];
  let stopped = 0;
  const adapter = new PhanthyAcpAdapter(async () => ({
    cwd: "/tmp/phanthy-test",
    version: "0.2.18",
    request: async (method: string, params: any, _sig: any, onUpdate: any) => {
      if (method === "session/new") {
        return {
          sessionId: "s-1",
          configOptions: [
            {
              id: "model",
              currentValue: "phanthy/glm-5.4",
              options: [{ value: "phanthy_launcher_compatible/glm-5.4", name: "GLM 5.4" }],
            },
            {
              id: "effort",
              currentValue: "low",
              options: [{ value: "low" }, { value: "high" }],
            },
          ],
        };
      }
      if (method === "session/set_config_option") {
        return {
          configOptions: [
            { id: params.configId, currentValue: params.value },
          ],
        };
      }
      if (method === "session/prompt") {
        onUpdate?.({
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "thinking..." },
        });
        onUpdate?.({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "OK" },
        });
        return {
          stopReason: "end_turn",
          usage: { inputTokens: 100, outputTokens: 2, totalTokens: 102 },
        };
      }
      throw new Error("unexpected method " + method);
    },
    stop: async () => {
      stopped++;
    },
  }) as any);

  const out = await adapter.complete(
    "phanthy/glm-5.4",
    [{ role: "user", content: "hi" }],
    undefined,
    {
      effort: "high",
      onDelta: (d: string) => deltas.push(d),
      onReasoning: (r: string) => thoughts.push(r),
    },
  );
  assert.equal(out.content, "OK");
  assert.equal(out.reasoning, "thinking...");
  assert.deepEqual(deltas, ["OK"]);
  assert.deepEqual(thoughts, ["thinking..."]);
  assert.equal(out.usage?.outputTokens, 2);
  assert.equal(stopped, 1);
});
