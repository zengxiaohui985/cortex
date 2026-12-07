import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { createSecureServer, type ServerHttp2Stream } from "node:http2";
import {
  rpc,
  AntigravityAdapter,
  imageCascadeConfig,
  formatModelPrompt,
} from "../packages/backend-adapters/antigravity.ts";
import { codexTurnFailure } from "../packages/backend-adapters/codex.ts";
import { createGateway } from "../apps/gateway/main.ts";
import { RequestStore } from "../packages/core/store.ts";
const tool = {
  type: "function",
  function: {
    name: "lookup",
    parameters: {
      type: "object",
      properties: { nonce: { type: "string" } },
      required: ["nonce"],
      additionalProperties: false,
    },
  },
};
const usage = (input: number, output: number) => ({
  inputTokens: input,
  outputTokens: output,
  totalTokens: input + output,
});
test("all local RPC response methods accept a multi-megabyte response under the shared protection bound", async () => {
  const root = await mkdtemp(join(tmpdir(), "aether-rpc-size-"));
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=localhost",
      "-keyout",
      join(root, "key.pem"),
      "-out",
      join(root, "cert.pem"),
    ],
    { stdio: "ignore" },
  );
  const server = createSecureServer({
    key: await readFile(join(root, "key.pem")),
    cert: await readFile(join(root, "cert.pem")),
  });
  const payload = JSON.stringify({
    trajectory: { ownedFixture: "x".repeat(5 * 1024 * 1024), steps: [] },
  });
  server.on("stream", (incoming) => {
    const stream = incoming as ServerHttp2Stream;
    stream.on("error", () => {});
    stream.resume();
    stream.respond({ ":status": 200, "content-type": "application/json" });
    stream.end(payload);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const ep = {
    pid: 0,
    port: (server.address() as any).port,
    csrf: "owned-fixture-token",
  };
  try {
    let bytes = 0;
    const result = await rpc(
      ep,
      "GetCascadeTrajectory",
      {},
      undefined,
      5000,
      (stats) => (bytes = stats.upstream_response_bytes),
    );
    assert.equal(result.trajectory.ownedFixture.length, 5 * 1024 * 1024);
    assert.ok(bytes > 4 * 1024 * 1024);
    const status = await rpc(ep, "GetUserStatus", {});
    assert.equal(status.trajectory.ownedFixture.length, 5 * 1024 * 1024);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});
test("tool transport uses canonical response instead of display-modified JSON", async () => {
  const raw = '<gateway_result_owned>{"calls":[]}</gateway_result_owned>';
  const adapter = new AntigravityAdapter({
    discover: async () => ({ pid: 0, port: 1, csrf: "fixture" }),
    models: async () => [{ id: "fixture", rpcModel: "FIXTURE" }],
    rpc: async (_ep, method) => {
      if (method === "StartCascade") return { cascadeId: "owned" };
      if (
        method === "SendUserCascadeMessage" ||
        method === "DeleteCascadeTrajectory"
      )
        return {};
      return {
        status: "CASCADE_RUN_STATUS_IDLE",
        trajectory: {
          steps: [
            {
              type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
              plannerResponse: {
                response: raw,
                modifiedResponse: '{"calls":[]}',
              },
            },
          ],
        },
      };
    },
  });
  const output = await adapter.complete(
    "fixture",
    [{ role: "user", content: "owned" }],
    undefined,
    { reasoningSummary: "auto", responseProtocol: true },
  );
  assert.equal(output.content, raw);
});
test("Codex errors preserve structured reason and known completion without copying upstream messages", () => {
  const error = codexTurnFailure({
    status: "failed",
    error: {
      message: "PRIVATE_UPSTREAM_BODY",
      codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 502 } },
    },
  });
  assert.equal(error.reason, "codex_response_stream_disconnected");
  assert.equal(error.completionKnown, true);
  assert.equal(error.retryable, true);
  assert.equal(error.diagnostics.upstream_status, 502);
  assert.ok(!JSON.stringify(error).includes("PRIVATE"));
  const quota = codexTurnFailure({
    status: "failed",
    error: { codexErrorInfo: "usageLimitExceeded" },
  });
  assert.equal(quota.retryable, false);
  assert.equal(quota.completionKnown, true);
  assert.equal(
    codexTurnFailure({ status: "interrupted" }).completionKnown,
    false,
  );
});
for (const kind of ["format", "terminal"] as const)
  test(`${kind} correction stays before output and context usage excludes the extra attempt`, async () => {
    const store = new RequestStore();
    let calls = 0;
    const nonces: string[] = [];
    const server = createGateway(
      {
        port: 18870,
        experimentalToolProtocol: true,
        streamToolReasoning: false,
        aliases: {
          public: {
            enabled: true,
            adapter: "codex-client",
            model: "fixture",
            capabilities: { tools: true, reasoning: true },
          },
        },
      },
      "owned-stability-key-".repeat(2),
      {
        store,
        adapters: {
          "codex-client": {
            async complete(_m: any, messages: any[], _s: any, options: any) {
              calls++;
              const control = messages.at(-1).content;
              nonces.push(control.match(/gateway_result_[a-f0-9]+/)[0]);
              options.onReasoning(
                calls === 1 ? "DISCARDED_SUMMARY" : "FINAL_SUMMARY",
              );
              if (calls === 1) {
                options.onUsage(usage(90, 10));
                if (kind === "terminal")
                  throw codexTurnFailure({
                    status: "failed",
                    error: { codexErrorInfo: "serverOverloaded" },
                  });
                return {
                  content: '{"calls":[]}',
                  reasoning: "DISCARDED_SUMMARY",
                  usage: usage(90, 10),
                };
              }
              const open = control.match(/<gateway_text_[a-f0-9]+>/)[0];
              return {
                content: open + "Completed" + open.replace("<", "</"),
                reasoning: "FINAL_SUMMARY",
                usage: usage(100, 20),
              };
            },
          },
        },
      },
    );
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const response = await fetch(
        `http://127.0.0.1:${(server.address() as any).port}/v1/chat/completions`,
        {
          method: "POST",
          headers: {
            authorization: "Bearer " + "owned-stability-key-".repeat(2),
            "content-type": "application/json",
          },
          body: JSON.stringify({
            model: "public",
            messages: [{ role: "user", content: "owned" }],
            tools: [tool],
            stream: true,
            stream_options: { include_usage: true },
          }),
        },
      );
      const raw = await response.text();
      assert.ok(!raw.includes("DISCARDED_SUMMARY"));
      assert.ok(raw.includes("FINAL_SUMMARY"));
      assert.ok(raw.includes("[DONE]"));
      assert.equal(calls, 2);
      assert.notEqual(nonces[0], nonces[1]);
      const chunks = raw
        .split("\n")
        .filter((l) => l.startsWith("data: {"))
        .map((l) => JSON.parse(l.slice(6)));
      const final = chunks.find((c) => c.usage);
      assert.equal(final.usage.total_tokens, 120);
      assert.equal(final.gateway_additional_usage.usage.total_tokens, 100);
      const row = store.recent()[0];
      assert.equal(row.total_tokens, 220);
      assert.equal(
        row.usage_status,
        kind === "terminal" ? "partial" : "reported",
      );
      assert.equal(JSON.parse(row.request_shape as string).model_attempts, 2);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
    }
  });

