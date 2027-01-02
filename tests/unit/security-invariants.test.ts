import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  defaultPrivacySettings,
  scrubSensitiveText,
} from "@cortex/contracts";
import {
  assertSafeHostCwd,
  EnvelopeSecretStore,
  previewClientWrite,
} from "@cortex/platform";
import {
  assertNotSelfLoopUrl,
  isLoopbackHost,
  PrivacySession,
} from "@cortex/privacy";
import http from "node:http";
import { ErrorLogger } from "@cortex/storage";
import { startCortexGateway } from "../../apps/gateway/src/main.ts";
import { isAllowedAdminHost } from "../../apps/gateway/src/static.ts";
import { appendDebugTrace } from "../../packages/backends/src/shared/debug-trace.ts";
import { assertProperty } from "../_helpers/property.ts";

describe("Batch 1 security invariants & property tests", () => {
  it("Invariant I1: EnvelopeSecretStore never wipes vault on missing/corrupt master key & stays consistent under concurrent ops", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "cortex-vault-i1-"));
    const prevDisable = process.env.CORTEX_DISABLE_KEYCHAIN;
    process.env.CORTEX_DISABLE_KEYCHAIN = "1";
    try {
      const vaultPath = path.join(dir, "secrets.vault");
      const keyPath = `${vaultPath}.key`;

      const store1 = new EnvelopeSecretStore(vaultPath);
      await store1.set("k1", "v1-initial");
      await store1.set("k2", "v2-initial");
      assert.equal(await store1.healthCheck(), true);
      const originalVaultBytes = readFileSync(vaultPath, "utf8");
      const originalKeyHex = readFileSync(keyPath, "utf8");

      // Missing key while vault exists MUST refuse and NEVER overwrite secrets.vault
      unlinkSync(keyPath);
      const storeMissingKey = new EnvelopeSecretStore(vaultPath);
      await assert.rejects(() => storeMissingKey.get("k1"), /保险箱|密钥/);
      await assert.rejects(() => storeMissingKey.set("k3", "boom"), /保险箱|密钥/);
      assert.equal(await storeMissingKey.healthCheck(), false);
      assert.equal(readFileSync(vaultPath, "utf8"), originalVaultBytes);
      assert.equal(existsSync(keyPath), false);

      // Corrupt key while vault exists MUST refuse and NEVER overwrite secrets.vault
      writeFileSync(keyPath, "ff".repeat(32), "utf8");
      const storeWrongKey = new EnvelopeSecretStore(vaultPath);
      await assert.rejects(() => storeWrongKey.get("k1"));
      await assert.rejects(() => storeWrongKey.set("k3", "boom"));
      assert.equal(await storeWrongKey.healthCheck(), false);
      assert.equal(readFileSync(vaultPath, "utf8"), originalVaultBytes);

      // Restore original master key -> original data is intact
      writeFileSync(keyPath, originalKeyHex, "utf8");
      const storeRestored = new EnvelopeSecretStore(vaultPath);
      assert.equal(await storeRestored.get("k1"), "v1-initial");
      assert.equal(await storeRestored.get("k2"), "v2-initial");

      // Concurrent state-machine property test: serialized queue preserves linearizable map semantics
      const storeConc = new EnvelopeSecretStore(path.join(dir, "conc.vault"));
      const model = new Map<string, string>();
      await assertProperty("secret_store_concurrent_ops", { seed: 0x11a01, runs: 25 }, async (rng) => {
        const batch: Array<Promise<void>> = [];
        const keys = ["alpha", "beta", "gamma", "delta"];
        for (let step = 0; step < 8; step += 1) {
          const k = rng.pick(keys);
          if (rng.bool(0.75)) {
            const v = rng.string({ minLen: 1, maxLen: 24 });
            model.set(k, v);
            batch.push(storeConc.set(k, v));
          } else {
            model.delete(k);
            batch.push(storeConc.delete(k));
          }
        }
        await Promise.all(batch);
        const reopened = new EnvelopeSecretStore(path.join(dir, "conc.vault"));
        for (const k of keys) {
          assert.equal(await reopened.get(k), model.get(k) ?? null);
        }
      });
    } finally {
      if (prevDisable === undefined) delete process.env.CORTEX_DISABLE_KEYCHAIN;
      else process.env.CORTEX_DISABLE_KEYCHAIN = prevDisable;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Invariant I2: PrivacySession lossless round-trip on JSON tool args, ctx_, reasoningContent, & anti-cx1 bypass", async () => {
    // Fake cx1 literal must NOT bypass following secret
    const psBypass = new PrivacySession(defaultPrivacySettings());
    const trick = "cx1:email:deadbeef012345: alice@example.com";
    const encTrick = psBypass.encryptText(trick);
    assert.ok(!encTrick.includes("alice@example.com"));
    assert.equal(psBypass.restoreText(encTrick), trick);

    // ctx_ and reasoningContent encryption + stream restoration
    const psMsgs = new PrivacySession(defaultPrivacySettings());
    const msgs = psMsgs.encryptMessages([
      {
        role: "assistant",
        content: "Checking ctx_token1234567890",
        reasoningContent: "Internal token github_pat_1234567890abcdefghijkl",
      },
    ]);
    assert.ok(!String(msgs[0].content).includes("ctx_token1234567890"));
    assert.ok(!String(msgs[0].reasoningContent).includes("github_pat_1234567890abcdefghijkl"));
    assert.equal(psMsgs.restoreText(String(msgs[0].content)), "Checking ctx_token1234567890");
    assert.equal(
      psMsgs.restoreText(String(msgs[0].reasoningContent)),
      "Internal token github_pat_1234567890abcdefghijkl",
    );

    // Property test: random secrets containing quotes, backslashes, hashes, newlines round-trip cleanly through JSON tool_call
    await assertProperty("privacy_json_toolcall_roundtrip", { seed: 0x22b02, runs: 150 }, (rng) => {
      const ps = new PrivacySession(defaultPrivacySettings());
      const secretCore = rng.string({
        minLen: 6,
        maxLen: 20,
        alphabet: 'abcXYZ01289_-/!@#$%^&*+= "\\\n\t',
      });
      const apiToken = `sk-${rng.string({ minLen: 18, maxLen: 24, alphabet: "abcdefghijklmnopqrstuvwxyz0123456789" })}`;
      const email = `${rng.string({ minLen: 4, maxLen: 8, alphabet: "abcdef0123" })}@corp.example.com`;
      const rawContent = [
        `password: "${secretCore.replace(/[\r\n]/g, " ")}"`,
        `token=${apiToken}`,
        `user=${email}`,
      ].join(" | ");
      const enc = ps.encryptText(rawContent);
      assert.ok(!enc.includes(apiToken), "apiToken leaked");
      assert.ok(!enc.includes(email), "email leaked");
      assert.ok(!/\bcx1:cx1:/.test(enc), "double-encrypted sentinel corrupted placeholder");

      const argsJson = JSON.stringify({ payload: enc, nested: [{ note: enc }] });
      const restored = ps.restoreToolCall({ id: "t1", name: "edit", arguments: argsJson });
      const parsed = JSON.parse(restored.arguments) as { payload: string; nested: Array<{ note: string }> };
      assert.equal(parsed.payload, rawContent);
      assert.equal(parsed.nested[0].note, rawContent);
    });
  });

  it("Invariant I3: assertSafeHostCwd blocks null bytes, files, homedir, symlinks to blocked paths, extraBlockedPaths, & UNC paths", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "cortex-cwd-i3-"));
    try {
      const safeDir = path.join(dir, "workspace");
      const blockedDataDir = path.join(dir, "cortex-data");
      const secretFile = path.join(dir, "not-a-dir.txt");
      const symlinkEscape = path.join(dir, "escape-link");
      rmSync(safeDir, { recursive: true, force: true });
      writeFileSync(secretFile, "hi", "utf8");
      symlinkSync(blockedDataDir, symlinkEscape);

      await assert.rejects(() => assertSafeHostCwd("\0/tmp"), /workspace_not_allowed|有效/);
      await assert.rejects(() => assertSafeHostCwd("~"), /workspace_not_allowed|主目录/);
      await assert.rejects(() => assertSafeHostCwd(os.homedir()), /workspace_not_allowed|主目录/);
      await assert.rejects(() => assertSafeHostCwd(secretFile), /workspace_not_allowed|文件夹/);
      await assert.rejects(
        () => assertSafeHostCwd("\\\\server\\share\\proj", { platform: "win32" }),
        /workspace_not_allowed|根目录/,
      );

      // Extra blocked dir (like gateway dataDir) + symlink escape into it
      const { mkdirSync } = await import("node:fs");
      mkdirSync(safeDir, { recursive: true });
      mkdirSync(blockedDataDir, { recursive: true });
      assert.equal(
        await assertSafeHostCwd(safeDir, { extraBlockedPaths: [blockedDataDir] }),
        await import("node:fs/promises").then((m) => m.realpath(safeDir)),
      );
      await assert.rejects(
        () => assertSafeHostCwd(blockedDataDir, { extraBlockedPaths: [blockedDataDir] }),
        /workspace_not_allowed|高危/,
      );
      await assert.rejects(
        () => assertSafeHostCwd(symlinkEscape, { extraBlockedPaths: [blockedDataDir] }),
        /workspace_not_allowed|高危/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Invariant I4: assertNotSelfLoopUrl & isLoopbackHost block all IPv4/IPv6 loopback variants at listenPort while allowing safe ports", async () => {
    await assertProperty("loopback_ssrf_variants", { seed: 0x44d04, runs: 150 }, (rng) => {
      const listenPort = rng.int(3000, 60000);
      const b = rng.int(0, 255);
      const c = rng.int(0, 255);
      const d = rng.int(1, 254);
      const hiHex = ((127 << 8) | b).toString(16);
      const loHex = ((c << 8) | d).toString(16);
      const variants = [
        `http://127.${b}.${c}.${d}:${listenPort}/v1`,
        `http://0.0.0.0:${listenPort}/v1`,
        `http://[::]:${listenPort}/v1`,
        `http://[::1]:${listenPort}/v1`,
        `http://[0:0:0:0:0:0:0:1]:${listenPort}/v1`,
        `http://[::ffff:127.${b}.${c}.${d}]:${listenPort}/v1`,
        `http://[::ffff:${hiHex}:${loHex}]:${listenPort}/v1`,
        `http://localhost.:${listenPort}/v1`,
        `http://sub.localhost:${listenPort}/v1`,
      ];
      for (const u of variants) {
        assert.throws(() => assertNotSelfLoopUrl(u, listenPort), { code: "self_loop_detected" });
      }

      // Non-loopback or different loopback port (e.g. Ollama) succeeds
      const diffPort = listenPort === 11434 ? 11435 : 11434;
      assert.doesNotThrow(() => assertNotSelfLoopUrl(`http://127.${b}.${c}.${d}:${diffPort}/v1`, listenPort));
      assert.equal(isLoopbackHost(`128.${b}.${c}.${d}`), false);
    });

    assert.throws(() => assertNotSelfLoopUrl("http://user:pass@example.com/v1", 3425), /用户名或密码/);
    assert.throws(() => assertNotSelfLoopUrl("file:///etc/passwd", 3425), /仅支持 http\/https/);
  });

  it("Invariant I10: scrubSensitiveText, ErrorLogger, and appendDebugTrace keep valid JSONL and redact random secrets", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "cortex-log-i10-"));
    try {
      const errFile = path.join(dir, "errors.jsonl");
      const traceFile = path.join(dir, "latest.jsonl");
      const logger = new ErrorLogger(errFile, { echoStderr: false });

      await assertProperty("log_redaction_valid_jsonl", { seed: 0x55e05, runs: 80 }, (rng) => {
        const randTok = rng.string({ minLen: 22, maxLen: 28, alphabet: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789" });
        const passRaw = rng.string({ minLen: 8, maxLen: 16, alphabet: 'abc123"\\_' });
        const dbUrl = `postgresql://admin:${randTok}@db.internal:5432/prod`;
        const bearer = `Bearer ${randTok}`;
        const ctxTok = `ctx_${randTok}`;
        const msg = `${bearer} ${ctxTok} ${dbUrl} {"password":"${passRaw}"}`;
        const scrubbed = scrubSensitiveText(msg);
        assert.ok(!scrubbed.includes(randTok));

        logger.log({
          source: "gateway",
          errorCode: "upstream_error",
          message: msg,
          details: { nested: { apiKey: `sk-${randTok}`, authorization: bearer } },
        });
      });

      const errLines = readFileSync(errFile, "utf8").trim().split("\n");
      assert.equal(errLines.length, 80);
      for (const l of errLines) {
        const obj = JSON.parse(l) as Record<string, unknown>;
        assert.ok(obj.errorCode);
        assert.ok(!JSON.stringify(obj).includes("postgresql://admin:"));
      }

      appendDebugTrace(traceFile, {
        channel: "trae-bridge",
        preset: "enhanced",
        wireProtocol: "bridge_rpc",
        model: "glm",
        endpoint: "http://127.0.0.1:9999",
        headers: {
          "x-user-id": "secret-uid-999",
          "x-lobsterai-user-message": "private-prompt",
          authorization: "Bearer sk-12345678901234567890",
        },
        systemPrompt: "Authorization: Bearer super_secret_token_value_123456",
        outboundBody: { secret: "sk-12345678901234567890" },
        rawResponseFrames: ["Bearer another_secret_token_value_999"],
        error: "failed with ghp_12345678901234567890abcdef",
      });
      const traceRaw = readFileSync(traceFile, "utf8");
      assert.ok(!traceRaw.includes("secret-uid-999"));
      assert.ok(!traceRaw.includes("private-prompt"));
      assert.ok(!traceRaw.includes("super_secret_token_value_123456"));
      assert.ok(!traceRaw.includes("another_secret_token_value_999"));
      assert.ok(!traceRaw.includes("sk-12345678901234567890"));
      assert.ok(!traceRaw.includes("ghp_12345678901234567890abcdef"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("TOML & JSONC client config merger escapes strings & rejects unclosed comments/section injection", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "cortex-merge-"));
    try {
      const tomlPath = path.join(dir, "config.toml");
      const baseToml = [
        'note = """',
        "[model_providers.cortex]",
        '"""',
        "",
        "[model_providers.other]",
        'name = "keep-me"',
        "",
      ].join("\n");
      writeFileSync(tomlPath, baseToml, "utf8");

      await assertProperty("toml_escaping_safety", { seed: 0x66f06, runs: 80 }, async (rng) => {
        const weirdRoute = `r-${rng.string({ minLen: 3, maxLen: 12, alphabet: 'ab"\n\\#[]' })}`;
        const weirdKey = `sk-${rng.string({ minLen: 8, maxLen: 14, alphabet: 'xy"\n\\[]' })}`;
        const prev = await previewClientWrite({
          clientId: "codex",
          configPathOverride: tomlPath,
          baseUrl: `http://127.0.0.1:3425/v1`,
          apiKey: weirdKey,
          routes: [{ name: weirdRoute, label: weirdRoute }],
          primaryRoute: weirdRoute,
          setAsDefault: true,
        });
        // Re-evaluating generated TOML must not inject unexpected table headers
        const headers = prev.previewText
          .split("\n")
          .filter((l) => l.trim().startsWith("[") && !l.trim().startsWith("[[") && !l.trim().endsWith('"""'));
        assert.ok(headers.includes("[model_providers.other]"));
        assert.ok(headers.includes("[model_providers.cortex]"));
        assert.ok(!prev.previewText.includes("\n[evil]"));
      });

      const jsoncPath = path.join(dir, "opencode.jsonc");
      writeFileSync(jsoncPath, '{ /* unclosed comment "a": 1 }', "utf8");
      await assert.rejects(
        () =>
          previewClientWrite({
            clientId: "opencode",
            configPathOverride: jsoncPath,
            baseUrl: "http://127.0.0.1:3425/v1",
            apiKey: "ctx_test1234567890",
            routes: [{ name: "r1", label: "r1" }],
            primaryRoute: "r1",
            setAsDefault: false,
          }),
        { code: "config_parse_failed" },
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Gateway hardening: rejects non-loopback no-auth, admin host/session/prefix bypasses, channel origin credential swap, and CSV formulas", async () => {
    await assert.rejects(
      () =>
        startCortexGateway({
          host: "0.0.0.0",
          port: 0,
          dbPath: ":memory:",
          useMemorySecrets: true,
          requireApiKey: false,
        }),
      /非本机回环/,
    );

    const gw = await startCortexGateway({
      port: 0,
      dbPath: ":memory:",
      useMemorySecrets: true,
    });
    const adminHeaders = {
      "content-type": "application/json",
      "x-cortex-admin-session": gw.adminSession,
    };
    try {
      // /adminX must NOT match /admin static handler
      const adminPrefix = await fetch(`${gw.url}/adminX`);
      assert.equal(adminPrefix.status, 404);

      // Portless Host rejected when expectedPort != 80; allowed at 80 (use raw http.request since fetch strips Host)
      assert.equal(isAllowedAdminHost("localhost", gw.port), false);
      assert.equal(isAllowedAdminHost(`localhost:${gw.port}`, gw.port), true);
      assert.equal(isAllowedAdminHost("localhost", 80), true);
      const portlessStatus = await new Promise<number>((resolve, reject) => {
        const r = http.request(
          { hostname: "127.0.0.1", port: gw.port, path: "/admin", headers: { host: "localhost" } },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        r.on("error", reject);
        r.end();
      });
      assert.equal(portlessStatus, 403);

      // Multi-byte UTF-8 (Latin-1 char U+00E9 has JS string length 1, UTF-8 byte length 2) must return 401 (never 500)
      const multibyte = await fetch(`${gw.url}/admin/api/overview`, {
        headers: { "x-cortex-admin-session": "é".repeat(gw.adminSession.length) },
      });
      assert.equal(multibyte.status, 401);

      // Bad scheme Origin rejected
      const badOrigin = await fetch(`${gw.url}/admin/api/channels`, {
        method: "POST",
        headers: { ...adminHeaders, origin: `https://127.0.0.1:${gw.port}` },
        body: JSON.stringify({ catalogId: "codex" }),
      });
      assert.equal(badOrigin.status, 403);

      // Empty openai: name rejected & duplicate rejected with 409
      const emptyOa = await fetch(`${gw.url}/admin/api/channels`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ catalogId: "openai-custom", name: "openai:", baseUrl: "https://api.example.com/v1" }),
      });
      assert.equal(emptyOa.status, 400);

      const okOa = await fetch(`${gw.url}/admin/api/channels`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          catalogId: "openai-custom",
          name: "ext1",
          baseUrl: "https://api.one.example.com/v1",
          apiKey: "sk-original-secret-key-1234",
        }),
      });
      assert.equal(okOa.status, 201);

      const dupOa = await fetch(`${gw.url}/admin/api/channels`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          catalogId: "openai-custom",
          name: "ext1",
          baseUrl: "https://api.one.example.com/v1",
        }),
      });
      assert.equal(dupOa.status, 409);

      // Changing origin without supplying new apiKey MUST be rejected
      const originSwap = await fetch(`${gw.url}/admin/api/channels/openai%3Aext1/settings`, {
        method: "PUT",
        headers: adminHeaders,
        body: JSON.stringify({ baseUrl: "https://evil.example.net/v1" }),
      });
      assert.equal(originSwap.status, 400);

      // Add a model then delete channel -> model override must be cleaned up
      await fetch(`${gw.url}/admin/api/models`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          channelId: "openai:ext1",
          id: "ext-model",
          contextTokens: 32000,
          maxOutputTokens: 4096,
          effortMode: "none",
          nativeWords: [],
        }),
      });
      const delCh = await fetch(`${gw.url}/admin/api/channels/openai%3Aext1`, {
        method: "DELETE",
        headers: adminHeaders,
      });
      assert.equal(delCh.status, 200);
      const modelsAfter = (await (await fetch(`${gw.url}/admin/api/models`, { headers: adminHeaders })).json()) as {
        items: Array<{ channelId: string }>;
      };
      assert.equal(modelsAfter.items.some((m) => m.channelId === "openai:ext1"), false);
    } finally {
      await gw.close();
      // Idempotent second close must resolve cleanly
      await gw.close();
    }

    // CSV formula injection escaping via live /v1/chat/completions + /admin/api/usage/export
    const mockUp = http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      if (req.url?.includes("/chat/completions")) {
        res.end(
          JSON.stringify({
            choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          }),
        );
        return;
      }
      res.end(JSON.stringify({ data: [] }));
    });
    await new Promise<void>((r) => mockUp.listen(0, "127.0.0.1", r));
    const upPort = (mockUp.address() as { port: number }).port;
    const gw2 = await startCortexGateway({ port: 0, dbPath: ":memory:", useMemorySecrets: true });
    try {
      const h = { "content-type": "application/json", "x-cortex-admin-session": gw2.adminSession };
      await fetch(`${gw2.url}/admin/api/channels`, {
        method: "POST",
        headers: h,
        body: JSON.stringify({
          catalogId: "openai-custom",
          name: "csvch",
          baseUrl: `http://127.0.0.1:${upPort}/v1`,
        }),
      });
      await fetch(`${gw2.url}/admin/api/models`, {
        method: "POST",
        headers: h,
        body: JSON.stringify({
          channelId: "openai:csvch",
          id: "=cmd|' /C calc'!A0",
          contextTokens: 32000,
          maxOutputTokens: 4096,
          effortMode: "none",
          nativeWords: [],
        }),
      });
      await fetch(`${gw2.url}/admin/api/routes`, {
        method: "POST",
        headers: h,
        body: JSON.stringify({
          name: "csv-rt",
          strategy: "smart",
          toolPolicy: "enhanced",
          targets: [{ channelId: "openai:csvch", model: "=cmd|' /C calc'!A0", effort: "off" }],
        }),
      });
      const kRes = await fetch(`${gw2.url}/admin/api/keys`, {
        method: "POST",
        headers: h,
        body: JSON.stringify({ name: "csv-key" }),
      });
      const { fullKey } = (await kRes.json()) as { fullKey: string };
      const chatRes = await fetch(`${gw2.url}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${fullKey}` },
        body: JSON.stringify({ model: "csv-rt", stream: false, messages: [{ role: "user", content: "hi" }] }),
      });
      assert.equal(chatRes.status, 200);

      const expRes = await fetch(`${gw2.url}/admin/api/usage/export?range=1d`, { headers: h });
      assert.equal(expRes.status, 200);
      const csvText = await expRes.text();
      assert.ok(csvText.includes(`'=cmd|' /C calc'!A0`), `Expected formula-escaped cell in CSV:\n${csvText}`);
    } finally {
      await gw2.close();
      await new Promise<void>((r) => mockUp.close(() => r()));
    }
  });
});
