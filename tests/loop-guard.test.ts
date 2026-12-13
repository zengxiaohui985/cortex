import test from "node:test";
import assert from "node:assert/strict";
import { RequestStore } from "../packages/core/store.ts";
import {
  CORTEX_HOP_HEADER,
  GATEWAY_INSTANCE_ID,
  buildOutboundHopHeader,
  hasSelfHop,
  isSelfGatewayUrl,
  resolveExcludedAdapters,
} from "../packages/core/loop-guard.ts";
import { RoutingPool, type DecisionCandidateTrace } from "../packages/core/routing-pool.ts";
import { KeyRegistry } from "../packages/core/key-registry.ts";
import { InferenceKeys } from "../packages/core/keys.ts";

test("resolveExcludedAdapters dynamically matches current and future client adapters", () => {
  const registered = [
    "trae-client",
    "workbuddy-client",
    "codex-client",
    "phanthywork-client",
    "minimax-client",
    "openai:deepseek",
    "future-ide-client",
  ];

  // Explicit key clientId
  assert.deepEqual(
    [...resolveExcludedAdapters({ clientId: "trae", registeredAdapters: registered })],
    ["trae-client"],
  );
  assert.deepEqual(
    [...resolveExcludedAdapters({ clientId: "future-ide", registeredAdapters: registered })],
    ["future-ide-client"],
  );
  // External client not registered as upstream -> excludes nothing
  assert.deepEqual(
    [...resolveExcludedAdapters({ clientId: "opencode", registeredAdapters: registered })],
    [],
  );

  // User-Agent detection (including aliases)
  assert.deepEqual(
    [...resolveExcludedAdapters({ userAgent: "codex-cli/0.9.1", registeredAdapters: registered })],
    ["codex-client"],
  );
  assert.deepEqual(
    [...resolveExcludedAdapters({ userAgent: "Aether/2.1.0 Electron/31", registeredAdapters: registered })],
    ["phanthywork-client"],
  );
  assert.deepEqual(
    [...resolveExcludedAdapters({ userAgent: "mcode/1.0", registeredAdapters: registered })],
    ["minimax-client"],
  );
  // Generic User-Agent -> excludes nothing
  assert.deepEqual(
    [...resolveExcludedAdapters({ userAgent: "OpenAI/JS 4.80.0", registeredAdapters: registered })],
    [],
  );

  // Union of clientId + User-Agent
  const union = resolveExcludedAdapters({
    clientId: "trae",
    userAgent: "WorkBuddy/1.4",
    registeredAdapters: registered,
  });
  assert.ok(union.has("trae-client"));
  assert.ok(union.has("workbuddy-client"));
});

test("RoutingPool skips excluded caller adapters and never falls back to self-loop", () => {
  const pool = new RoutingPool();
  const route = {
    enabled: true,
    adapter: "trae-client",
    model: "GLM-5.3-Flash",
    fallbackEnabled: true,
    routingStrategy: "smart",
    stages: [
      { adapter: "trae-client", model: "GLM-5.3-Flash" },
      { adapter: "qoder-client", model: "GLM-5.3-Flash" },
    ],
  };

  const trace: { candidates: DecisionCandidateTrace[]; stickyHit: boolean } = {
    candidates: [],
    stickyHit: false,
  };
  const selected = pool.selectCandidates(
    "GLM-5.3-Flash",
    route,
    { excludedAdapters: new Set(["trae-client"]) },
    trace,
  );
  assert.equal(selected.length, 1);
  assert.equal(selected[0].adapter, "qoder-client");
  assert.equal(trace.candidates[0].status, "skipped");
  assert.equal(trace.candidates[0].reason, "excluded_caller");
  assert.equal(trace.candidates[1].status, "selected");

  // Single-stage or all-excluded pool returns empty (blocks self-loop)
  const fixedOnlyTrae = {
    enabled: true,
    adapter: "trae-client",
    model: "GLM-5.3-Flash",
    fallbackEnabled: false,
  };
  const blockedFixed = pool.selectCandidates(
    "GLM-5.3-Flash",
    fixedOnlyTrae,
    { excludedAdapters: new Set(["trae-client"]) },
    trace,
  );
  assert.equal(blockedFixed.length, 0);
  assert.equal(trace.candidates[0].reason, "excluded_caller");

  const blockedAll = pool.selectCandidates(
    "GLM-5.3-Flash",
    route,
    { excludedAdapters: new Set(["trae-client", "qoder-client"]) },
    trace,
  );
  assert.equal(blockedAll.length, 0);
});

