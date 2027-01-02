import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  listClientBackups,
  previewClientWrite,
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

  it("TC-49: keeps latest 5 backups with 0600 mode (including first backup) and restores byte-for-byte", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "cortex-bak-"));
    try {
      const cfgPath = path.join(dir, "opencode.json");
      await writeFile(cfgPath, JSON.stringify({ step: 0 }), "utf8");
      await chmod(cfgPath, 0o644);
      let beforeLast = "";
      let firstBackupMode = "";
      for (let i = 1; i <= 6; i += 1) {
        if (i === 6) beforeLast = await readFile(cfgPath, "utf8");
        const res = await writeClientConfig({
          clientId: "opencode",
          configPathOverride: cfgPath,
          baseUrl: "http://127.0.0.1:3425/v1",
          apiKey: `key_${i}`,
          routes: [{ name: `r${i}`, label: `r${i}` }],
          primaryRoute: `r${i}`,
          setAsDefault: false,
        });
        if (i === 1 && res.backupPath && process.platform !== "win32") {
          firstBackupMode = ((await stat(res.backupPath)).mode & 0o777).toString(8);
        }
      }
      if (process.platform !== "win32") {
        assert.equal(firstBackupMode, "600");
      }
      const baks = await listClientBackups(cfgPath);
      assert.equal(baks.length, 5, `Expected exactly 5 backups, got ${baks.length}`);
      if (process.platform !== "win32") {
        for (const bak of baks) {
          assert.equal(((await stat(bak)).mode & 0o777).toString(8), "600");
        }
      }
      await restoreClientBackup("opencode", cfgPath);
      assert.equal(await readFile(cfgPath, "utf8"), beforeLast);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("TC-48 (TOML): rejects malformed config.toml without backup or overwrite", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "cortex-toml-bad-"));
    try {
      const codexPath = path.join(dir, "config.toml");
      const broken = `model = "unclosed string\nfoo = = 123\n`;
      await writeFile(codexPath, broken, "utf8");
      await assert.rejects(
        writeClientConfig({
          clientId: "codex",
          configPathOverride: codexPath,
          baseUrl: "http://127.0.0.1:3425/v1",
          apiKey: "ctx_codex",
          routes: [{ name: "coding", label: "coding" }],
          primaryRoute: "coding",
          setAsDefault: false,
        }),
        /config_parse_failed|TOML/,
      );
      assert.equal(await readFile(codexPath, "utf8"), broken);
      assert.equal((await listClientBackups(codexPath)).length, 0);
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
        `# keep comment\n[model_providers.other]\nbase_url = "https://x"\n\n[model_providers.cortex]\nname = "Old"\n\n[model_providers.cortex.http_headers]\nX-Old = "1"\n\n[mcp_servers.fs]\ncommand = "fs"\n`,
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
      assert.ok(!cx.includes("[model_providers.cortex.http_headers]"));
      assert.ok(cx.includes("ctx_codex_real"));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("merges provider.cortex into opencode.jsonc while preserving historical custom models and removing unchecked synced routes", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "cortex-oc-merge-"));
    try {
      const cfgPath = path.join(dir, "opencode.jsonc");
      const original = `{
        "model": "other/model",
        "provider": {
          "cortex": {
            "options": { "baseURL": "http://127.0.0.1:18870/v1", "apiKey": "old_key" },
            "models": {
              "historical-custom": { "name": "My Custom" },
              "old-synced": { "name": "Old Synced" }
            }
          }
        }
      }`;
      await writeFile(cfgPath, original, "utf8");

      await writeClientConfig({
        clientId: "opencode",
        configPathOverride: cfgPath,
        providerKey: "cortex",
        providerName: "Cortex",
        baseUrl: "http://127.0.0.1:3425/v1",
        apiKey: "ctx_key",
        routes: [
          {
            name: "deepseek-v4.1-flash-1214",
            label: "deepseek-v4.1-flash-1214",
            contextWindow: 1048576,
            maxOutputTokens: 32768,
            reasoning: true,
          },
        ],
        previousSyncedRoutes: ["old-synced"],
        primaryRoute: "deepseek-v4.1-flash-1214",
        setAsDefault: false,
      });

      const after = JSON.parse(await readFile(cfgPath, "utf8"));
      assert.equal(after.model, "other/model");
      assert.equal(after.provider.cortex.npm, "@ai-sdk/openai-compatible");
      assert.equal(after.provider.cortex.name, "Cortex");
      assert.equal(after.provider.cortex.options.baseURL, "http://127.0.0.1:3425/v1");
      assert.equal(after.provider.cortex.options.includeUsage, true);
      assert.ok(after.provider.cortex.models["historical-custom"]);
      assert.equal(after.provider.cortex.models["old-synced"], undefined);
      const m = after.provider.cortex.models["deepseek-v4.1-flash-1214"];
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

  it("emits OpenCode compaction/missing-context/duplicate-provider warnings and builds dynamic variants", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "cortex-oc-warn-"));
    try {
      const cfgPath = path.join(dir, "opencode.jsonc");
      const original = `{
        "compaction": { "auto": true, "buffer": "75%" },
        "provider": {
          "cortex-next": {
            "options": { "baseURL": "http://127.0.0.1:3425/v1", "apiKey": "old" },
            "models": { "stale": { "limit": { "context": 350000 } } }
          }
        }
      }`;
      await writeFile(cfgPath, original, "utf8");

      const preview = await previewClientWrite({
        clientId: "opencode",
        configPathOverride: cfgPath,
        providerKey: "cortex",
        providerName: "Cortex",
        baseUrl: "http://127.0.0.1:3425/v1",
        apiKey: "ctx_secret",
        routes: [
          {
            name: "deepseek-1m",
            label: "deepseek-1m",
            contextWindow: 1048576,
            maxOutputTokens: 16384,
            reasoning: true,
            reasoningEfforts: ["none", "low", "high", "max"],
          },
          {
            name: "plain-chat",
            label: "plain-chat",
            contextWindow: 131072,
            reasoning: false,
          },
          {
            name: "fixed-think",
            label: "fixed-think",
            reasoning: true,
            reasoningEfforts: [],
          },
        ],
        primaryRoute: "deepseek-1m",
        setAsDefault: false,
      });

      assert.ok(preview.warnings?.some((w) => w.includes('compaction.buffer') && w.includes('"75%"')));
      assert.ok(preview.warnings?.some((w) => w.includes("fixed-think") && w.includes("200K")));
      assert.ok(preview.warnings?.some((w) => w.includes("cortex-next")));

      const written = await writeClientConfig({
        clientId: "opencode",
        configPathOverride: cfgPath,
        providerKey: "cortex",
        providerName: "Cortex",
        baseUrl: "http://127.0.0.1:3425/v1",
        apiKey: "ctx_secret",
        routes: [
          {
            name: "deepseek-1m",
            label: "deepseek-1m",
            contextWindow: 1048576,
            maxOutputTokens: 16384,
            reasoning: true,
            reasoningEfforts: ["none", "low", "high", "max"],
          },
          {
            name: "plain-chat",
            label: "plain-chat",
            contextWindow: 131072,
            reasoning: false,
          },
          {
            name: "fixed-think",
            label: "fixed-think",
            reasoning: true,
            reasoningEfforts: [],
          },
        ],
        primaryRoute: "deepseek-1m",
        setAsDefault: false,
      });
      assert.ok(written.warnings?.length === 3);

      const after = JSON.parse(await readFile(cfgPath, "utf8"));
      // Existing compaction and cortex-next untouched
      assert.deepEqual(after.compaction, { auto: true, buffer: "75%" });
      assert.ok(after.provider["cortex-next"]);

      const deepseek = after.provider.cortex.models["deepseek-1m"];
      assert.deepEqual(deepseek.limit, { context: 1048576, output: 16384 });
      assert.deepEqual(deepseek.variants, {
        none: { reasoningEffort: "none" },
        low: { reasoningEffort: "low" },
        high: { reasoningEffort: "high" },
        xhigh: { reasoningEffort: "xhigh" },
        max: { reasoningEffort: "max" },
      });

      const plain = after.provider.cortex.models["plain-chat"];
      assert.equal(plain.reasoning, false);
      assert.equal(plain.interleaved, undefined);
      assert.equal(plain.variants, undefined);

      const fixed = after.provider.cortex.models["fixed-think"];
      assert.equal(fixed.reasoning, true);
      assert.equal(fixed.limit, undefined);
      assert.equal(fixed.variants, undefined);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
