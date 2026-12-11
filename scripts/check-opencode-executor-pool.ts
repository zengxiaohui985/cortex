import { createGateway } from "../apps/gateway/main.ts";
import { RequestStore } from "../packages/core/store.ts";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";
const root = await mkdtemp(join(tmpdir(), "aether-pool-opencode-"));
const key = "owned-pool-plugin-validation-key";
const store = new RequestStore();
let enteredTitle!: () => void, releaseTitle!: () => void;
const titleEntered = new Promise<void>((resolve) => (enteredTitle = resolve));
const titleGate = new Promise<void>((resolve) => (releaseTitle = resolve));
let titleHeld = false,
  mainWhileTitleHeld = false;
const server = createGateway(
  {
    port: 18870,
    parameterPolicy: "compatible",
    experimentalToolProtocol: true,
    aliases: {
      owned: {
        enabled: true,
        adapter: "codex-client",
        model: "fixture",
        capabilities: { tools: true, reasoning: true },
      },
    },
  },
  key,
  {
    store,
    requestTimeoutMs: 15000,
    adapters: {
      "codex-client": {
        async complete(
          _model: string,
          messages: any[],
          _signal: AbortSignal,
          options: any,
        ) {
          if (options.execution.kind === "title") {
            titleHeld = true;
            enteredTitle();
            await titleGate;
            titleHeld = false;
            return {
              content: "Owned pool fixture title",
              usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
            };
          }
          let timer: ReturnType<typeof setTimeout>;
          try {
            await Promise.race([
              titleEntered,
              new Promise((_, reject) => {
                timer = setTimeout(
                  () =>
                    reject(
                      new Error(
                        "OpenCode did not tag title through auto-loaded plugin",
                      ),
                    ),
                  5000,
                );
              }),
            ]);
          } finally {
            clearTimeout(timer!);
          }
          mainWhileTitleHeld = titleHeld;
          const open = messages
            .at(-1)
            .content.match(/<gateway_text_[a-f0-9]+>/)?.[0];
          return {
            content: open ? open + "READY" + open.replace("<", "</") : "READY",
            usage: { inputTokens: 100, outputTokens: 30, totalTokens: 130 },
          };
        },
      },
    },
  },
);
server.prependListener("request", (req, res) => {
  if (req.headers["x-gateway-workload"] === "normal")
    res.once("finish", () => releaseTitle());
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
try {
  const config = {
    provider: {
      cortex: {
        npm: "@ai-sdk/openai-compatible",
        options: {
          baseURL: `http://127.0.0.1:${(server.address() as any).port}/v1`,
          apiKey: key,
          includeUsage: true,
        },
        models: {
          owned: {
            name: "Owned executor pool fixture",
            limit: { context: 828400, output: 128000 },
          },
        },
      },
    },
    model: "cortex/owned",
    small_model: "cortex/owned",
    plugin: ["file://" + join(root, "owned-pool-metadata.mjs")],
    permission: { "*": "deny" },
  };
  // Production plugins were moved out of this repository. This isolated fixture
  // owns its metadata hook; do not depend on the user's plugin installation.
  await writeFile(
    join(root, "owned-pool-metadata.mjs"),
    `
export default async () => ({
  "chat.headers": async (input, output) => {
    if (input.model?.providerID !== "cortex") return;
    const agent = typeof input.agent === "string" ? input.agent : input.agent?.name;
    output.headers["x-gateway-workload"] = agent === "title" ? "title" : "normal";
    const session = input.sessionID || "owned-executor-fixture-session";
    output.headers["x-session-id"] = session;
    output.headers["x-gateway-client-session-id"] = session;
    output.headers["x-gateway-client-turn-id"] = "owned-executor-fixture-turn";
  }
});
`,
  );
  // No --title: exercise real title generation with the explicitly loaded fixture hook.
  const child = spawn(
    "opencode",
    ["run", "--format", "json", "Reply READY only."],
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
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => {
    stderr = (stderr + chunk.toString()).slice(-3000);
  });
  const timer = setTimeout(() => {
    releaseTitle();
    child.kill();
  }, 60000);
  const [exit] = await once(child, "exit");
  clearTimeout(timer);
  assert.equal(exit, 0, stderr || stdout.slice(-3000));
  assert.ok(
    mainWhileTitleHeld,
    "Main task must run while tagged background title still owns a permit",
  );
  const events = stdout.split("\n").flatMap((line) => {
    try {
      return [JSON.parse(line)];
    } catch {
      return [];
    }
  });
  assert.ok(!events.some((event) => event.type === "error"));
  assert.ok(
    events.some(
      (event) => event.type === "text" && event.part?.text.includes("READY"),
    ),
  );
  const rows = store.recent();
  const title = rows.find((row) => row.workload === "title");
  const main = rows.find((row) => row.workload === "normal");
  assert.ok(title && main);
  assert.equal(title.status, "succeeded");
  assert.equal(main.status, "succeeded");
  assert.notEqual(title.executor_id, main.executor_id);
  assert.equal(title.task_id, main.task_id);
  assert.ok(rows.every((row) => row.workload_source === "explicit_header"));
  assert.equal(
    JSON.parse(String(title.request_shape)).scheduler_workload_code,
    1,
  );
  assert.equal(
    JSON.parse(String(main.request_shape)).scheduler_workload_code,
    0,
  );
  console.log(
    JSON.stringify({
      passed: true,
      scope:
        "Installed OpenCode V1 explicitly loaded test-only metadata hook, held title plus main task; isolated synthetic model",
      metadataHookLoaded: true,
      primaryCompletedWhileTitleHeld: true,
      distinctExecutors: true,
      correlatedOpaqueTask: true,
      cloudInference: false,
      requests: rows.length,
    }),
  );
} finally {
  releaseTitle();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await new Promise<void>((resolve) => setImmediate(resolve));
  store.close();
  await rm(root, { recursive: true, force: true });
}
