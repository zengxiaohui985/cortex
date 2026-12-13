import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clearKeyringCache,
  keyringForPolicyAsync,
  loadKeyringViaWorker,
  PrivacyKeyring,
} from "../packages/privacy/keyring.ts";
import {
  createMemoryKeyStore,
  createRestrictedFileKeyStore,
} from "../packages/privacy/system-keys.ts";
import {
  PrivacyEngineError,
  resolvePolicy,
} from "../packages/privacy/index.ts";

test("worker-backed load stays off the event loop, shares one load and caches only the keyring", async () => {
  const root = await mkdtemp(join(tmpdir(), "privacy-async-"));
  const path = join(root, "keys.json");
  const id = "worker-user";
  const store = createRestrictedFileKeyStore(path);
  const previous = process.env.CORTEX_PRIVACY_TEST_SECRET;
  process.env.CORTEX_PRIVACY_TEST_SECRET = "synthetic-only-secret";
  let timerFired = false;
  const timer = setTimeout(() => {
    timerFired = true;
  }, 20);
  try {
    const [first, second] = await Promise.all([
      loadKeyringViaWorker(store, id, {
        filePath: path,
        delayMs: 250,
        testMeta: true,
      }),
      loadKeyringViaWorker(store, id, {
        filePath: path,
        delayMs: 250,
        testMeta: true,
      }),
    ]);
    clearTimeout(timer);

    assert.equal(first.keyring, second.keyring);
    assert.deepEqual(second.keyring.serialize(), first.keyring.serialize());
    assert.equal(timerFired, true, "main-thread timer must fire during load");
    assert.ok(first.meta, "expected worker diagnostics");
    assert.deepEqual(first.meta.execArgv, []);
    assert.deepEqual(first.meta.argv, []);
    assert.ok(
      !first.meta.envKeys.includes("CORTEX_PRIVACY_TEST_SECRET"),
      "sensitive environment must not be forwarded to the worker",
    );

    const started = Date.now();
    const cached = await loadKeyringViaWorker(store, id, {
      filePath: path,
      delayMs: 250,
    });
    assert.equal(cached.keyring, first.keyring);
    assert.equal(cached.meta, undefined);
    assert.ok(
      Date.now() - started < 200,
      "a cached keyring must not spawn another worker",
    );
  } finally {
    clearTimeout(timer);
    if (previous === undefined) {
      delete process.env.CORTEX_PRIVACY_TEST_SECRET;
    } else {
      process.env.CORTEX_PRIVACY_TEST_SECRET = previous;
    }
    clearKeyringCache();
    await rm(root, { recursive: true, force: true });
  }
});

test("worker failures fail closed, clear pending state and can be retried explicitly", async () => {
  const root = await mkdtemp(join(tmpdir(), "privacy-async-fail-"));
  const path = join(root, "keys.json");
  const id = "worker-fail";
  const store = createRestrictedFileKeyStore(path);
  try {
    await chmod(root, 0o777);
    await assert.rejects(
      () => loadKeyringViaWorker(store, id, { filePath: path, delayMs: 10 }),
      (error: unknown) => error instanceof PrivacyEngineError,
    );
    assert.equal(existsSync(path), false);

    await chmod(root, 0o755);
    const recovered = await loadKeyringViaWorker(store, id, {
      filePath: path,
      delayMs: 10,
    });
    assert.ok(recovered.keyring.key(1));
    assert.equal(recovered.keyring.activeVersion, 1);
    assert.equal(existsSync(path), true);
    assert.equal(existsSync(`${path}.marker`), true);
  } finally {
    clearKeyringCache();
    await rm(root, { recursive: true, force: true });
  }
});

test("injected policies, synthetic stores and explicit files bypass the worker", async () => {
  const direct = PrivacyKeyring.generate(1);
  const injectedPolicy = resolvePolicy({
    privacy: {
      enabled: true,
      preset: "custom",
      rules: ["email"],
      keyring: direct,
    },
  });
  assert.equal(await keyringForPolicyAsync(injectedPolicy), direct);

  const memory = createMemoryKeyStore();
  const memoryPolicy = resolvePolicy({
    privacy: {
      enabled: true,
      preset: "custom",
      rules: ["email"],
      keyStoreId: "memory-user",
    },
  });
  const memoryKeyring = await keyringForPolicyAsync(memoryPolicy, {
    store: memory,
  });
  assert.ok(memoryKeyring.key(1));

  const root = await mkdtemp(join(tmpdir(), "privacy-async-file-"));
  const path = join(root, "keys.json");
  try {
    const filePolicy = resolvePolicy({
      privacy: {
        enabled: true,
        preset: "custom",
        rules: ["email"],
        allowFileKeyStore: true,
        keyStorePath: path,
        keyStoreId: "file-user",
      },
    });
    const fileKeyring = await keyringForPolicyAsync(filePolicy);
    assert.ok(fileKeyring.key(1));
    assert.equal(existsSync(path), true);

    const workerPath = join(root, "worker.json");
    const forcedPolicy = resolvePolicy({
      privacy: {
        enabled: true,
        preset: "custom",
        rules: ["email"],
        keyStoreId: "forced-worker",
      },
    });
    const forced = await keyringForPolicyAsync(forcedPolicy, {
      workerTest: { filePath: workerPath, delayMs: 10 },
    });
    assert.ok(forced.key(1));
    assert.equal(existsSync(workerPath), true);
  } finally {
    clearKeyringCache();
    await rm(root, { recursive: true, force: true });
  }
});
