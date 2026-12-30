import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  listClientBackups,
  restoreClientBackup,
  writeClientConfig,
} from "@cortex/platform";

describe("non-destructive client config merger (TC-47 ~ TC-50)", () => {
  it("TC-47: OpenCode JSONC merge preserves other providers, mcp, agent, plugin, default model", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "cortex-oc-"));
    try {
      const cfgPath = path.join(dir, "opencode.json");
      const original = `{
        // user comment preserved on read
        "model": "other/my-default",
        "provider": {
          "other": { "options": { "baseURL": "https://other.example/v1" } }
        },
        "mcp": { "fs": { "command": "mcp-fs" } },
        "agent": { "reviewer": { "prompt": "strict" } },
        "plugin": ["my-plugin"],
      }`;
      await writeFile(cfgPath, original, "utf8");

      const res = await writeClientConfig({
        clientId: "opencode",
        configPathOverride: cfgPath,
        baseUrl: "http://127.0.0.1:3425/v1",
        apiKey: "ctx_opencode_REAL_SECRET_1234",
        routes: [{ name: "daily-code", label: "daily-code (智能兼容)", contextWindow: 128000 }],
        primaryRoute: "daily-code",
        setAsDefault: false,
      });
      assert.ok(res.backupPath);
      const after = JSON.parse(await readFile(cfgPath, "utf8"));
      assert.equal(after.model, "other/my-default");
      assert.deepEqual(after.provider.other, { options: { baseURL: "https://other.example/v1" } });
      assert.deepEqual(after.mcp, { fs: { command: "mcp-fs" } });
      assert.deepEqual(after.agent, { reviewer: { prompt: "strict" } });
      assert.deepEqual(after.plugin, ["my-plugin"]);
      assert.equal(after.provider.cortex.options.apiKey, "ctx_opencode_REAL_SECRET_1234");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("TC-48: aborts without touching broken JSON config", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "cortex-bad-"));
    try {
      const cfgPath = path.join(dir, "opencode.json");
      const broken = "{ invalid json :::";
      await writeFile(cfgPath, broken, "utf8");
      await assert.rejects(
        () =>
          writeClientConfig({
            clientId: "opencode",
            configPathOverride: cfgPath,
            baseUrl: "http://127.0.0.1:3425/v1",
            apiKey: "ctx_test",
            routes: [{ name: "daily", label: "daily" }],
            primaryRoute: "daily",
            setAsDefault: false,
          }),
        /config_parse_failed|解析失败/,
      );
      assert.equal(await readFile(cfgPath, "utf8"), broken);
      assert.equal((await listClientBackups(cfgPath)).length, 0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("TC-49: keeps latest 5 backups and restores cleanly", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "cortex-bak-"));
    try {
      const cfgPath = path.join(dir, "opencode.json");
      await writeFile(cfgPath, JSON.stringify({ step: 0 }), "utf8");
      for (let i = 1; i <= 6; i += 1) {
        await writeClientConfig({
          clientId: "opencode",
          configPathOverride: cfgPath,
          baseUrl: "http://127.0.0.1:3425/v1",
          apiKey: `key_${i}`,
          routes: [{ name: `r${i}`, label: `r${i}` }],
          primaryRoute: `r${i}`,
          setAsDefault: false,
        });
      }
      const baks = await listClientBackups(cfgPath);
      assert.ok(baks.length <= 5, `Expected <= 5 backups, got ${baks.length}`);
      await restoreClientBackup("opencode", cfgPath);
      assert.ok((await readFile(cfgPath, "utf8")).length > 0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("TC-50: Claude Code 4-key env merge & Codex TOML section merge", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "cortex-cc-"));
    try {
      const ccPath = path.join(dir, "settings.json");
      await writeFile(
        ccPath,
        JSON.stringify({ env: { MY_VAR: "keep" }, hooks: { pre: [] }, mcpServers: { s1: {} } }),
        "utf8",
      );
      await writeClientConfig({
        clientId: "claude-code",
        configPathOverride: ccPath,
        baseUrl: "http://127.0.0.1:3425",
        apiKey: "ctx_cc_real",
        routes: [{ name: "main", label: "main" }],
        primaryRoute: "main",
        fastRoute: "fast",
        setAsDefault: true,
      });
      const cc = JSON.parse(await readFile(ccPath, "utf8"));
      assert.equal(cc.env.MY_VAR, "keep");
      assert.equal(cc.env.ANTHROPIC_BASE_URL, "http://127.0.0.1:3425");
      assert.deepEqual(cc.hooks, { pre: [] });
      assert.deepEqual(cc.mcpServers, { s1: {} });

      const codexPath = path.join(dir, "config.toml");
      await writeFile(
        codexPath,
        `# keep comment\n[model_providers.other]\nbase_url = "https://x"\n\n[mcp_servers.fs]\ncommand = "fs"\n`,
        "utf8",
      );
      await writeClientConfig({
        clientId: "codex",
        configPathOverride: codexPath,
        baseUrl: "http://127.0.0.1:3425/v1",
        apiKey: "ctx_codex_real",
        routes: [{ name: "coding", label: "coding" }],
        primaryRoute: "coding",
        setAsDefault: false,
      });
      const cx = await readFile(codexPath, "utf8");
      assert.ok(cx.includes("# keep comment"));
      assert.ok(cx.includes("[model_providers.other]"));
      assert.ok(cx.includes("[mcp_servers.fs]"));
      assert.ok(cx.includes("[model_providers.cortex]"));
      assert.ok(cx.includes("ctx_codex_real"));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("writes provider.cortex-next into opencode.jsonc alongside existing provider.cortex with full OpenCode schema", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "cortex-oc-next-"));
    try {
      const cfgPath = path.join(dir, "opencode.jsonc");
      const original = `{
        "model": "cortex/Qwen4-Max",
        "provider": {
          "cortex": {
            "options": { "baseURL": "http://127.0.0.1:18870/v1", "apiKey": "old_key" }
          }
        }
      }`;
      await writeFile(cfgPath, original, "utf8");

      await writeClientConfig({
        clientId: "opencode",
        configPathOverride: cfgPath,
        providerKey: "cortex-next",
        providerName: "Cortex Next",
        baseUrl: "http://127.0.0.1:3425/v1",
        apiKey: "ctx_next_key",
        routes: [
          {
            name: "deepseek-v4.1-flash-1214",
            label: "deepseek-v4.1-flash-1214 (智能兼容)",
            contextWindow: 1048576,
            maxOutputTokens: 32768,
            reasoning: true,
          },
        ],
        primaryRoute: "deepseek-v4.1-flash-1214",
        setAsDefault: false,
      });

      const after = JSON.parse(await readFile(cfgPath, "utf8"));
      assert.equal(after.model, "cortex/Qwen4-Max");
      assert.equal(after.provider.cortex.options.baseURL, "http://127.0.0.1:18870/v1");
      assert.equal(after.provider["cortex-next"].npm, "@ai-sdk/openai-compatible");
      assert.equal(after.provider["cortex-next"].name, "Cortex Next");
      assert.equal(after.provider["cortex-next"].options.baseURL, "http://127.0.0.1:3425/v1");
      assert.equal(after.provider["cortex-next"].options.includeUsage, true);
      const m = after.provider["cortex-next"].models["deepseek-v4.1-flash-1214"];
      assert.equal(m.tool_call, true);
      assert.equal(m.attachment, true);
      assert.deepEqual(m.modalities, { input: ["text", "image"], output: ["text"] });
      assert.equal(m.reasoning, true);
      assert.deepEqual(m.interleaved, { field: "reasoning_content" });
      assert.deepEqual(m.limit, { context: 1048576, output: 32768 });
      assert.deepEqual(m.variants.high, { reasoningEffort: "high" });
      assert.deepEqual(m.variants.xhigh, { reasoningEffort: "xhigh" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