test("KeyRegistry persists clientId and migrates legacy inference_keys table", () => {
  const store = new RequestStore(":memory:");
  const db = store.db;
  // Simulate legacy DB without client_id column
  db.exec(`CREATE TABLE inference_keys (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, note TEXT NOT NULL DEFAULT '',
    verifier TEXT UNIQUE, preview TEXT NOT NULL, status TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL
  )`);

  const primary = new InferenceKeys("sk-primary-test-key");
  const registry = new KeyRegistry(primary, db);

  const created = registry.create({
    name: "TRAE 本机",
    clientId: "trae",
    note: "TRAE 专用",
  });
  assert.equal(created.clientId, "trae");

  const auth = registry.authenticate(`Bearer ${created.key}`);
  assert.ok(auth);
  assert.equal(auth.clientId, "trae");

  // Update to any future client id without hardcoded allowlist
  const updated = registry.update(created.id, {
    revision: created.revision,
    clientId: "future-agent-x",
  });
  assert.equal(updated.clientId, "future-agent-x");

  const authAfter = registry.authenticate(`Bearer ${created.key}`);
  assert.equal(authAfter?.clientId, "future-agent-x");
});

test("hasSelfHop and isSelfGatewayUrl detect proxy loops and self-pointing Base URLs", () => {
  const hop = buildOutboundHopHeader();
  assert.equal(hasSelfHop({ [CORTEX_HOP_HEADER]: hop }), true);
  assert.equal(hasSelfHop({ [CORTEX_HOP_HEADER]: `other,${GATEWAY_INSTANCE_ID}` }), true);
  assert.equal(hasSelfHop({ [CORTEX_HOP_HEADER]: "other-instance" }), false);
  assert.equal(hasSelfHop({}), false);

  assert.equal(isSelfGatewayUrl("http://127.0.0.1:18870/v1", 18870), true);
  assert.equal(isSelfGatewayUrl("http://localhost:18870/v1", 18870), true);
  assert.equal(isSelfGatewayUrl("http://[::1]:18870/v1", 18870), true);
  assert.equal(isSelfGatewayUrl("http://127.0.0.1:11434/v1", 18870), false);
  assert.equal(isSelfGatewayUrl("https://api.deepseek.com/v1", 18870), false);
});

test("KeyRegistry.create supports pasting custom keys and rejects invalid or duplicate keys", () => {
  const store = new RequestStore(":memory:");
  const primary = new InferenceKeys("sk-primary-test-key-0123456789abcdef");
  const registry = new KeyRegistry(primary, store.db);

  const custom = "sk-cortex-shared-lan-key-0123456789abcdef";
  const created = registry.create({ name: "跨设备复用", key: `  ${custom}  ` });
  assert.equal(created.key, custom);
  assert.ok(registry.authenticate(`Bearer ${custom}`));

  // Duplicate custom key rejected
  assert.throws(
    () => registry.create({ name: "重复", key: custom }),
    (e: any) => e.code === "key_conflict",
  );
  // Duplicate of primary key rejected
  assert.throws(
    () => registry.create({ name: "主密钥重复", key: "sk-primary-test-key-0123456789abcdef" }),
    (e: any) => e.code === "key_conflict",
  );
  // Too short or whitespace rejected
  assert.throws(
    () => registry.create({ name: "太短", key: "short-key" }),
    (e: any) => e.code === "invalid_request",
  );
  assert.throws(
    () => registry.create({ name: "含空格", key: "sk-cortex-has space-0123456789abcdef" }),
    (e: any) => e.code === "invalid_request",
  );
  store.close();
});
