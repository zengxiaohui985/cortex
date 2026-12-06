import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { createGateway } from "../apps/gateway/main.ts";
import { RequestStore } from "../packages/core/store.ts";
const root = await mkdtemp(join(tmpdir(), "opencode-fixed-tier-"));
const reports: any[] = [];
try {
  for (const fixed of [false, true]) {
    const store = new RequestStore();
    let backendCalls = 0;
    const server = createGateway(
      {
        port: 18870,
        parameterPolicy: "compatible",
        experimentalToolProtocol: true,
        aliases: {
          "deepseek-4.1-flash": {
            enabled: true,
            adapter: "antigravity-client",
            model: "fixture-fixed-tier",
            capabilities: { reasoning: true, tools: true, images: true },
          },
        },
      },
      "owned-fixture-key-for-validation-32",
      {
        store,
        adapters: {
          "antigravity-client": {
            async complete(
              _model: any,
              messages: any[],
              _signal: any,
              options: any,
            ) {
              backendCalls++;
              assert.equal(options.effort, undefined);
              const open = messages
                .at(-1)
                ?.content.match(/<gateway_text_[a-f0-9]+>/)?.[0];
              return {
                content: open
                  ? open + "READY" + open.replace("<", "</")
                  : "READY",
              };
            },
          },
        },
      },
    );
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const model = {
        name: "DeepSeek V4.1 Flash",
        reasoning: true,
        interleaved: { field: "reasoning_content" },
        limit: { context: 32768, output: 2048 },
        ...(fixed
          ? {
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
                ].map((e) => [e, { disabled: true }]),
              ),
            }
          : {}),
      };
      const config = {
        provider: {
          "local-gateway": {
            name: "Aether",
            npm: "@ai-sdk/openai-compatible",
            options: {
              baseURL: `http://127.0.0.1:${(server.address() as any).port}/v1`,
              apiKey: "owned-fixture-key-for-validation-32",
            },
            models: { "deepseek-4.1-flash": model },
          },
        },
        model: "local-gateway/deepseek-4.1-flash",
        small_model: "local-gateway/deepseek-4.1-flash",
        plugin: [],
        permission: { "*": "deny" },
      };
      const dir = join(root, fixed ? "fixed" : "baseline");
      const child = spawn(
        "opencode",
        [
          "run",
          "--pure",
          "--format",
          "json",
          "--title",
          "Fixed-tier fixture",
          "--variant",
          "medium",
          "Reply READY only",
        ],
        {
          cwd: root,
          env: {
            PATH: process.env.PATH ?? "",
            TMPDIR: tmpdir(),
            LANG: "en_US.UTF-8",
            XDG_CONFIG_HOME: join(dir, "config"),
            XDG_DATA_HOME: join(dir, "data"),
            XDG_CACHE_HOME: join(dir, "cache"),
            XDG_STATE_HOME: join(dir, "state"),
            OPENCODE_TEST_HOME: join(dir, "home"),
            OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
            OPENCODE_DISABLE_AUTOUPDATE: "true",
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let output = "",
        stderr = "";
      child.stdout.on("data", (b) => (output += b));
      child.stderr.on("data", (b) => (stderr = (stderr + b).slice(-2000)));
      const timer = setTimeout(() => child.kill(), 30000);
      const [exit] = await once(child, "exit");
      clearTimeout(timer);
      const row = store.recent()[0];
      assert.ok(row, "OpenCode did not call fixture gateway");
      if (fixed) {
        assert.equal(row.status, "succeeded");
        assert.equal(backendCalls, 1);
        assert.match(output, /READY/);
        assert.equal(exit, 0);
      } else {
        assert.equal(row.error_reason, "reasoning_effort_fixed_by_model");
        assert.equal(backendCalls, 0);
      }
      reports.push({
        case: fixed ? "explicitly-disabled-variants" : "automatic-variants",
        status: row.status,
        errorReason: row.error_reason,
        backendCalls,
        passed: true,
      });
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
      store.close();
    }
  }
  const report = {
    scope:
      "Installed OpenCode 1.18.31 with selected medium variant; local synthetic gateway only",
    passed: true,
    reports,
  };
  console.log(JSON.stringify(report));
  if (process.env.GATEWAY_SMOKE_REPORT)
    await writeFile(
      process.env.GATEWAY_SMOKE_REPORT,
      JSON.stringify(report, null, 2) + "\n",
    );
} finally {
  await rm(root, { recursive: true, force: true });
}
