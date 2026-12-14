import test from "node:test";
import assert from "node:assert/strict";
import { ConfigStore, resolvePrivacyPolicy } from "../packages/core/config.ts";
import { RequestStore } from "../packages/core/store.ts";
import { handleAdminApi } from "../apps/gateway/admin-api.ts";
import {
  body as readBody,
  json as sendJson,
  sameKey,
} from "../apps/gateway/http-utils.ts";

function makeRequest(
  method: string,
  path: string,
  payload?: any,
  headers: Record<string, string> = {},
) {
  const chunks =
    payload === undefined ? [] : [Buffer.from(JSON.stringify(payload), "utf8")];
  return {
    method,
    url: path,
    headers: {
      host: "127.0.0.1",
      "x-gateway-admin-session": "admin-session",
      ...headers,
    },
    socket: { remoteAddress: "127.0.0.1" },
    async *iterator() {
      for (const chunk of chunks) yield chunk;
    },
  } as any;
}

function makeResponse() {
  const response: any = {
    status: 0,
    payload: undefined,
    writeHead(status: number) {
      response.status = status;
    },
    end(text?: string) {
      response.payload = text ? JSON.parse(text) : undefined;
    },
  };
  return response;
}

function adminDeps(configs: ConfigStore, store: RequestStore) {
  return {
    server: { address: () => ({ port: 8787, address: "127.0.0.1" }) },
    configuration: { port: 8787 },
    options: {},
    projectRoot: ".",
    adminSession: "admin-session",
    configs,
    store,
    scheduler: { active: 0, queue: [], snapshot: () => ({}) },
    concurrency: null,
    requestBudgetMs: 0,
    readiness: {},
    quotas: {},
    checkins: {},
    routingPool: {},
    inferenceKeys: {},
    keyRegistry: {},
    getVerification: async () => ({}),
    configSnapshot: () => configs.snapshot(),
    serializeProviders: () => [],
    syncProviderAdapters() {},
    upsertEnvVar: async () => {},
    loadCatalogSnapshot: async () => ({}),
    loopback: () => true,
    sameKey,
    json: sendJson,
    body: readBody,
  } as any;
}

async function call(
  method: string,
  path: string,
  payload: any,
  configs: ConfigStore,
  store: RequestStore,
  headers?: Record<string, string>,
) {
  const response = makeResponse();
  await handleAdminApi(
    makeRequest(method, path, payload, headers),
    response,
    new URL(path, "http://127.0.0.1"),
    adminDeps(configs, store),
  );
  return response;
}

function newConfig(extra: any = {}) {
  return new ConfigStore({ port: 8787, aliases: {}, ...extra } as any);
}

test("GET /admin/api/privacy migrates the legacy privacyMasking switch", async () => {
  const configs = newConfig({ privacyMasking: true });
  const store = new RequestStore(":memory:");
  try {
    const response = await call(
      "GET",
      "/admin/api/privacy",
      undefined,
      configs,
      store,
    );
    assert.equal(response.status, 200);
    assert.deepEqual(response.payload.privacy, {
      enabled: true,
      preset: "custom",
      rules: ["api_key", "secret", "email", "phone"],
      customKeywords: [],
      whitelist: [],
    });
    assert.equal(response.payload.revision, 1);
    assert.equal(response.payload.legacy, true);
    assert.equal(response.payload.engine.supported, true);
    assert.deepEqual(response.payload.stats, {
      today: { requests: 0, hits: 0, blocked: 0, byRule: {} },
      week: { requests: 0, hits: 0, blocked: 0, byRule: {} },
    });
  } finally {
    store.close();
  }
});

test("PUT /admin/api/privacy validates policy, honours revision and rejects key imports", async () => {
  const configs = newConfig();
  const store = new RequestStore(":memory:");
  try {
    const saved = await call(
      "PUT",
      "/admin/api/privacy",
      {
        privacy: { enabled: true, preset: "standard", rules: [] },
        revision: 1,
      },
      configs,
      store,
    );
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.payload, {
      privacy: {
        enabled: true,
        preset: "standard",
        rules: ["api_key", "secret", "email", "phone", "id"],
        customKeywords: [],
        whitelist: [],
      },
      revision: 2,
    });
    assert.equal(resolvePrivacyPolicy(configs.value).enabled, true);

    const stale = await call(
      "PUT",
      "/admin/api/privacy",
      {
        privacy: { enabled: false, preset: "basic", rules: [] },
        revision: 1,
      },
      configs,
      store,
    );
    assert.equal(stale.status, 409);
    assert.equal(stale.payload.error.code, "config_conflict");
    assert.equal(configs.revision, 2);

    const keyImport = await call(
      "PUT",
      "/admin/api/privacy",
      {
        privacy: {
          enabled: true,
          preset: "custom",
          rules: ["api_key"],
          keyring: { "1": "A".repeat(88) },
        },
        revision: 2,
      },
      configs,
      store,
    );
    assert.equal(keyImport.status, 400);
    assert.equal(keyImport.payload.error.code, "privacy_key_import_forbidden");
    assert.equal(configs.revision, 2);

    const invalid = await call(
      "PUT",
      "/admin/api/privacy",
      {
        privacy: { enabled: true, preset: "custom", rules: [] },
        revision: 2,
      },
      configs,
      store,
    );
    assert.equal(invalid.status, 400);
    assert.equal(invalid.payload.error.code, "invalid_privacy_policy");
  } finally {
    store.close();
  }
});

