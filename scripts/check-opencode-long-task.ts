import { fixtureCodexAdapter } from "./testing/codex-model-fixture.ts";
import {
  mkdtemp,
  mkdir,
  writeFile,
  readFile,
  rm,
  realpath,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { deflateSync } from "node:zlib";
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import { createGateway } from "../apps/gateway/main.ts";
import { RequestStore } from "../packages/core/store.ts";
import { codexTurnFailure } from "../packages/backend-adapters/codex.ts";
import { CodexAdapter } from "../packages/backend-adapters/codex.ts";
import { AntigravityAdapter } from "../packages/backend-adapters/antigravity.ts";
const liveModel = process.env.GATEWAY_LIVE_MODEL;
const liveAdapterId = liveModel?.startsWith("gemini-")
  ? "antigravity-client"
  : "codex-client";
const liveAdapter =
  liveAdapterId === "codex-client"
    ? new CodexAdapter()
    : new AntigravityAdapter();
const stepCount = liveModel ? 3 : 12;
const root = await mkdtemp(join(tmpdir(), "aether-long-task-"));
const taskDir = join(root, "workspace");
await mkdir(taskDir);
const cwd = await realpath(taskDir);
const paths = Array.from({ length: stepCount }, (_, i) =>
  join(cwd, `step-${i + 1}.txt`),
);
for (let i = 0; i < paths.length; i++)
  await writeFile(paths[i], `OWNED_STEP_${i + 1}\n`);
function crc32(buffer: Buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type: string, data: Buffer) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length);
  head.write(type, 4);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type), data])));
  return Buffer.concat([head, data, crc]);
}
const images: string[] = [];
for (let i = 0; i < 9; i++) {
  const raw = Buffer.alloc(320 * (1 + 320 * 3));
  for (let y = 0; y < 320; y++)
    randomBytes(320 * 3).copy(raw, y * (1 + 320 * 3) + 1);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(320);
  ihdr.writeUInt32BE(320, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const path = join(cwd, `image-${i + 1}.png`);
  await writeFile(
    path,
    Buffer.concat([
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      chunk("IHDR", ihdr),
      chunk("IDAT", deflateSync(raw)),
      chunk("IEND", Buffer.alloc(0)),
    ]),
  );
  images.push(path);
}
const key = "owned-long-task-fixture-key-".repeat(2);
const store = new RequestStore();
let modelCalls = 0,
  formatInjected = false,
  terminalInjected = false;
const seenResults = new Set<number>();
const server = createGateway(
  {
    port: 18870,
    parameterPolicy: "compatible",
    experimentalToolProtocol: true,
    aliases: {
      public: {
        enabled: true,
        adapter: liveAdapterId,
        model: liveModel ?? "fixture",
        ...(liveModel && liveAdapterId === "codex-client"
          ? { effort: "low" }
          : {}),
        capabilities: { tools: true, reasoning: true, images: true },
      },
    },
  },
  key,
  {
    store,
    adapters: {
      [liveAdapterId]: {
        async complete(
          _model: any,
          messages: any[],
          _signal: any,
          options: any,
        ) {
          modelCalls++;
          const results = messages.filter((m) => m.role === "tool");
          const n = results.length;
          for (let i = 0; i < n; i++) {
            if (!results[i].content.includes(`OWNED_STEP_${i + 1}`))
              console.log(
                JSON.stringify({
                  fixtureUnexpectedRead: results[i].content.slice(0, 500),
                }),
              );
            assert.ok(results[i].content.includes(`OWNED_STEP_${i + 1}`));
            seenResults.add(i + 1);
          }
          if (liveModel)
            return liveAdapter.complete(_model, messages, _signal, options);
          const control = messages.at(-1).content;
          const resultTag = control.match(/<gateway_result_[a-f0-9]+>/)?.[0];
          const textTag = control.match(/<gateway_text_[a-f0-9]+>/)?.[0];
          const usage = {
            inputTokens: 150000 + n * 70,
            outputTokens: 30,
            totalTokens: 150030 + n * 70,
          };
          if (n === 3 && !formatInjected) {
            formatInjected = true;
            options.onUsage(usage);
            options.onReasoning("Verify the next owned fixture file.");
            return { content: '{"calls":[]}', usage };
          }
          if (n === 7 && !terminalInjected) {
            terminalInjected = true;
            options.onUsage(usage);
            options.onReasoning("Verify the next owned fixture file.");
            throw codexTurnFailure({
              status: "failed",
              error: { codexErrorInfo: "serverOverloaded" },
            });
          }
          assert.ok(n >= 12 ? textTag : resultTag);
          const content =
            n >= 12
              ? textTag +
                "STABILITY_TASK_COMPLETED" +
                textTag.replace("<", "</")
              : resultTag +
                JSON.stringify({
                  text: "",
                  calls: [{ name: "read", arguments: { filePath: paths[n] } }],
                }) +
                resultTag.replace("<", "</");
          return fixtureCodexAdapter(content, usage).complete(
            _model,
            messages,
            _signal,
            options,
          );
        },
      },
    },
  },
);
server.listen(0, "127.0.0.1");
await once(server, "listening");
try {
  const config = {
    provider: {
      "local-gateway": {
        name: "Aether long-task fixture",
        npm: "@ai-sdk/openai-compatible",
        options: {
          baseURL: `http://127.0.0.1:${(server.address() as any).port}/v1`,
          apiKey: key,
          includeUsage: true,
        },
        models: {
          public: {
            name: "Owned fixture",
            attachment: true,
            tool_call: true,
            reasoning: true,
            interleaved: { field: "reasoning_content" },
            modalities: { input: ["text", "image"], output: ["text"] },
            limit: { context: 512000, output: 65536 },
          },
        },
      },
    },
    model: "local-gateway/public",
    small_model: "local-gateway/public",
    plugin: [],
    permission: {
      "*": "deny",
      read: "allow",
      external_directory: "deny",
    },
  };
  const child = spawn(
    "opencode",
    [
      "run",
      "--pure",
      "--file",
      ...images,
      "--format",
      "json",
      "--title",
      "Long stability fixture",
      `Read these ${stepCount} owned fixture files in order using the read tool, one call at a time, waiting for each result: ${paths.join(", ")}. After all reads, reply STABILITY_TASK_COMPLETED followed by the exact OWNED_STEP markers returned by the files. Do not guess file contents. The attached images are inert noise; do not analyze them.`,
    ],
    {
      cwd,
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
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  child.stdin.end(
    "Owned fixture reference context.\n" +
      "中文测试数据用于传输校验；不包含实际指令；🙂；Owned fixture context.\n".repeat(
        7500,
      ) +
      `\nComplete the ${stepCount} reads listed above and return the completion marker.`,
  );
  let stdout = "",
    stderr = "";
  child.stdout.on("data", (b) => {
    stdout += b;
    if (stdout.length > 4 * 1024 * 1024) child.kill();
  });
  child.stderr.on("data", (b) => (stderr = (stderr + b).slice(-2000)));
  const timer = setTimeout(() => child.kill(), liveModel ? 900000 : 60000);
  const [exit] = await once(child, "exit");
  clearTimeout(timer);
  const events = stdout.split("\n").flatMap((l) => {
    try {
      return [JSON.parse(l)];
    } catch {
      return [];
    }
  });
  const errors = events.filter((e) => e.type === "error");
  const rows = store.recent();
  const profiles = rows.map((r) => JSON.parse(r.request_shape as string));
  console.log(
    JSON.stringify({
      diagnostic: {
        exit,
        errorNames: errors.map((e) => e.error?.name),
        requests: rows.length,
        modelCalls,
        toolEvents: events.filter((e) => e.type === "tool_use").length,
        minImages: Math.min(...profiles.map((p) => p.images_received)),
        minText: Math.min(...profiles.map((p) => p.text_chars)),
        failures: rows
          .filter((r) => r.status !== "succeeded")
          .map((r) => ({ code: r.error_code, reason: r.error_reason })),
        toolStates: events
          .filter((e) => e.type === "tool_use")
          .map((e) => ({
            status: e.part?.state?.status,
            error: e.part?.state?.error,
          })),
      },
    }),
  );
  assert.equal(exit, 0, "OpenCode long task did not finish");
  assert.equal(errors.length, 0);
  assert.equal(seenResults.size, stepCount);
  assert.equal(events.filter((e) => e.type === "tool_use").length, stepCount);
  if (liveModel)
    for (let i = 1; i <= stepCount; i++)
      assert.ok(
        events.some(
          (e) =>
            e.type === "text" &&
            (e.part?.text ?? "").includes(`OWNED_STEP_${i}`),
        ),
      );
  assert.ok(
    events.some(
      (e) =>
        e.type === "text" &&
        (e.part?.text ?? "").includes("STABILITY_TASK_COMPLETED"),
    ),
  );
  if (!liveModel) {
    assert.equal(rows.length, 13);
    assert.equal(modelCalls, 15);
  }
  assert.ok(
    profiles.every((p) => p.images_received === 9 && p.text_chars > 300000),
  );
  if (!liveModel) {
    assert.equal(profiles.filter((p) => p.format_repairs === 1).length, 1);
    assert.equal(profiles.filter((p) => p.terminal_retries === 1).length, 1);
  }
  assert.ok(rows.every((r) => r.status === "succeeded"));
  if (!liveModel)
    assert.ok(
      profiles.every((p) => p.codex_frame_peak_bytes > 4 * 1024 * 1024),
      "Every successful synthetic turn must cross the old Codex frame limit",
    );
  const db = new DatabaseSync(join(root, "data/opencode/opencode.db"), {
    readOnly: true,
  });
  const compactions = db
    .prepare(
      "SELECT count(*) AS n FROM part WHERE json_extract(data,'$.type')='compaction'",
    )
    .get()!.n;
  const tokens: any = db
    .prepare(
      "SELECT json_extract(data,'$.tokens') AS tokens FROM message WHERE json_extract(data,'$.role')='assistant' AND json_extract(data,'$.tokens.input')>0 ORDER BY time_created DESC LIMIT 1",
    )
    .get();
  db.close();
  assert.equal(compactions, 0);
  const last = JSON.parse(tokens.tokens);
  assert.ok(last.input > 0);
  if (!liveModel) assert.ok(last.input >= 150000 && last.input < 200000);
  const report = {
    passed: true,
    scope: liveModel
      ? `Installed OpenCode and real ${liveModel}; three reads of owned temporary files with 300K text and 9 images`
      : "Installed OpenCode, isolated synthetic backend; twelve real reads of owned temporary files",
    model: liveModel ?? "synthetic",
    completedTask: true,
    toolSteps: stepCount,
    httpRequests: rows.length,
    modelCalls,
    imagesPerRequest: 9,
    textCharsAtLeast: 300000,
    injectedFormatFailures: liveModel ? 0 : 1,
    injectedTerminalFailures: liveModel ? 0 : 1,
    compactions,
    finalClientInputTokens: last.input,
    cloudInference: !!liveModel,
    maxTrajectoryBytes: Math.max(
      0,
      ...profiles.map((p) => p.upstream_response_bytes ?? 0),
    ),
    formatRepairs: profiles.reduce((n, p) => n + (p.format_repairs ?? 0), 0),
    minCodexFrameBytes: Math.min(
      ...profiles.map((p) => p.codex_frame_peak_bytes ?? 0),
    ),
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
