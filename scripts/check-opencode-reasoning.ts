import { randomBytes } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { createGateway } from "../apps/gateway/main.ts";
const root = await mkdtemp(join(tmpdir(), "gateway-opencode-summary-"));
const key = randomBytes(32).toString("hex"),
  summary = "Check the available options.",
  answer = "READY";
const observedEfforts: (string | undefined)[] = [];
const server = createGateway(
  {
    port: 18870,
    parameterPolicy: "compatible",
    experimentalToolProtocol: true,
    aliases: {
      public: {
        enabled: true,
        adapter: "codex-client",
        model: "transport-fixture",
        capabilities: { tools: true, reasoning: true },
      },
    },
  },
  key,
  {
    adapters: {
      "codex-client": {
        async complete(
          _model: string,
          messages: any[],
          _signal: any,
          options: any,
        ) {
          observedEfforts.push(options.effort);
          options.onReasoning?.(summary);
          const open = messages
            .at(-1)
            ?.content.match(/<gateway_text_[a-f0-9]+>/)?.[0];
          const content = open
            ? open + answer + open.replace("<", "</")
            : answer;
          options.onDelta?.(content);
          return { content, reasoning: summary, usage: null };
        },
      },
    },
  },
);
server.listen(0, "127.0.0.1");
await once(server, "listening");
try {
  const cwd = join(root, "workspace");
  await mkdir(cwd);
  const config = {
    provider: {
      "local-gateway": {
        npm: "@ai-sdk/openai-compatible",
        options: {
          baseURL: `http://127.0.0.1:${(server.address() as any).port}/v1`,
          apiKey: key,
        },
        models: {
          public: {
            name: "Summary transport fixture",
            reasoning: true,
            interleaved: { field: "reasoning_content" },
            limit: { context: 32768, output: 2048 },
            options: { reasoningEffort: "medium" },
            variants: { high: { reasoningEffort: "high" } },
          },
        },
      },
    },
    model: "local-gateway/public",
    small_model: "local-gateway/public",
    permission: { "*": "deny" },
    plugin: [],
  };
  const env: Record<string, string> = {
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
  };
  const child = spawn(
    process.env.OPENCODE_BIN ?? "opencode",
    [
      "run",
      "--pure",
      "--format",
      "json",
      "--thinking",
      "--model",
      "local-gateway/public",
      "--variant",
      "high",
      "--dir",
      cwd,
      "Reply READY without using tools.",
    ],
    { cwd, env, stdio: ["ignore", "pipe", "pipe"] },
  );
  let output = "",
    stderr = "";
  child.stdout.on("data", (b) => {
    output += b;
    if (output.length > 4 * 1024 * 1024) child.kill();
  });
  child.stderr.on("data", (b) => (stderr = (stderr + b).slice(-2000)));
  const timer = setTimeout(() => child.kill("SIGTERM"), 60000);
  let code: number | null;
  try {
    code = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", resolve);
    });
  } finally {
    clearTimeout(timer);
  }
  if (code !== 0) throw new Error(`OpenCode exited ${code}: ${stderr}`);
  const events = output
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => {
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    });
  const reasoning = events.filter(
    (e) => e.type === "reasoning" || e.part?.type === "reasoning",
  );
  const text = events.filter(
    (e) => e.type === "text" || e.part?.type === "text",
  );
  assert.ok(
    reasoning.some((e) => (e.part?.text ?? e.text ?? "").includes(summary)),
    "OpenCode did not surface the reasoning block",
  );
  assert.ok(
    text.some((e) => (e.part?.text ?? e.text ?? "").includes(answer)),
    "OpenCode did not surface the answer",
  );
  assert.ok(
    observedEfforts.includes("high"),
    "OpenCode did not forward the selected reasoning effort",
  );
  const report = {
    scope:
      "isolated installed OpenCode; synthetic transport, no model inference or tools",
    passed: true,
    observedEfforts,
    reasoningEvents: reasoning.length,
    textEvents: text.length,
  };
  console.log(JSON.stringify(report));
  if (process.env.GATEWAY_SMOKE_REPORT)
    await writeFile(
      process.env.GATEWAY_SMOKE_REPORT,
      JSON.stringify(report, null, 2) + "\n",
    );
} finally {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(root, { recursive: true, force: true });
}