test("PUT /admin/api/privacy requires an explicit revision and rejects local storage injection", async () => {
  const configs = newConfig();
  const store = new RequestStore(":memory:");
  try {
    const missing = await call(
      "PUT",
      "/admin/api/privacy",
      { privacy: { enabled: true, preset: "basic", rules: [] } },
      configs,
      store,
    );
    assert.equal(missing.status, 400);
    assert.equal(missing.payload.error.code, "invalid_revision");
    assert.equal(configs.revision, 1);

    const injectPath = await call(
      "PUT",
      "/admin/api/privacy",
      {
        privacy: {
          enabled: true,
          preset: "basic",
          rules: [],
          keyStorePath: "/tmp/attacker-keys.json",
        },
        revision: 1,
      },
      configs,
      store,
    );
    assert.equal(injectPath.status, 400);
    assert.equal(
      injectPath.payload.error.code,
      "privacy_key_import_forbidden",
    );
    assert.equal(configs.revision, 1);

    const legacy = await call(
      "PUT",
      "/admin/api/privacy-masking",
      { enabled: true },
      configs,
      store,
    );
    assert.equal(legacy.status, 400);
    assert.equal(legacy.payload.error.code, "invalid_revision");
    assert.equal(configs.revision, 1);
  } finally {
    store.close();
  }
});

test("saving policy keeps local advanced key store options but never exposes key material", async () => {
  const configs = newConfig({
    privacy: {
      enabled: false,
      preset: "custom",
      rules: ["email"],
      allowFileKeyStore: true,
      keyStorePath: "/tmp/cortex-local-keys.json",
      keyStoreId: "local-operator",
      maxValueBytes: 2048,
    },
  });
  const store = new RequestStore(":memory:");
  try {
    const saved = await call(
      "PUT",
      "/admin/api/privacy",
      {
        privacy: { enabled: true, preset: "standard", rules: [] },
        revision: configs.revision,
      },
      configs,
      store,
    );
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.payload.privacy.rules, [
      "api_key",
      "secret",
      "email",
      "phone",
      "id",
    ]);
    assert.equal(saved.payload.privacy.keyStorePath, undefined);

    const privacy = configs.value.privacy;
    assert.equal(privacy.allowFileKeyStore, true);
    assert.equal(privacy.keyStorePath, "/tmp/cortex-local-keys.json");
    assert.equal(privacy.keyStoreId, "local-operator");
    assert.equal(privacy.maxValueBytes, 2048);
    assert.deepEqual(privacy.rules, [
      "api_key",
      "secret",
      "email",
      "phone",
      "id",
    ]);

    const snapshot = configs.snapshot();
    assert.equal("keyring" in snapshot.config.privacy, false);
    assert.doesNotMatch(JSON.stringify(snapshot.config), /"keyring"/);
  } finally {
    store.close();
  }
});

test("config rejects key material and unsupported advanced privacy settings", () => {
  assert.throws(
    () =>
      newConfig({
        privacy: {
          enabled: false,
          preset: "basic",
          rules: [],
          keyring: { "1": "A".repeat(88) },
        },
      }),
    /invalid_config|privacy/,
  );
  assert.throws(
    () =>
      newConfig({
        privacy: {
          enabled: false,
          preset: "basic",
          rules: [],
          maxValueBytes: 0,
        },
      }),
    /invalid_config|privacy/,
  );
  const standard = newConfig({
    privacy: { enabled: false, preset: "standard", rules: [] },
  });
  assert.deepEqual(standard.value.privacy.rules, [
    "api_key",
    "secret",
    "email",
    "phone",
    "id",
  ]);
});

