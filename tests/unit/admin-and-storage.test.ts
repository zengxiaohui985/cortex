import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import { MemorySecretStore } from "@cortex/platform";
import { ApiKeyStore, ConfigStore, openCortexDatabase, RequestStore } from "@cortex/storage";
import { startCortexGateway } from "../../apps/gateway/src/main.ts";

describe("Batch 2 Admin API, UI syntax & SQLite hot-path invariants", () => {
  it("All Admin frontend ESM files parse cleanly with zero syntax errors", () => {
    const jsRoot = path.resolve(import.meta.dirname, "../../apps/admin/js");
    const files = [
      ...readdirSync(jsRoot)
        .filter((f) => f.endsWith(".js"))
        .map((f) => path.join(jsRoot, f)),
      ...readdirSync(path.join(jsRoot, "views"))
        .filter((f) => f.endsWith(".js"))
        .map((f) => path.join(jsRoot, "views", f)),
    ];
    for (const f of files) {
      const res = spawnSync(process.execPath, ["--check", f], { encoding: "utf8" });
      assert.equal(res.status, 0, `JS syntax check failed for ${f}: ${res.stderr}`);
    }
  });

  it("RequestStore: countByAlias, LIKE %/_ escaping, single-query getOverviewStats hourly buckets, & corrupt JSON tolerance", () => {
    const db = openCortexDatabase(":memory:");
    try {
      const store = new RequestStore(db);
      const now = Date.now();
      store.insert({
        requestId: "r_pct",
        alias: "alpha%route",
        profilePreset: "enhanced",
        backendId: "codex",
        modelRequested: "gpt-5",
        modelActual: "gpt-5",
        statusCode: 200,
        durationMs: 120,
        ttftMs: 40,
        ts: now - 30 * 60_000,
        decision: { ok: true },
      });
      store.insert({
        requestId: "r_plain",
        alias: "beta-route",
        profilePreset: "enhanced",
        backendId: "codex",
        modelRequested: "gpt-5",
        modelActual: "gpt-5",
        statusCode: 200,
        durationMs: 150,
        ttftMs: 60,
        ts: now - 2 * 3_600_000 - 10_000,
        decision: { ok: true },
      });

      // Wildcard '%' in search MUST only match literal '%', not 'beta-route'
      const pctMatches = store.list({ search: "%" });
      assert.equal(pctMatches.total, 1);
      assert.equal(pctMatches.items[0].id, "r_pct");

      // countByAlias avoids N+1 LIKE queries
      const counts = store.countByAlias();
      assert.equal(counts.get("alpha%route"), 1);
      assert.equal(counts.get("beta-route"), 1);

      // SQLite CHECK blocks invalid JSON, and unexpected JSON shapes like "unexpected" never crash reads
      assert.throws(
        () => db.prepare("UPDATE request_logs SET usage_json = '{bad' WHERE request_id = ?").run("r_plain"),
        /constraint failed|json_valid/,
      );
      const listed = store.list({ limit: 10 });
      assert.equal(listed.items.length, 2);

      const ov = store.getOverviewStats();
      assert.equal(ov.todayRequests, 2);
      assert.equal(ov.hourlySeries.length, 12);
      assert.equal(ov.hourlySeries.reduce((a, b) => a + b, 0), 2);
    } finally {
      db.close();
    }
  });

  it("ApiKeyStore throttles last_used_at writes within 60s and rolls back secret on DB failure", async () => {
    const db = openCortexDatabase(":memory:");
    const secrets = new MemorySecretStore();
    try {
      const store = new ApiKeyStore(db, secrets);
      const { fullKey, summary } = await store.createKey("throttle-test");
      assert.ok(store.verifyBearerToken(fullKey));
      const row1 = db.prepare("SELECT last_used_at FROM api_keys WHERE id = ?").get(summary.id) as {
        last_used_at: number | null;
      };
      assert.ok(row1.last_used_at && row1.last_used_at > 0);

      // Backdate in DB only? Verify second immediate call does NOT touch DB within 60s
      db.prepare("UPDATE api_keys SET last_used_at = 123456 WHERE id = ?").run(summary.id);
      assert.ok(store.verifyBearerToken(fullKey));
      const row2 = db.prepare("SELECT last_used_at FROM api_keys WHERE id = ?").get(summary.id) as {
        last_used_at: number;
      };
      assert.equal(row2.last_used_at, 123456, "DB write must be throttled inside 60s window");

      // Rollback SecretStore entry if DB INSERT fails
      const poisonSecrets = new MemorySecretStore();
      db.exec("CREATE TRIGGER abort_api_key_ins BEFORE INSERT ON api_keys BEGIN SELECT RAISE(ABORT, 'forced'); END;");
      const brokenStore = new ApiKeyStore(db, poisonSecrets);
      await assert.rejects(() => brokenStore.createKey("will-fail"), /forced/);
      // SecretStore must have rolled back the key
      for (const k of (poisonSecrets as unknown as { map: Map<string, string> }).map.keys()) {
        assert.fail(`Orphaned secret left behind: ${k}`);
      }
    } finally {
      db.close();
    }
  });

  it("Admin API enforces route collision 409, model effortMode validation, client backup whitelist, tz/privacy validation, & cursor pairing", async () => {
    const gw = await startCortexGateway({ port: 0, dbPath: ":memory:", useMemorySecrets: true });
    const h = { "content-type": "application/json", "x-cortex-admin-session": gw.adminSession };
    try {
      await fetch(`${gw.url}/admin/api/channels`, {
        method: "POST",
        headers: h,
        body: JSON.stringify({ catalogId: "codex" }),
      });

      // Invalid effortMode rejected
      const badEffortMode = await fetch(`${gw.url}/admin/api/models`, {
        method: "POST",
        headers: h,
        body: JSON.stringify({
          channelId: "codex",
          id: "gpt-5.3-codex",
          effortMode: "bogus",
        }),
      });
      assert.equal(badEffortMode.status, 400);

      await fetch(`${gw.url}/admin/api/models`, {
        method: "POST",
        headers: h,
        body: JSON.stringify({ channelId: "codex", id: "gpt-5.3-codex" }),
      });

      // Create two routes, check duplicate POST 409 and rename collision 409
      const r1 = await fetch(`${gw.url}/admin/api/routes`, {
        method: "POST",
        headers: h,
        body: JSON.stringify({
          name: "r-one",
          strategy: "smart",
          toolPolicy: "enhanced",
          targets: [{ channelId: "codex", model: "gpt-5.3-codex", effort: "high" }],
        }),
      });
      assert.equal(r1.status, 201);

      const dupR1 = await fetch(`${gw.url}/admin/api/routes`, {
        method: "POST",
        headers: h,
        body: JSON.stringify({
          name: "r-one",
          strategy: "smart",
          toolPolicy: "enhanced",
          targets: [{ channelId: "codex", model: "gpt-5.3-codex", effort: "high" }],
        }),
      });
      assert.equal(dupR1.status, 409);

      await fetch(`${gw.url}/admin/api/routes`, {
        method: "POST",
        headers: h,
        body: JSON.stringify({
          name: "r-two",
          strategy: "smart",
          toolPolicy: "enhanced",
          targets: [{ channelId: "codex", model: "gpt-5.3-codex", effort: "high" }],
        }),
      });

      const renameCollide = await fetch(`${gw.url}/admin/api/routes/r-two`, {
        method: "PUT",
        headers: h,
        body: JSON.stringify({ name: "r-one" }),
      });
      assert.equal(renameCollide.status, 409);

      // Unknown clientId on restore-backup rejected with 404
      const badRestore = await fetch(`${gw.url}/admin/api/clients/evil_client/restore-backup`, {
        method: "POST",
        headers: h,
        body: "{}",
      });
      assert.equal(badRestore.status, 404);

      // Invalid timezone rejected with 400
      const badTz = await fetch(`${gw.url}/admin/api/settings`, {
        method: "PUT",
        headers: h,
        body: JSON.stringify({ checkinSchedule: { timezone: "Mars/Olympus_Mons" } }),
      });
      assert.equal(badTz.status, 400);

      // Privacy rejects non-boolean rules & strips unknown keys
      const badPriv = await fetch(`${gw.url}/admin/api/privacy`, {
        method: "PUT",
        headers: h,
        body: JSON.stringify({ rules: { email: "yes" } }),
      });
      assert.equal(badPriv.status, 400);

      const cleanPriv = await fetch(`${gw.url}/admin/api/privacy`, {
        method: "PUT",
        headers: h,
        body: JSON.stringify({ enabled: true, rules: { email: false, evil_key: true } }),
      });
      assert.equal(cleanPriv.status, 200);
      const privJson = (await cleanPriv.json()) as { rules: Record<string, unknown> };
      assert.equal(privJson.rules.email, false);
      assert.equal("evil_key" in privJson.rules, false);

      // Reserved client key name rejected
      const reservedKey = await fetch(`${gw.url}/admin/api/keys`, {
        method: "POST",
        headers: h,
        body: JSON.stringify({ name: "OpenCode" }),
      });
      assert.equal(reservedKey.status, 400);

      // Partial cursor or out-of-range page rejected with 400
      assert.equal(
        (await fetch(`${gw.url}/admin/api/requests?cursorTs=1700000000000`, { headers: h })).status,
        400,
      );
      assert.equal(
        (await fetch(`${gw.url}/admin/api/requests?page=10001`, { headers: h })).status,
        400,
      );
    } finally {
      await gw.close();
    }
  });

  it("auto-syncs connected CLI client configs on route/model updates without clobbering user compaction", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "cortex-admin-sync-"));
    const cfgPath = path.join(dir, "opencode.jsonc");
    await writeFile(
      cfgPath,
      JSON.stringify(
        {
          compaction: { auto: true, buffer: "75%" },
          provider: {
            "cortex-next": {
              options: { baseURL: "http://127.0.0.1:0/v1", apiKey: "legacy" },
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const gw = await startCortexGateway({
      port: 0,
      dbPath: ":memory:",
      useMemorySecrets: true,
      clientConfigPaths: { opencode: cfgPath },
    });
    const h = { "content-type": "application/json", "x-cortex-admin-session": gw.adminSession };
    try {
      await fetch(`${gw.url}/admin/api/channels`, {
        method: "POST",
        headers: h,
        body: JSON.stringify({ catalogId: "codex" }),
      });

      // Add 350K and 1M models
      await fetch(`${gw.url}/admin/api/models`, {
        method: "POST",
        headers: h,
        body: JSON.stringify({
          channelId: "codex",
          id: "m-350k",
          contextTokens: 350000,
          maxOutputTokens: 128000,
          effortMode: "mapped",
          nativeWords: ["low", "high"],
        }),
      });
      await fetch(`${gw.url}/admin/api/models`, {
        method: "POST",
        headers: h,
        body: JSON.stringify({
          channelId: "codex",
          id: "m-1m",
          contextTokens: 1048576,
          maxOutputTokens: 16384,
          effortMode: "mapped",
          nativeWords: ["none", "low", "high", "max"],
          cells: {
            low: { value: "low", exact: true },
            medium: { value: "high", exact: false },
            high: { value: "high", exact: true },
            max: { value: "max", exact: true },
            off: { value: "none", exact: true },
          },
        }),
      });

      // Initial route pointing to m-350k
      await fetch(`${gw.url}/admin/api/routes`, {
        method: "POST",
        headers: h,
        body: JSON.stringify({
          name: "deepseek-v4.1-flash-1214",
          strategy: "smart",
          toolPolicy: "enhanced",
          targets: [{ channelId: "codex", model: "m-350k", effort: "high" }],
        }),
      });

      // Preview detects 75% compaction buffer
      const pvRes = await fetch(`${gw.url}/admin/api/clients/opencode/preview-write`, {
        method: "POST",
        headers: h,
        body: JSON.stringify({ syncedRoutes: ["deepseek-v4.1-flash-1214"], setAsDefault: false }),
      });
      assert.equal(pvRes.status, 200);
      const pvJson = (await pvRes.json()) as { warnings?: string[] };
      assert.ok(pvJson.warnings?.some((w) => w.includes("compaction.buffer")));

      // First write connects OpenCode and writes 350K limit
      const wrRes = await fetch(`${gw.url}/admin/api/clients/opencode/write-config`, {
        method: "POST",
        headers: h,
        body: JSON.stringify({ syncedRoutes: ["deepseek-v4.1-flash-1214"], setAsDefault: false }),
      });
      assert.equal(wrRes.status, 200);
      const oc1 = JSON.parse(await readFile(cfgPath, "utf8"));
      assert.deepEqual(oc1.provider.cortex.models["deepseek-v4.1-flash-1214"].limit, {
        context: 350000,
        output: 128000,
      });

      // Update route target to 1M model -> connected OpenCode must auto-update
      const updRoute = await fetch(`${gw.url}/admin/api/routes/deepseek-v4.1-flash-1214`, {
        method: "PUT",
        headers: h,
        body: JSON.stringify({
          targets: [{ channelId: "codex", model: "m-1m", effort: "high" }],
        }),
      });
      assert.equal(updRoute.status, 200);
      const updJson = (await updRoute.json()) as { clientSync?: { syncedClients: string[] } };
      assert.deepEqual(updJson.clientSync?.syncedClients, ["opencode"]);

      const oc2 = JSON.parse(await readFile(cfgPath, "utf8"));
      assert.deepEqual(oc2.compaction, { auto: true, buffer: "75%" });
      assert.deepEqual(oc2.provider.cortex.models["deepseek-v4.1-flash-1214"].limit, {
        context: 1048576,
        output: 16384,
      });
      assert.deepEqual(oc2.provider.cortex.models["deepseek-v4.1-flash-1214"].variants, {
        none: { reasoningEffort: "none" },
        low: { reasoningEffort: "low" },
        high: { reasoningEffort: "high" },
        xhigh: { reasoningEffort: "xhigh" },
        max: { reasoningEffort: "max" },
      });

      // Removing .cortex.bak.* files must NOT disconnect a synced client or block auto-sync
      for (const f of readdirSync(dir)) {
        if (f.includes(".cortex.bak.")) await rm(path.join(dir, f));
      }
      const clRes = await fetch(`${gw.url}/admin/api/clients`, { headers: h });
      assert.equal(clRes.status, 200);
      const clJson = (await clRes.json()) as {
        items: Array<{ id: string; connected: boolean; lastBackupPath?: string }>;
      };
      const ocItem = clJson.items.find((x) => x.id === "opencode");
      assert.equal(ocItem?.connected, true);
      assert.equal(ocItem?.lastBackupPath, "");

      // Update model context limit -> connected OpenCode must auto-update
      const updModel = await fetch(`${gw.url}/admin/api/models/codex/m-1m`, {
        method: "PUT",
        headers: h,
        body: JSON.stringify({ contextTokens: 524288, maxOutputTokens: 32768 }),
      });
      assert.equal(updModel.status, 200);
      const oc3 = JSON.parse(await readFile(cfgPath, "utf8"));
      assert.deepEqual(oc3.provider.cortex.models["deepseek-v4.1-flash-1214"].limit, {
        context: 524288,
        output: 32768,
      });

      // Rename route -> old name removed, new name synced
      const renRes = await fetch(`${gw.url}/admin/api/routes/deepseek-v4.1-flash-1214`, {
        method: "PUT",
        headers: h,
        body: JSON.stringify({ name: "deepseek-renamed" }),
      });
      assert.equal(renRes.status, 200);
      const oc4 = JSON.parse(await readFile(cfgPath, "utf8"));
      assert.equal(oc4.provider.cortex.models["deepseek-v4.1-flash-1214"], undefined);
      assert.deepEqual(oc4.provider.cortex.models["deepseek-renamed"].limit, {
        context: 524288,
        output: 32768,
      });

      // Delete route -> deleted from provider.cortex.models
      const delRes = await fetch(`${gw.url}/admin/api/routes/deepseek-renamed`, {
        method: "DELETE",
        headers: h,
      });
      assert.equal(delRes.status, 200);
      const oc5 = JSON.parse(await readFile(cfgPath, "utf8"));
      assert.equal(oc5.provider.cortex.models["deepseek-renamed"], undefined);
    } finally {
      await gw.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
