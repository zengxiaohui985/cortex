import { createGateway } from "../apps/gateway/main.ts";
import { PhanthyAdapter } from "../packages/backend-adapters/phanthy.ts";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { mkdtemp, writeFile, rm, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
const root = await realpath(
  await mkdtemp(join(tmpdir(), "aether-phanthy-opencode-")),
);
const nonce = "NATIVE_" + randomUUID().replaceAll("-", "");
const path = join(root, "nonce.txt");
await writeFile(path, nonce);
const requests: any[] = [];
const adapter = new PhanthyAdapter({
  modelLimits: () => null,
  chat: async (body: any) => {
    requests.push(body);
    const hasResult = body.messages.some((m: any) => m.role === "tool");
    const choice = hasResult
      ? { delta: { content: nonce }, finish_reason: "stop" }
      : {
          delta: {
            tool_calls: [
              {
                index: 0,
                id: "native-read-once",
                type: "function",
                function: {
                  name: "read",
                  arguments: "",
                },
              },
            ],
          },
          finish_reason: null,
        };
    const events = [
      { choices: [{ index: 0, ...choice }] },
      ...(hasResult
        ? []
        : [
            {
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: null,
                        type: "function",
                        function: {
                          arguments: JSON.stringify({ filePath: path }),
                        },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            },
            { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
          ]),
      {
        choices: [],
        usage: {
          prompt_tokens: 100,
          completion_tokens: 20,
          total_tokens: 120,
          prompt_tokens_details: { cached_tokens: 30 },
          completion_tokens_details: { reasoning_tokens: 5 },
        },
      },
    ];
    return new Response(
      events.map((e) => "data: " + JSON.stringify(e) + "\n\n").join("") +
        "data: [DONE]\n\n",
      { headers: { "content-type": "text/event-stream" } },
    );
  },
});
const key = "owned-native-tool-fixture-key-0000";
const server = createGateway(
  {
    port: 18870,
    parameterPolicy: "compatible",
    aliases: {
      owned: {
        enabled: true,
        adapter: "phanthy-client",
        model: "fixture",
        capabilities: { tools: true, reasoning: true },
      },
    },
  },
  key,
  { adapters: { "phanthy-client": adapter } },
);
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
            name: "Native fixture",
            reasoning: true,
            interleaved: { field: "reasoning_content" },
            limit: { context: 1000000, output: 128000 },
          },
        },
      },
    },
    model: "cortex/owned",
    small_model: "cortex/owned",
    plugin: [],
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
      "Native tool fixture",
      `Read ${path} with the read tool and reply with its exact contents.`,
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
  child.stdout.on("data", (b) => (output += b));
  child.stderr.resume();
  const timer = setTimeout(() => child.kill(), 30000);
  const [exit] = await once(child, "exit");
  clearTimeout(timer);
  const events = output.split("\n").flatMap((l) => {
    try {
      return [JSON.parse(l)];
    } catch {
      return [];
    }
  });
  assert.equal(
    exit,
    0,
    JSON.stringify(events.filter((e) => e.type === "error")),
  );
  assert.equal(requests.length, 2);
  assert.ok(requests[0].tools.some((t: any) => t.function.name === "read"));
  assert.equal(
    requests[1].messages.find(
      (m: any) => m.role === "assistant" && m.tool_calls,
    )?.tool_calls[0].id,
    "native-read-once",
  );
  const results = requests[1].messages.filter((m: any) => m.role === "tool");
  assert.ok(
    JSON.stringify(results).includes(nonce),
    JSON.stringify({
      toolResults: results,
      toolEvents: events.filter((e) => e.type === "tool_use"),
    }),
  );
  assert.ok(
    events.some(
      (e) => e.type === "tool_use" && e.part?.state?.status === "completed",
    ),
  );
  assert.ok(
    events.some((e) => e.type === "text" && e.part?.text?.includes(nonce)),
  );
  const db = new DatabaseSync(join(root, "data/opencode/opencode.db"), {
    readOnly: true,
  });
  const rows = db
    .prepare(
      "select data from message where json_extract(data,'$.role')='assistant'",
    )
    .all()
    .map((r: any) => JSON.parse(r.data));
  db.close();
  assert.ok(
    rows.some((r) => r.tokens?.input > 0 && r.tokens?.cache?.read === 30),
  );
  console.log(
    JSON.stringify({
      passed: true,
      scope:
        "Installed OpenCode with synthetic Phanthy native chat and one owned temporary-file read",
      cloudInference: false,
      nativeToolRoundtrip: true,
      originalToolIdPreserved: true,
      toolResultsForwarded: true,
      contextLimit: 1000000,
      cacheTokens: 30,
      httpRequests: requests.length,
    }),
  );
} finally {
  await new Promise<void>((r) => server.close(() => r()));
  await rm(root, { recursive: true, force: true });
}