test("privacy admin API keeps existing authentication boundary", async () => {
  const configs = newConfig();
  const store = new RequestStore(":memory:");
  try {
    const response = await call(
      "GET",
      "/admin/api/privacy",
      undefined,
      configs,
      store,
      { "x-gateway-admin-session": "wrong-session" },
    );
    assert.equal(response.status, 401);
    assert.equal(response.payload.error.code, "admin_unauthorized");
  } finally {
    store.close();
  }
});

test("POST /admin/api/privacy/preview masks and restores with a temporary key only", async () => {
  const configs = newConfig();
  const store = new RequestStore(":memory:");
  const text =
    "mail alice@example.org key sk-test-1234567890abcdefghijklmnop phone 13800138000";
  const payload = {
    privacy: {
      enabled: true,
      preset: "custom",
      rules: ["api_key", "email", "phone"],
    },
    text,
  };
  try {
    const first = await call(
      "POST",
      "/admin/api/privacy/preview",
      payload,
      configs,
      store,
    );
    assert.equal(first.status, 200);
    assert.ok(!first.payload.masked.includes("alice@example.org"));
    assert.ok(
      !first.payload.masked.includes("sk-test-1234567890abcdefghijklmnop"),
    );
    assert.ok(!first.payload.masked.includes("13800138000"));
    assert.ok(first.payload.restored.includes("alice@example.org"));
    assert.ok(first.payload.restored.includes("13800138000"));
    assert.ok(
      first.payload.restored.includes("sk-test-1234567890abcdefghijklmnop"),
    );
    assert.deepEqual(first.payload.counts, {
      api_key: 1,
      email: 1,
      phone: 1,
    });
    assert.equal(first.payload.restore.highRiskRestored, true);
    assert.match(first.payload.restore.note, /自动还原/);
    assert.equal(first.payload.attachmentsBlocked, true);
    assert.equal(configs.revision, 1);

    const second = await call(
      "POST",
      "/admin/api/privacy/preview",
      payload,
      configs,
      store,
    );
    assert.equal(second.status, 200);
    assert.notEqual(second.payload.masked, first.payload.masked);
    assert.ok(second.payload.restored.includes("alice@example.org"));
    assert.ok(
      second.payload.restored.includes("sk-test-1234567890abcdefghijklmnop"),
    );

    const forbidden = await call(
      "POST",
      "/admin/api/privacy/preview",
      {
        privacy: {
          enabled: true,
          preset: "basic",
          rules: [],
          key: "not-allowed",
        },
        text,
      },
      configs,
      store,
    );
    assert.equal(forbidden.status, 400);
    assert.equal(forbidden.payload.error.code, "privacy_key_import_forbidden");
  } finally {
    store.close();
  }
});

test("privacyStats aggregates today and the last seven days from request_shape", () => {
  const store = new RequestStore(":memory:");
  try {
    const now = new Date();
    const yesterday = new Date(now);
    yesterday.setDate(now.getDate() - 1);
    const old = new Date(now);
    old.setDate(now.getDate() - 8);
    const record = (id: string, timestamp: Date, requestShape: any) =>
      store.record({
        id,
        timestamp: timestamp.toISOString(),
        status: "succeeded",
        durationMs: 1,
        requestShape,
      });

    record("today-a", now, {
      privacy_enabled: 1,
      privacy_blocked: 0,
      privacy_ms: 5,
      privacy_hits: 3,
      privacy_email: 2,
      privacy_phone: 1,
    });
    record("today-b", now, {
      privacy_enabled: 1,
      privacy_blocked: 1,
      privacy_ms: 8,
      privacy_hits: 1,
      privacy_api_key: 1,
    });
    record("today-off", now, {
      privacy_enabled: 0,
      privacy_hits: 99,
      privacy_email: 99,
    });
    record("yesterday", yesterday, {
      privacy_enabled: 1,
      privacy_blocked: 0,
      privacy_hits: 2,
      privacy_email: 2,
    });
    record("old", old, {
      privacy_enabled: 1,
      privacy_blocked: 0,
      privacy_hits: 100,
      privacy_email: 100,
    });

    const stats = store.privacyStats();
    assert.deepEqual(stats.today, {
      requests: 2,
      hits: 4,
      blocked: 1,
      byRule: { email: 2, phone: 1, api_key: 1 },
    });
    assert.deepEqual(stats.week, {
      requests: 3,
      hits: 6,
      blocked: 1,
      byRule: { email: 4, phone: 1, api_key: 1 },
    });
  } finally {
    store.close();
  }
});