test("Google long-input conversion uses its verified model window and rejects truncation", () => {
  const config = imageCascadeConfig("MODEL_OWNED", 512000);
  assert.equal(
    imageCascadeConfig("UNKNOWN").trajectoryConversionConfig,
    undefined,
  );
  assert.equal(
    config.trajectoryConversionConfig!.maxTokensPerUserInputStep,
    512000,
  );
  assert.equal(config.trajectoryConversionConfig!.maxTokensPerStep, 512000);
  assert.equal(
    config.trajectoryConversionConfig!.errorOnTruncationWithoutCheckpoint,
    true,
  );
  assert.equal(
    config.trajectoryConversionConfig!.raiseStepConversionError,
    true,
  );
});
test("format control stays outside quoted conversation and preserves all supplied text", () => {
  const content = "中文🙂".repeat(90000) + "END_OF_OWNED_HISTORY";
  const prompt = formatModelPrompt(
    [{ role: "user", content }],
    "IMAGE_REFERENCE",
    {
      resultOpen: "<gateway_result_owned>",
      prefixInstruction: "OWNED_PREFIX",
      instruction: "OWNED_FORMAT_CONTROL",
      repair: true,
    },
  );
  assert.ok(prompt.includes(JSON.stringify({ role: "user", content })));
  assert.ok(prompt.endsWith("OWNED_FORMAT_CONTROL"));
  assert.ok(
    prompt.indexOf("</gateway_context_owned>") <
      prompt.lastIndexOf("OWNED_FORMAT_CONTROL"),
  );
});
test("Codex HTTP auth and quota errors never enter transient retries", () => {
  for (const codexErrorInfo of [
    "sessionBudgetExceeded",
    "rateLimitExceeded",
    "modelNotFound",
    { httpConnectionFailed: { httpStatusCode: 401 } },
    { responseStreamConnectionFailed: { httpStatusCode: 429 } },
  ])
    assert.equal(
      codexTurnFailure({ status: "failed", error: { codexErrorInfo } })
        .retryable,
      false,
    );
});

