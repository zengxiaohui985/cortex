import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import type { IncomingMessage } from "node:http";
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { createGateway } from "../apps/gateway/main.ts";
import { BackendError } from "../packages/backend-adapters/error.ts";
import { DatabaseSync } from "node:sqlite";
const queueError = process.env.OPENCODE_USAGE_FIXTURE_QUEUE_TIMEOUT === "1";
const concurrentFixture = process.env.OPENCODE_USAGE_FIXTURE_CONCURRENT === "1";
let releaseBackground: () => void = () => {};
const backgroundGate = new Promise<void>((resolve) => {
  releaseBackground = resolve;
});
let enteredBackground: () => void = () => {};
const backgroundEntered = new Promise<void>((resolve) => {
  enteredBackground = resolve;
});
let backgroundReleased = false;
let foregroundWhileBackground = false;
let backgroundResponse: Promise<Response> | undefined;
const toolError = process.env.OPENCODE_USAGE_FIXTURE_TOOL_ERROR === "1";
const disconnectError = process.env.OPENCODE_USAGE_FIXTURE_DISCONNECT === "1";
const timeoutError = process.env.OPENCODE_USAGE_FIXTURE_TIMEOUT === "1";
const timeoutPartial =
  process.env.OPENCODE_USAGE_FIXTURE_TIMEOUT_PARTIAL === "1" ||
  process.env.OPENCODE_USAGE_FIXTURE_DISCONNECT_PARTIAL === "1";
const mediaError = process.env.OPENCODE_USAGE_FIXTURE_MEDIA_ERROR === "1";
const root = await mkdtemp(join(tmpdir(), "opencode-usage-"));
const statuses: number[] = [];
const requests: { stream: number; usageRequested: number; tools: number }[] =
  [];
