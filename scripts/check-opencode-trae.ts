import { createGateway } from "../apps/gateway/main.ts";
import { traeFixture } from "../tests/helpers/trae-fixture.ts";
import { once } from "node:events";
import { spawn } from "node:child_process";
import {
  mkdtemp,
  writeFile,
  rm,
  realpath,
  mkdir,
  readFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
const root = await realpath(
  await mkdtemp(join(tmpdir(), "cortex-trae-opencode-")),
);
const nonce = "TRAE_" + randomUUID().replaceAll("-", "");
const path = join(root, "nonce.txt");
await writeFile(path, nonce);
const requests: any[] = [];
const fixture = traeFixture((prompt, index) => {
  requests.push({ prompt });
  const open = [...prompt.matchAll(/<gateway_result_[a-f0-9]+>/g)].at(-1)?.[0];
  assert.ok(open);
  return (
    open +
    JSON.stringify(
      index === 1
        ? { text: "", calls: [{ name: "read", arguments: { filePath: path } }] }
        : { text: nonce, calls: [] },
    ) +
    open.replace("<", "</")
  );
});
const adapter = fixture.adapter;
const pluginDir = join(root, "config/opencode/plugins");
await mkdir(pluginDir, { recursive: true });
await writeFile(
  join(pluginDir, "cortex-workloads.ts"),
  await readFile(
    new URL("../integrations/opencode-v1/aether-workloads.ts", import.meta.url),
    "utf8",
  ),
);
const key = "owned-native-tool-fixture-key-0000";
const server = createGateway(
  {
    port: 18870,
    parameterPolicy: "compatible",
    experimentalToolProtocol: true,
    aliases: {
      owned: {
        enabled: true,
        adapter: "trae-client",
        model: "fixture",
        capabilities: { tools: true, reasoning: true },
      },
    },
  },
  key,
  { adapters: { "trae-client": adapter } },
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
          owned: {
            name: "Trae fixture",
            reasoning: true,
            interleaved: { field: "reasoning_content" },
            limit: { context: 300000, output: 0 },
          },
        },
      },
    },
    model: "local-gateway/owned",
    small_model: "local-gateway/owned",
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
      "Trae tool fixture",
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
  assert.equal(
    fixture.threads,
    1,
    "OpenCode tool replies must continue the same native Trae thread",
  );
  assert.ok(requests[0].prompt.includes('"name":"read"'));
  assert.ok(
    requests[1].prompt.includes(nonce),
    "OpenCode must return the actual file contents",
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
    rows.some((r) => r.tokens?.input > 0 && r.tokens?.cache?.read === 900),
  );
  console.log(
    JSON.stringify({
      passed: true,
      scope:
        "Installed OpenCode through TraeAdapter with synthetic app-server and one owned temporary-file read",
      cloudInference: false,
      clientToolRoundtrip: true,
      ledgerToolRoundtrip: true,
      toolResultsForwarded: true,
      contextLimit: 300000,
      cacheTokens: 900,
      httpRequests: requests.length,
    }),
  );
} finally {
  await new Promise<void>((r) => server.close(() => r()));
  await adapter.dispose();
  await rm(root, { recursive: true, force: true });
}