test("a definite failed Codex continuation releases identical results without replaying client tools", async () => {
  let calls = 0;
  const key = "owned-terminal-continuation-key-".repeat(2);
  const server = createGateway(
    {
      port: 18870,
      experimentalToolProtocol: true,
      aliases: {
        public: {
          enabled: true,
          adapter: "codex-client",
          model: "fixture",
          capabilities: { tools: true },
        },
      },
    },
    key,
    {
      adapters: {
        "codex-client": {
          async complete(_m: any, m: any[]) {
            calls++;
            const control = m.at(-1).content;
            if (calls === 2)
              throw codexTurnFailure({
                status: "failed",
                error: { codexErrorInfo: "usageLimitExceeded" },
              });
            const open = control.match(
              calls === 1
                ? /<gateway_result_[a-f0-9]+>/
                : /<gateway_text_[a-f0-9]+>/,
            )[0];
            return {
              content:
                open +
                (calls === 1
                  ? JSON.stringify({
                      calls: [
                        { name: "lookup", arguments: { nonce: "owned" } },
                      ],
                    })
                  : "COMPLETED") +
                open.replace("<", "</"),
              usage: usage(100, 10),
            };
          },
        },
      },
    },
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const send = async (messages: any[]) => {
      const response = await fetch(
        `http://127.0.0.1:${(server.address() as any).port}/v1/chat/completions`,
        {
          method: "POST",
          headers: {
            authorization: "Bearer " + key,
            "content-type": "application/json",
          },
          body: JSON.stringify({ model: "public", messages, tools: [tool] }),
        },
      );
      return { status: response.status, value: await response.json() };
    };
    const messages: any[] = [{ role: "user", content: "owned" }];
    const first = await send(messages);
    assert.equal(first.status, 200);
    const assistant = first.value.choices[0].message;
    messages.push(assistant, {
      role: "tool",
      tool_call_id: assistant.tool_calls[0].id,
      content: "owned-result",
    });
    const failed = await send(messages);
    assert.equal(failed.status, 422);
    assert.equal(failed.value.error.reason, "codex_usage_limit_exceeded");
    assert.equal(calls, 2, "quota errors must not auto-retry");
    const retry = await send(messages);
    assert.equal(retry.status, 200);
    assert.equal(retry.value.choices[0].message.content, "COMPLETED");
    assert.equal(calls, 3);
    const replay = await send(messages);
    assert.equal(replay.status, 409);
    assert.equal(calls, 3);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
