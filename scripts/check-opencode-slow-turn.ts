import { mkdtemp, writeFile, rm, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createGateway } from "../apps/gateway/main.ts";
import { RequestStore } from "../packages/core/store.ts";
import { AntigravityAdapter } from "../packages/backend-adapters/antigravity.ts";
import { clientTimeoutMs } from "../packages/backend-adapters/deadline.ts";
const root = await realpath(await mkdtemp(join(tmpdir(), "aether-slow-turn-")));
const file = join(root, "owned.txt"),
  nonce = randomBytes(16).toString("hex");
await writeFile(file, nonce, { mode: 0o600 });
const key = "owned-slow-generation-fixture-key-".repeat(2);
const slowMs = 100000;
let sessions = 0,
  deleted = 0,
  resultSeen = false;
const state = new Map<
  string,
  { start: number; content: string; delay: number }
>();
const adapter = new AntigravityAdapter({
  discover: async () => ({ pid: 0, port: 1, csrf: "fixture" }),
  models: async () => [
    { id: "fixture", rpcModel: "FIXTURE", inputModalities: ["text", "image"] },
  ],
  rpc: async (_ep, method, body: any) => {
    if (method === "StartCascade") {
      const cascadeId = "owned-" + ++sessions;
      state.set(cascadeId, {
        start: performance.now(),
        content: "",
        delay: sessions === 1 ? slowMs : 0,
      });
      return { cascadeId };
    }
    const session = state.get(body.cascadeId)!;
    if (method === "SendUserCascadeMessage") {
      const prompt = body.items.map((i: any) => i.text).join("");
      const tag = prompt.match(
        sessions <= 2
          ? /<gateway_result_[a-f0-9]+>/
          : /<gateway_text_[a-f0-9]+>/,
      )![0];
      if (sessions > 2) {
        assert.ok(
          prompt.includes(nonce),
          "Actual owned tool result must reach the second model turn",
        );
        resultSeen = true;
      }
      session.content =
        tag +
        (sessions === 1
          ? '{"text":"OWNED_MALFORMED_DISPLAY\n' +
            "x".repeat(50000) +
            '","calls":[]}'
          : sessions === 2
            ? JSON.stringify({
                calls: [{ name: "read", arguments: { filePath: file } }],
              })
            : "SLOW_TASK_COMPLETED " + nonce) +
        tag.replace("<", "</");
      return {};
    }
    if (method === "DeleteCascadeTrajectory") {
      deleted++;
      state.delete(body.cascadeId);
      return {};
    }
    assert.equal(method, "GetCascadeTrajectory");
    const ready = performance.now() - session.start >= session.delay;
    return {
      status: ready ? "CASCADE_RUN_STATUS_IDLE" : "CASCADE_RUN_STATUS_RUNNING",
      trajectory: {
        steps: [
          {
            type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
            plannerResponse: {
              thinking: "Owned fixture is generating its response.",
              response: ready ? session.content : "",
            },
            ...(ready
              ? {
                  metadata: {
                    modelUsage: {
                      inputTokens: 100,
                      cacheReadTokens: 300,
                      outputTokens: 20,
                    },
                  },
                }
              : {}),
          },
        ],
      },
    };
  },
});
const store = new RequestStore();
const server = createGateway(
  {
    port: 18870,
    parameterPolicy: "compatible",
    experimentalToolProtocol: true,
    aliases: {
      public: {
        enabled: true,
        adapter: "antigravity-client",
        model: "fixture",
        capabilities: { tools: true, reasoning: true },
      },
    },
  },
  key,
  { store, adapters: { "antigravity-client": adapter } },
);
server.listen(0, "127.0.0.1");
await once(server, "listening");
try {
  const config = {
    provider: {
      "local-gateway": {
        npm: "@ai-sdk/openai-compatible",
        options: {
          baseURL: `http://127.0.0.1:${(server.address() as any).port}/v1`,
          apiKey: key,
          timeout: clientTimeoutMs,
          headerTimeout: clientTimeoutMs,
          includeUsage: true,
        },
        models: {
          public: {
            name: "Slow owned fixture",
            reasoning: true,
            interleaved: { field: "reasoning_content" },
            limit: { context: 512000, output: 65536 },
          },
        },
      },
    },
    model: "local-gateway/public",
    small_model: "local-gateway/public",
    plugin: [],
    permission: { "*": "deny", read: "allow", external_directory: "deny" },
  };
  const start = performance.now();
  const child = spawn(
    "opencode",
    [
      "run",
      "--pure",
      "--format",
      "json",
      "--title",
      "Slow generation stability fixture",
      `Read ${file}, then return its exact content.`,
    ],
    {
      cwd: root,
      env: {
        PATH: process.env.PATH ?? "",
        TMPDIR: tmpdir(),
        LANG: "en_US.UTF-8",
        XDG_DATA_HOME: join(root, "data"),
        XDG_CONFIG_HOME: join(root, "config"),
        XDG_CACHE_HOME: join(root, "cache"),
        XDG_STATE_HOME: join(root, "state"),
        OPENCODE_TEST_HOME: join(root, "home"),
        OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
        OPENCODE_DISABLE_AUTOUPDATE: "true",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let stdout = "";
  child.stdout.on("data", (b) => (stdout += b));
  child.stderr.resume();
  const timer = setTimeout(() => child.kill(), 150000);
  const [exit] = await once(child, "exit");
  clearTimeout(timer);
  const events = stdout.split("\n").flatMap((l) => {
    try {
      return [JSON.parse(l)];
    } catch {
      return [];
    }
  });
  const rows = store.recent();
  console.log(
    JSON.stringify({
      diagnostic: {
        exit,
        sessions,
        deleted,
        errorNames: events
          .filter((e) => e.type === "error")
          .map((e) => e.error?.name),
        requestErrors: rows.map((r) => ({
          status: r.status,
          code: r.error_code,
          reason: r.error_reason,
          durationMs: r.duration_ms,
        })),
      },
    }),
  );
  assert.equal(exit, 0);
  assert.equal(events.filter((e) => e.type === "error").length, 0);
  assert.equal(rows.length, 2);
  assert.ok(rows.every((r) => r.status === "succeeded"));
  assert.equal(
    events.filter(
      (e) => e.type === "tool_use" && e.part?.state?.status === "completed",
    ).length,
    1,
  );
  assert.ok(stdout.includes("SLOW_TASK_COMPLETED " + nonce));
  assert.ok(resultSeen);
  assert.equal(deleted, 3);
  assert.equal(sessions, 3);
  assert.ok(!stdout.includes("OWNED_MALFORMED_DISPLAY"));
  const slow = rows.find((r) => Number(r.duration_ms) > 90000)!;
  assert.ok(slow);
  const shape = JSON.parse(slow.request_shape as string);
  assert.equal(shape.format_repairs, 1);
  assert.equal(shape.model_attempts, 2);
  assert.equal(shape.tool_json_error_category, 1);
  assert.ok(shape.tool_json_chars > 50000);
  assert.ok(shape.format_repair_started_ms >= slowMs);
  assert.equal(slow.total_tokens, 840);
  assert.equal(slow.input_tokens, 800);
  assert.equal(slow.cached_input_tokens, 600);
  assert.ok(!JSON.stringify(rows).includes("OWNED_MALFORMED_DISPLAY"));
  const db = new DatabaseSync(join(root, "data/opencode/opencode.db"), {
    readOnly: true,
  });
  const compactions = db
    .prepare(
      "SELECT count(*) n FROM part WHERE json_extract(data,'$.type')='compaction'",
    )
    .get()!.n;
  const finishes = db
    .prepare(
      "SELECT data FROM part WHERE json_extract(data,'$.type')='step-finish'",
    )
    .all();
  assert.ok(finishes.length);
  const lastTokens = JSON.parse(String(finishes.at(-1)!.data)).tokens;
  assert.equal(lastTokens.input + lastTokens.cache.read, 400);
  assert.equal(lastTokens.cache.read, 300);
  assert.equal(lastTokens.output + lastTokens.reasoning, 20);
  db.close();
  assert.equal(compactions, 0);
  const report = {
    passed: true,
    scope:
      "Installed OpenCode plus synthetic Antigravity RPC, real wall-clock wait; no cloud inference",
    slowGenerationMs: slowMs,
    completedTask: true,
    httpRequests: rows.length,
    toolReads: 1,
    normalizedInputTokens: 400,
    cachedInputTokens: 300,
    openCodeUncachedInputTokens: lastTokens.input,
    slowRequestMs: slow.duration_ms,
    totalElapsedMs: Math.round(performance.now() - start),
    compactions,
    automaticReplay: false,
    completedFormatCorrections: shape.format_repairs,
    correctionAfterMs: shape.format_repair_started_ms,
    modelCalls: sessions,
    allTrajectoriesDeleted: deleted === 3,
  };
  console.log(JSON.stringify(report));
  if (process.env.GATEWAY_SMOKE_REPORT)
    await writeFile(
      process.env.GATEWAY_SMOKE_REPORT,
      JSON.stringify(report, null, 2) + "\n",
    );
} finally {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  store.close();
  await rm(root, { recursive: true, force: true });
}
