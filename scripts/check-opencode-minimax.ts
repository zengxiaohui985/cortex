import { createGateway } from "../apps/gateway/main.ts";
import { MiniMaxAdapter } from "../packages/backend-adapters/minimax.ts";
import { miniMaxClient } from "../packages/backend-adapters/minimax-client.ts";
import { RequestStore } from "../packages/core/store.ts";
import { QuotaService } from "../packages/core/quota.ts";
import { readMiniMaxQuota } from "../packages/backend-adapters/quota.ts";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { mkdtemp, writeFile, rm, realpath, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";

const live = process.argv.includes("--live");
const root = await realpath(
  await mkdtemp(join(tmpdir(), "cortex-minimax-opencode-")),
);
const nonce = "MINIMAX_" + randomUUID().replaceAll("-", "");
const path = join(root, "nonce.txt");
await writeFile(path, nonce);
const plugin = join(root, "session-header.mjs");
await writeFile(
  plugin,
  'export default async () => ({"chat.headers":async(input,output)=>{output.headers["x-gateway-client-session-id"]=input.sessionID;}});',
);
let prompts = 0,
  opens = 0;
const fakeClient: any = {
  async models() {
    return [{ id: "MiniMax-M3.1-Flash", inputModalities: ["text"] }];
  },
  modelLimits() {
    return null;
  },
  async run(
    _model: string,
    prompt: string,
    sessionId: string | undefined,
    update: (e: any) => void,
  ) {
    prompts++;
    if (!sessionId) opens++;
    const open = [...prompt.matchAll(/<gateway_result_[a-f0-9]+>/g)].at(
      -1,
    )?.[0];
    assert.ok(open);
    const body =
      open +
      JSON.stringify(
        prompts === 1
          ? {
              text: "",
              calls: [{ name: "read", arguments: { filePath: path } }],
            }
          : { text: nonce, calls: [] },
      ) +
      open.replace("<", "</");
    update({
      type: "item.started",
      item: {
        id: "r",
        type: "reasoning",
        contentDelta: "Read the temporary file.",
      },
    });
    update({
      type: "item.started",
      item: { id: "a", type: "agent_message", contentDelta: body },
    });
    return {
      sessionId: sessionId ?? "mini-session",
      output: body,
      status: "succeeded",
      usage: {
        inputTokens: 500,
        outputTokens: 40,
        cacheReadTokens: 700,
        totalTokens: 1240,
      },
      usageSource: "completed_responses",
      usageIncomplete: false,
    };
  },
};
const source: any = live ? miniMaxClient : fakeClient;
let conversationOpens = 0;
const backendUsages: any[] = [];
const adapter = new MiniMaxAdapter({
  models: () => source.models(),
  modelLimits: (model: string) => source.modelLimits(model),
  run: async (model, prompt, sessionId, update, signal) => {
    if (!sessionId) conversationOpens++;
    return source.run(model, prompt, sessionId, update, signal);
  },
});
const complete = adapter.complete.bind(adapter);
adapter.complete = async (...args: Parameters<MiniMaxAdapter["complete"]>) => {
  const result = await complete(...args);
  backendUsages.push(result.usage);
  return result;
};
const key = "minimax-test-" + randomUUID();
const store = new RequestStore();
const quotas = new QuotaService(
  live ? { "minimax-client": readMiniMaxQuota } : {},
);
const server = createGateway(
  {
    port: 18870,
    parameterPolicy: "compatible",
    experimentalToolProtocol: true,
    aliases: {
      "minimax-test": {
        enabled: true,
        adapter: "minimax-client",
        model: "MiniMax-M3.1-Flash",
        capabilities: { tools: true, reasoning: true, images: false },
      },
    },
  },
  key,
  { adapters: { "minimax-client": adapter }, store, quotas },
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
          includeUsage: true,
        },
        models: {
          "minimax-test": {
            name: "Cortex MiniMax validation",
            reasoning: true,
            interleaved: { field: "reasoning_content" },
            limit: { context: 512000, output: 128000 },
            variants: Object.fromEntries(
              [
                "none",
                "minimal",
                "low",
                "medium",
                "high",
                "xhigh",
                "max",
                "ultra",
              ].map((v) => [v, { disabled: true }]),
            ),
          },
        },
      },
    },
    model: "local-gateway/minimax-test",
    small_model: "local-gateway/minimax-test",
    plugin: [pathToFileURL(plugin).href],
    permission: { "*": "deny", read: "allow" },
  };
  const child = spawn(
    "opencode",
    [
      "run",
      "--pure",
      "--format",
      "json",
      "--title",
      "Cortex MiniMax validation",
      `Use the read tool to read ${path} and reply with only its exact contents. Do not use bash.`,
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
  let output = "";
  child.stdout.on("data", (chunk) => {
    output += chunk;
  });
  let errors = "";
  child.stderr.on("data", (chunk) => {
    errors = (errors + chunk).slice(-6000);
  });
  const timer = setTimeout(() => child.kill(), live ? 180000 : 45000);
  const [exit] = await once(child, "exit");
  clearTimeout(timer);
  const events = output.split("\n").flatMap((line) => {
    try {
      return [JSON.parse(line)];
    } catch {
      return [];
    }
  });
  assert.equal(
    exit,
    0,
    JSON.stringify(events.filter((event) => event.type === "error")) +
      errors.replaceAll(key, "[redacted]"),
  );
  assert.ok(
    events.some(
      (event) =>
        event.type === "tool_use" && event.part?.state?.status === "completed",
    ),
  );
  assert.ok(
    events.some(
      (event) => event.type === "text" && event.part?.text?.includes(nonce),
    ),
    "The real client-owned file read must be reflected in the answer",
  );
  const db = new DatabaseSync(join(root, "data/opencode/opencode.db"), {
    readOnly: true,
  });
  const messages = db
    .prepare(
      "select data from message where json_extract(data,'$.role')='assistant'",
    )
    .all()
    .map((row: any) => JSON.parse(row.data));
  db.close();
  assert.ok(messages.some((message) => message.tokens?.input > 0));
  const sourceCache = backendUsages.reduce(
    (n, usage) => n + (usage?.cachedInputTokens ?? 0),
    0,
  );
  const storedCache = messages.reduce(
    (n, message) => n + (message.tokens?.cache?.read ?? 0),
    0,
  );
  assert.equal(
    storedCache,
    sourceCache,
    "OpenCode must store the cache usage returned by the runtime, including a real miss",
  );
  if (!live) assert.ok(storedCache > 0);
  if (!live) {
    assert.equal(opens, 1);
    assert.equal(prompts, 2);
  }
  const quota = live
    ? (await quotas.report()).backends.find(
        (entry) => entry.backend === "minimax-client",
      )
    : null;
  if (live) assert.equal(quota?.status, "available");
  const report = {
    passed: true,
    cloudInference: live,
    clientToolRoundtrip: true,
    exactTemporaryFileReturned: true,
    tokenCountersStoredInOpenCode: true,
    positiveCacheReadStoredInOpenCode: storedCache > 0,
    cacheCounterForwardingVerified: storedCache === sourceCache,
    runtimeUsages: backendUsages,
    storedCacheReadTokens: storedCache,
    conversationOpens,
    conversationReused: conversationOpens === 1 && backendUsages.length >= 2,
    accountQuotaAvailable: quota?.status === "available",
    requests: store.recent().map((request: any) => ({
      status: request.status,
      errorCode: request.error_code,
      inputTokens: request.input_tokens,
      outputTokens: request.output_tokens,
    })),
  };
  assert.ok(report.conversationReused);
  if (process.env.GATEWAY_MINIMAX_VERIFY_REPORT) {
    await mkdir(dirname(process.env.GATEWAY_MINIMAX_VERIFY_REPORT), {
      recursive: true,
    });
    await writeFile(
      process.env.GATEWAY_MINIMAX_VERIFY_REPORT,
      JSON.stringify(report, null, 2),
      { mode: 0o600 },
    );
  }
  console.log(JSON.stringify(report));
} finally {
  await adapter.dispose();
  await miniMaxClient.dispose();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  store.close();
  await rm(root, { recursive: true, force: true });
}