const server = createGateway(
  {
    port: 18870,
    parameterPolicy: "compatible",
    experimentalToolProtocol: true,
    aliases: {
      public: {
        enabled: true,
        adapter: "codex-client",
        model: "fixture",
        capabilities: { reasoning: true, tools: true },
      },
    },
  },
  "owned-usage-fixture-key-".repeat(2),
  {
    adapters: {
      "codex-client": {
        async complete(_m: any, m: any[], _s: any, options: any) {
          if (
            concurrentFixture &&
            m.some((message) =>
              message.content.includes("OWNED_HELD_BACKGROUND"),
            )
          ) {
            enteredBackground();
            await backgroundGate;
            return { content: "BACKGROUND_COMPLETED", usage: null };
          }
          if (concurrentFixture)
            foregroundWhileBackground = !backgroundReleased;
          if (queueError)
            throw new BackendError(
              "queue_timeout",
              "Owned queue wait expired before model dispatch",
              "queue_wait_timeout",
            );
          if (timeoutError || disconnectError || queueError) {
            if (timeoutPartial) {
              options.onDelta("OWNED_PARTIAL_ANSWER");
              await new Promise((resolve) => setTimeout(resolve, 100));
            }
            throw new BackendError(
              disconnectError ? "codex_disconnected" : "upstream_timeout",
              disconnectError
                ? "Owned fixture client disconnected; automatic replay disabled."
                : "Owned fixture generation timed out; automatic replay disabled.",
              disconnectError ? "codex_process_exit" : "model_idle_timeout",
            );
          }
          if (
            toolError &&
            m.at(-1).content.includes("Response-format control")
          ) {
            options.onReasoning("Display-only fixture summary.");
            return {
              content: '{"calls":[{"name":"fixture","arguments":{}}]}',
              usage: null,
            };
          }
          if (mediaError)
            throw new BackendError(
              "request_too_large",
              "Request exceeds the local configured body memory guard.",
              "request_body_size_limit",
            );
          const open = m.at(-1).content.match(/<gateway_text_[a-f0-9]+>/)?.[0];
          return {
            content: open ? open + "READY" + open.replace("<", "</") : "READY",
            usage: {
              inputTokens: 100,
              outputTokens: 30,
              totalTokens: 130,
              cachedInputTokens: 20,
              reasoningOutputTokens: 10,
            },
          };
        },
      },
    },
  },
);
server.prependListener("request", (req: IncomingMessage, res: any) => {
  res.on("finish", () => statuses.push(res.statusCode));
  if (req.method !== "POST") return;
  const chunks: Buffer[] = [];
  req.on("data", (chunk) => chunks.push(chunk));
  req.on("end", () => {
    const value = JSON.parse(Buffer.concat(chunks).toString());
    if (
      value.messages?.some(
        (message: any) => message.content === "OWNED_HELD_BACKGROUND",
      )
    )
      return;
    requests.push({
      stream: value.stream === true ? 1 : 0,
      usageRequested: value.stream_options?.include_usage === true ? 1 : 0,
      tools: Array.isArray(value.tools) ? value.tools.length : 0,
    });
  });
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
try {
  if (concurrentFixture) {
    backgroundResponse = fetch(
      `http://127.0.0.1:${(server.address() as any).port}/v1/chat/completions`,
      {
        method: "POST",
        headers: {
          authorization: "Bearer " + "owned-usage-fixture-key-".repeat(2),
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: "public",
          messages: [{ role: "user", content: "OWNED_HELD_BACKGROUND" }],
        }),
      },
    );
    await backgroundEntered;
  }
  const config = {
    provider: {
      "local-gateway": {
        npm: "@ai-sdk/openai-compatible",
        options: {
          baseURL: `http://127.0.0.1:${(server.address() as any).port}/v1`,
          apiKey: "owned-usage-fixture-key-".repeat(2),
          includeUsage: true,
        },
        models: {
          public: {
            name: "Usage fixture",
            reasoning: true,
            interleaved: { field: "reasoning_content" },
            ...(process.env.OPENCODE_USAGE_FIXTURE_NO_LIMIT === "1"
              ? {}
              : { limit: { context: 828400, output: 128000 } }),
          },
        },
      },
    },
    model: "local-gateway/public",
    small_model: "local-gateway/public",
    plugin: [],
    permission: { "*": toolError ? "ask" : "deny" },
  };
  const child = spawn(
    "opencode",
    [
      "run",
      "--pure",
      "--format",
      "json",
      "--title",
      "Usage fixture",
      "Reply READY only.",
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
  let stdout = "",
    stderr = "";
  child.stdout.on("data", (b) => (stdout += b));
  child.stderr.on("data", (b) => (stderr = (stderr + b).slice(-2000)));
  const timer = setTimeout(() => child.kill(), 30000);
  const [exit] = await once(child, "exit");
  clearTimeout(timer);
  if (toolError || timeoutError || disconnectError || queueError)
    assert.equal(exit, 1, "OpenCode must report the streamed protocol failure");
  else assert.equal(exit, mediaError ? 1 : 0, "OpenCode fixture exit status");
  const events = stdout.split("\n").flatMap((line) => {
    try {
      return [JSON.parse(line)];
    } catch {
      return [];
    }
  });
  if (timeoutError || disconnectError || queueError) {
    const errors = events.filter((e) => e.type === "error").map((e) => e.error);
    if (requests.length !== 1)
      console.log(JSON.stringify({ fixtureDiagnostics: { statuses, errors } }));
    assert.equal(
      requests.length,
      1,
      "A model timeout must not trigger automatic client replay",
    );
    assert.ok(errors.length > 0);
    assert.ok(
      JSON.stringify(errors).includes(
        queueError
          ? "Owned queue wait expired"
          : disconnectError
            ? "Owned fixture client disconnected"
            : "Owned fixture generation timed out",
      ),
    );
    if (timeoutPartial) {
      const db = new DatabaseSync(join(root, "data/opencode/opencode.db"), {
        readOnly: true,
      });
      const partial = db
        .prepare(
          "SELECT count(*) n FROM part WHERE json_extract(data,'$.type')='text' AND instr(json_extract(data,'$.text'),'OWNED_PARTIAL_ANSWER')>0",
        )
        .get()!.n;
      db.close();
      assert.ok(
        Number(partial) > 0,
        "The partial answer must reach OpenCode before the explicit failure",
      );
    }
    console.log(
      JSON.stringify({
        passed: true,
        scope: "Installed OpenCode synthetic model transport failure",
        failureCode: queueError
          ? "queue_timeout"
          : disconnectError
            ? "codex_disconnected"
            : "upstream_timeout",
        httpRequests: requests.length,
        partialAnswer: timeoutPartial,
        errorNames: errors.map((e) => e.name),
        automaticReplay: false,
      }),
    );
    process.exitCode = 0;
  } else if (toolError) {
    const errors = events.filter((e) => e.type === "error").map((e) => e.error);
    const mainRequests = requests.filter((r) => r.tools > 0).length;
    assert.equal(
      mainRequests,
      1,
      "Tool protocol errors after a summary must not trigger automatic replay",
    );
    assert.ok(errors.length > 0);
    assert.ok(
      JSON.stringify(errors).includes("invalid client-tool envelope"),
      "Client must receive the explicit failure message",
    );
    console.log(
      JSON.stringify({
        passed: true,
        scope:
          "Installed OpenCode synthetic tool-protocol failure after summary",
        mainRequests,
        errorNames: errors.map((e) => e.name),
        exposesFailureMessage: true,
      }),
    );
  } else if (mediaError) {
    const errors = events
      .filter((e) => e.type === "error")
      .map((e) => e.error?.name);
    assert.ok(
      errors.includes("APIError"),
      "Media limits must remain API errors",
    );
    assert.ok(!errors.includes("ContextOverflowError"));
    const db = new DatabaseSync(join(root, "data/opencode/opencode.db"), {
      readOnly: true,
    });
    const compactions = db
      .prepare(
        "SELECT COUNT(*) AS count FROM part WHERE json_extract(data, '$.type')='compaction'",
      )
      .get()!.count;
    db.close();
    assert.equal(compactions, 0, "Media error must not trigger compaction");
    console.log(
      JSON.stringify({
        passed: true,
        scope: "Installed OpenCode with isolated synthetic media-limit failure",
        errors,
        requests: requests.length,
        compactions,
      }),
    );
  } else {
    const finishes = events.filter((e) => e.type === "step_finish");
    const tokenRecords = finishes
      .map((e) => e.part?.tokens ?? e.tokens)
      .filter(Boolean);
    assert.ok(tokenRecords.length, "No token records from OpenCode");
    const last = tokenRecords.at(-1);
    assert.equal(last.input + last.cache.read, 100);
    assert.equal(last.output + last.reasoning, 30);
    assert.equal(last.cache.read, 20);
    assert.equal(last.reasoning, 10);
    assert.ok(requests.length > 0);
    assert.ok(
      requests.every((r) => r.stream === 1 && r.usageRequested === 1),
      "OpenCode must request streaming usage",
    );
    if (concurrentFixture) {
      assert.ok(
        foregroundWhileBackground,
        "Main task must complete while a same-backend background request still holds its slot",
      );
      backgroundReleased = true;
      releaseBackground();
      const response = await backgroundResponse!;
      assert.equal(response.status, 200);
      await response.text();
    }
    const report = {
      passed: true,
      ...(concurrentFixture
        ? {
            sameBackendConcurrentRequests: 2,
            foregroundFinishedWhileBackgroundActive: true,
          }
        : {}),
      scope:
        "Installed OpenCode with isolated synthetic gateway; no cloud inference",
      contextLimit:
        process.env.OPENCODE_USAGE_FIXTURE_NO_LIMIT === "1" ? 0 : 828400,
      tokenRecords,
      requests,
    };
    console.log(JSON.stringify(report));
    if (process.env.GATEWAY_SMOKE_REPORT)
      await writeFile(
        process.env.GATEWAY_SMOKE_REPORT,
        JSON.stringify(report, null, 2) + "\n",
      );
  }
} finally {
  backgroundReleased = true;
  releaseBackground();
  if (backgroundResponse)
    await backgroundResponse
      .then((response) => response.text())
      .catch(() => {});
  await new Promise<void>((r) => server.close(() => r()));
  await rm(root, { recursive: true, force: true });
}
