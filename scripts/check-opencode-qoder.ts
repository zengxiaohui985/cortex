import { createGateway } from "../apps/gateway/main.ts";
import { QoderAdapter } from "../packages/backend-adapters/qoder.ts";
import {
  qoderClient,
  disposeQoderSessions,
} from "../packages/backend-adapters/qoder-client.ts";
import { RequestStore } from "../packages/core/store.ts";
import { QuotaService } from "../packages/core/quota.ts";
import { readQoderQuota } from "../packages/backend-adapters/quota.ts";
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
  await mkdtemp(join(tmpdir(), "cortex-qoder-opencode-")),
);
const nonce = "QODER_" + randomUUID().replaceAll("-", "");
const path = join(root, "nonce.txt");
await writeFile(path, nonce);
const plugin = join(root, "session-header.mjs");
await writeFile(
  plugin,
  'export default async () => ({"chat.headers":async(input,output)=>{output.headers["x-gateway-client-session-id"]=input.sessionID;}});',
);
let prompts = 0,
  opens = 0;
const fakeClient = {
  async models() {
    return [{ id: "gfmodel", inputModalities: ["text"] }];
  },
  modelLimits() {
    return null;
  },
  async openSession() {
    opens++;
    return {
      initialization: {},
      async usageInfo() {
        return null;
      },
      async close() {},
      async run(content: any[], update: (message: any) => void) {
        prompts++;
        const prompt = content[0].text;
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
          type: "stream_event",
          event: {
            delta: {
              type: "thinking_delta",
              thinking: "Read the requested temporary file.",
            },
          },
        });
        update({
          type: "stream_event",
          event: { delta: { type: "text_delta", text: body } },
        });
        const result = {
          type: "result",
          subtype: "success",
          usage: {
            input_tokens: 1234,
            output_tokens: 40,
            cache_read_input_tokens: 700,
          },
        };
        update(result);
        return result;
      },
    };
  },
};
const source: any = live ? qoderClient : fakeClient;
let conversationOpens = 0;
const backendUsages: any[] = [];
const adapter = new QoderAdapter({
  models: (refresh?: boolean) => source.models(refresh),
  modelLimits: (model: string) => source.modelLimits(model),
  openSession: async (model: string) => {
    conversationOpens++;
    return source.openSession(model);
  },
});
const complete = adapter.complete.bind(adapter);
adapter.complete = async (...args: Parameters<QoderAdapter["complete"]>) => {
  const result = await complete(...args);
  backendUsages.push(result.usage);
  return result;
};
const key = "qoder-test-" + randomUUID();
const store = new RequestStore();
const quotas = new QuotaService(live ? { "qoder-client": readQoderQuota } : {});
const server = createGateway(
  {
    port: 18870,
    parameterPolicy: "compatible",
    experimentalToolProtocol: true,
    aliases: {
      "qoder-test": {
        enabled: true,
        adapter: "qoder-client",
        model: "gfmodel",
        capabilities: { tools: true, reasoning: true, images: false },
      },
    },
  },
  key,
  { adapters: { "qoder-client": adapter }, store, quotas },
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
          "qoder-test": {
            name: "Cortex Qoder validation",
            reasoning: true,
            interleaved: { field: "reasoning_content" },
            limit: { context: 200000, output: 0 },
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
    model: "local-gateway/qoder-test",
    small_model: "local-gateway/qoder-test",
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
      "Cortex Qoder validation",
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
        (entry) => entry.backend === "qoder-client",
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
  if (process.env.GATEWAY_QODER_VERIFY_REPORT) {
    await mkdir(dirname(process.env.GATEWAY_QODER_VERIFY_REPORT), {
      recursive: true,
    });
    await writeFile(
      process.env.GATEWAY_QODER_VERIFY_REPORT,
      JSON.stringify(report, null, 2),
      { mode: 0o600 },
    );
  }
  console.log(JSON.stringify(report));
} finally {
  await adapter.dispose();
  await disposeQoderSessions();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  store.close();
  await rm(root, { recursive: true, force: true });
}
