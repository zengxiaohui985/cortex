import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import {
  chmod,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  createMacKeychainStore,
  createMemoryKeyStore,
  createRestrictedFileKeyStore,
  createSystemKeyStore,
  createWindowsDpapiStore,
  KEYRING_MARKER_INITIALIZING,
  KEYRING_MARKER_READY,
  type CommandRunner,
  type KeyStoreAdapter,
} from "../packages/privacy/system-keys.ts";
import {
  createFileKeyring,
  keyringForPolicy,
  openKeyringFromStore,
  openKeyringFromStoreAsync,
  PrivacyKeyring,
  resetKeyringForPolicy,
} from "../packages/privacy/keyring.ts";
import {
  PrivacyConfigError,
  PrivacyEngineError,
  resolvePolicy,
} from "../packages/privacy/index.ts";
import {
  commandMetadata,
  commandReset,
  commandRevoke,
  commandRotate,
} from "../scripts/privacy-keys.ts";

function policyWith(extra: Record<string, unknown>) {
  return resolvePolicy({
    privacy: {
      enabled: true,
      preset: "custom",
      rules: ["email"],
      ...extra,
    },
  });
}

test("system store selection fails closed when no native secret store exists", () => {
  assert.throws(
    () => createSystemKeyStore({ platform: "linux" }),
    (error: unknown) =>
      error instanceof PrivacyEngineError &&
      error.code === "privacy_engine_unavailable",
  );
});

test("restricted file store is private, uses an independent marker and blocks on key loss", async () => {
  const root = await mkdtemp(join(tmpdir(), "privacy-storage-"));
  const path = join(root, "keys.json");
  try {
    const first = openKeyringFromStore(
      createRestrictedFileKeyStore(path),
      "reader-one",
    );
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    assert.equal((await stat(`${path}.marker`)).mode & 0o777, 0o600);
    assert.equal(
      (await readFile(`${path}.marker`, "utf8")).trim(),
      KEYRING_MARKER_READY,
    );

    const reader = createRestrictedFileKeyStore(path);
    const second = openKeyringFromStore(reader, "reader-two");
    assert.deepEqual(second.serialize(), first.serialize());

    await rm(path);
    assert.equal(existsSync(path), false);
    assert.equal(existsSync(`${path}.marker`), true);
    assert.throws(
      () =>
        openKeyringFromStore(
          createRestrictedFileKeyStore(path),
          "reader-three",
        ),
      (error: unknown) => error instanceof PrivacyEngineError,
    );
    assert.equal(existsSync(path), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a ready marker without key material blocks instead of regenerating", () => {
  const store = createMemoryKeyStore({
    markers: { "user-a": KEYRING_MARKER_READY },
  });
  assert.throws(
    () => openKeyringFromStore(store, "user-a"),
    PrivacyEngineError,
  );
  assert.equal(store.read("user-a"), null);
});

test("a crashed initialisation that already wrote the key recovers without changing it", () => {
  const original = PrivacyKeyring.generate(1);
  const store = createMemoryKeyStore({
    keys: { "user-a": JSON.stringify(original.serialize()) },
    markers: { "user-a": KEYRING_MARKER_INITIALIZING },
  });
  const loaded = openKeyringFromStore(store, "user-a");
  assert.deepEqual(loaded.serialize(), original.serialize());
  assert.equal(store.marker("user-a"), KEYRING_MARKER_READY);
});

test("first generation is claimed atomically so concurrent processes cannot create two keys", () => {
  const store = createMemoryKeyStore();
  assert.equal(store.claimMarker("user-a", KEYRING_MARKER_INITIALIZING), true);
  assert.equal(store.claimMarker("user-a", KEYRING_MARKER_INITIALIZING), false);
  assert.equal(store.marker("user-a"), KEYRING_MARKER_INITIALIZING);
});

test("keyringForPolicy uses the injected persistent store and reset is explicit", () => {
  const store = createMemoryKeyStore();
  const policy = policyWith({ keyStoreId: "user-a" });
  const first = keyringForPolicy(policy, { store });
  const stored = store.read("user-a");
  assert.ok(stored);
  assert.equal(JSON.parse(stored).active, 1);
  assert.equal(store.marker("user-a"), KEYRING_MARKER_READY);

  const originalKey = first.key(1)!.toString("base64");
  const reset = resetKeyringForPolicy(policy, { store });
  assert.notEqual(reset.key(1)!.toString("base64"), originalKey);
  assert.equal(store.marker("user-a"), KEYRING_MARKER_READY);
  assert.notEqual(JSON.parse(store.read("user-a")!).keys["1"], originalKey);
});

test("file key storage is only used when explicitly opted in", async () => {
  const root = await mkdtemp(join(tmpdir(), "privacy-storage-opt-"));
  const path = join(root, "keys.json");
  try {
    const opted = policyWith({
      allowFileKeyStore: true,
      keyStorePath: path,
      keyStoreId: "file-user",
    });
    const stored = keyringForPolicy(opted);
    assert.equal(existsSync(path), true);
    assert.equal(existsSync(`${path}.marker`), true);

    const reloaded = openKeyringFromStore(
      createRestrictedFileKeyStore(path),
      "file-user-second",
    );
    assert.deepEqual(reloaded.serialize(), stored.serialize());
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("createFileKeyring keeps the existing synchronous file format", async () => {
  const root = await mkdtemp(join(tmpdir(), "privacy-storage-file-"));
  const path = join(root, "keys.json");
  try {
    const first = createFileKeyring(path);
    const raw = await readFile(path, "utf8");
    assert.ok(raw.includes('"schema":1'));
    const second = createFileKeyring(path);
    assert.deepEqual(second.serialize(), first.serialize());
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("macOS keychain helper never exposes secrets in argv", async () => {
  const root = await mkdtemp(join(tmpdir(), "privacy-mac-"));
  const calls: { args: string[]; stdin: string }[] = [];
  const runner: CommandRunner = (_command, args, stdin) => {
    calls.push({ args, stdin });
    if (args[1] === "read") return { status: 3, stdout: "", stderr: "" };
    if (args[1] === "claim") return { status: 0, stdout: "", stderr: "" };
    if (args[1] === "write") return { status: 0, stdout: "", stderr: "" };
    if (args[1] === "delete") return { status: 0, stdout: "", stderr: "" };
    return { status: 1, stdout: "", stderr: "unknown" };
  };
  try {
    const store = createMacKeychainStore({
      runner,
      helperDir: root,
      swiftCommand: "/usr/bin/swift-fake",
    });
    const secret = JSON.stringify(PrivacyKeyring.generate(1).serialize());
    assert.equal(
      store.claimMarker("user-a", KEYRING_MARKER_INITIALIZING),
      true,
    );
    store.write("user-a", secret);

    const writeCall = calls.find(
      (call) => call.args[1] === "write" && call.stdin === secret,
    );
    assert.ok(writeCall, "expected the key value to arrive through stdin");
    const claimCall = calls.find((call) => call.args[1] === "claim");
    assert.ok(claimCall);
    assert.ok(claimCall.stdin.includes(KEYRING_MARKER_INITIALIZING));
    for (const call of calls) {
      assert.ok(!call.args.includes(secret));
      assert.ok(!call.args.some((arg) => arg.includes(secret)));
      assert.ok(
        !call.args.some((arg) => arg.includes(KEYRING_MARKER_INITIALIZING)),
      );
    }
    const helper = join(root, "keychain-helper.swift");
    assert.equal((await stat(helper)).mode & 0o777, 0o600);
    assert.equal((await stat(root)).mode & 0o777, 0o700);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Windows DPAPI helper receives plaintext only through stdin and stores protected bytes", async () => {
  const root = await mkdtemp(join(tmpdir(), "privacy-dpapi-"));
  const calls: { args: string[]; stdin: string }[] = [];
  const runner: CommandRunner = (_command, _args, stdin) => {
    calls.push({ args: _args, stdin });
    const payload = JSON.parse(stdin) as { op: string; value: string };
    if (payload.op === "protect") {
      return {
        status: 0,
        stdout: Buffer.from(payload.value, "utf8").toString("base64"),
        stderr: "",
      };
    }
    return {
      status: 0,
      stdout: Buffer.from(payload.value, "base64").toString("utf8"),
      stderr: "",
    };
  };
  try {
    const store = createWindowsDpapiStore({
      runner,
      baseDirectory: root,
      powershellCommand: "pwsh-fake",
    });
    const secret = JSON.stringify(PrivacyKeyring.generate(1).serialize());
    assert.equal(
      store.claimMarker("user-a", KEYRING_MARKER_INITIALIZING),
      true,
    );
    store.write("user-a", secret);
    assert.equal(store.read("user-a"), secret);

    const blob = await readFile(join(root, "user-a.blob"), "utf8");
    assert.notEqual(blob, secret);
    assert.ok(!blob.includes('"keys"'));
    assert.ok(
      calls.some(
        (call) =>
          (JSON.parse(call.stdin) as { value?: string }).value === secret,
      ),
    );
    for (const call of calls) {
      assert.ok(!call.args.some((arg) => arg.includes(secret)));
      assert.ok(!call.args.some((arg) => arg.includes('"keys"')));
    }
    assert.equal((await stat(join(root, "user-a.blob"))).mode & 0o777, 0o600);
    assert.equal((await stat(join(root, "user-a.marker"))).mode & 0o777, 0o600);

    store.updateMarker("user-a", KEYRING_MARKER_READY);
    assert.equal(store.marker("user-a"), KEYRING_MARKER_READY);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an unavailable key store blocks instead of falling back to a random key", () => {
  const base = createMemoryKeyStore();
  const failing: KeyStoreAdapter = {
    ...base,
    read() {
      throw new PrivacyEngineError("simulated key store outage");
    },
  };
  assert.throws(
    () => openKeyringFromStore(failing, "user-a"),
    (error: unknown) => error instanceof PrivacyEngineError,
  );
});

test("existing parent directories are never chmod-ed and writable parents are refused", async () => {
  const root = await mkdtemp(join(tmpdir(), "privacy-storage-parent-"));
  const path = join(root, "keys.json");
  try {
    await chmod(root, 0o777);
    assert.throws(
      () => createFileKeyring(path),
      (error: unknown) => error instanceof PrivacyEngineError,
    );
    assert.equal((await stat(root)).mode & 0o777, 0o777);
    assert.equal(existsSync(path), false);

    await chmod(root, 0o755);
    const loaded = createFileKeyring(path);
    assert.ok(loaded.versions.length >= 1);
    assert.equal((await stat(root)).mode & 0o777, 0o755);
    assert.equal((await stat(path)).mode & 0o777, 0o600);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("existing key files are tightened to 0600 before being read", async () => {
  const root = await mkdtemp(join(tmpdir(), "privacy-storage-tighten-"));
  const path = join(root, "keys.json");
  try {
    const first = createFileKeyring(path);
    await chmod(path, 0o644);
    const reloaded = openKeyringFromStore(
      createRestrictedFileKeyStore(path),
      "tighten-reader",
    );
    assert.deepEqual(reloaded.serialize(), first.serialize());
    assert.equal((await stat(path)).mode & 0o777, 0o600);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("macOS helper defaults to an absolute swift path and rewrites tampered helpers", async () => {
  const root = await mkdtemp(join(tmpdir(), "privacy-mac-hardened-"));
  const commands: string[] = [];
  const runner: CommandRunner = (command, _args, _stdin) => {
    commands.push(command);
    return { status: 0, stdout: "", stderr: "" };
  };
  try {
    const helperPath = join(root, "keychain-helper.swift");
    await writeFile(helperPath, "tampered helper", { mode: 0o600 });
    const store = createMacKeychainStore({ runner, helperDir: root });
    store.write(
      "user-a",
      JSON.stringify(PrivacyKeyring.generate(1).serialize()),
    );
    assert.deepEqual(commands, ["/usr/bin/swift"]);
    const helper = await readFile(helperPath, "utf8");
    assert.ok(helper.includes("SecItemCopyMatching"));
    assert.equal((await stat(helperPath)).mode & 0o777, 0o600);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("relative swift binaries are rejected to prevent PATH injection", async () => {
  assert.throws(
    () => createMacKeychainStore({ swiftCommand: "swift" }),
    (error: unknown) => error instanceof PrivacyEngineError,
  );
});

test("Windows DPAPI fails closed on helper errors and invalid output", async () => {
  const root = await mkdtemp(join(tmpdir(), "privacy-dpapi-strict-"));
  try {
    const failing = createWindowsDpapiStore({
      baseDirectory: root,
      runner: () => ({ status: 1, stdout: "", stderr: "boom" }),
    });
    assert.throws(
      () => failing.write("user-a", "payload"),
      (error: unknown) => error instanceof PrivacyEngineError,
    );

    const empty = createWindowsDpapiStore({
      baseDirectory: root,
      runner: () => ({ status: 0, stdout: "", stderr: "" }),
    });
    assert.throws(
      () => empty.write("user-a", "payload"),
      (error: unknown) => error instanceof PrivacyEngineError,
    );

    const invalid = createWindowsDpapiStore({
      baseDirectory: root,
      runner: () => ({ status: 0, stdout: "not base64 !!", stderr: "" }),
    });
    assert.throws(
      () => invalid.write("user-a", "payload"),
      (error: unknown) => error instanceof PrivacyEngineError,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Windows DPAPI restricts ACLs and blocks when ACL hardening fails", async () => {
  const root = await mkdtemp(join(tmpdir(), "privacy-dpapi-acl-"));
  const aclCalls: string[][] = [];
  const protect: CommandRunner = (_command, _args, stdin) => {
    const payload = JSON.parse(stdin) as { op: string; value: string };
    return {
      status: 0,
      stdout: Buffer.from(payload.value, "utf8").toString("base64"),
      stderr: "",
    };
  };
  const aclRunner: CommandRunner = (_command, args) => {
    aclCalls.push(args);
    return { status: 0, stdout: "", stderr: "" };
  };
  try {
    const store = createWindowsDpapiStore({
      runner: protect,
      aclRunner,
      platform: "win32",
      enforceAcl: true,
      baseDirectory: root,
    });
    store.write("user-a", "payload");
    assert.ok(aclCalls.some((args) => args.includes("/inheritance:r")));
    assert.ok(aclCalls.some((args) => args.some((arg) => arg.endsWith(":F"))));
    assert.ok(
      aclCalls.every(
        (args) =>
          args[0] === join(root, "user-a.blob") ||
          args[0] === join(root, "user-a.marker"),
      ),
    );

    const blockedRoot = await mkdtemp(
      join(tmpdir(), "privacy-dpapi-acl-fail-"),
    );
    try {
      const blocked = createWindowsDpapiStore({
        runner: protect,
        aclRunner: () => ({ status: 5, stdout: "", stderr: "denied" }),
        platform: "win32",
        enforceAcl: true,
        baseDirectory: blockedRoot,
      });
      assert.throws(
        () => blocked.write("user-a", "payload"),
        (error: unknown) => error instanceof PrivacyEngineError,
      );
    } finally {
      await rm(blockedRoot, { recursive: true, force: true });
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("async initialisation waits for another process without blocking the loop", async () => {
  const store = createMemoryKeyStore({
    markers: { "user-a": KEYRING_MARKER_INITIALIZING },
  });
  const original = PrivacyKeyring.generate(1);
  const pending = openKeyringFromStoreAsync(store, "user-a");
  const timer = setTimeout(() => {
    store.write("user-a", JSON.stringify(original.serialize()));
    store.updateMarker("user-a", KEYRING_MARKER_READY);
  }, 30);
  try {
    const loaded = await pending;
    assert.deepEqual(loaded.serialize(), original.serialize());
    assert.equal(store.marker("user-a"), KEYRING_MARKER_READY);
  } finally {
    clearTimeout(timer);
  }
});

test("a failed reset clears the cached keyring and blocks the old key", () => {
  const store = createMemoryKeyStore();
  const policy = policyWith({ keyStoreId: "user-a" });
  const first = keyringForPolicy(policy, { store });
  const originalKey = first.key(1)!.toString("base64");
  const realWrite = store.write.bind(store);
  store.write = () => {
    throw new PrivacyEngineError("simulated reset persistence failure");
  };
  try {
    assert.throws(
      () => resetKeyringForPolicy(policy, { store }),
      (error: unknown) => error instanceof PrivacyEngineError,
    );
  } finally {
    store.write = realWrite;
  }
  assert.throws(
    () => openKeyringFromStore(store, "user-a"),
    (error: unknown) => error instanceof PrivacyEngineError,
  );
  store.remove("user-a");
  const after = openKeyringFromStore(store, "user-a");
  assert.notEqual(after.key(1)!.toString("base64"), originalKey);
});

test("offline key CLI never prints key material and requires confirmation", async () => {
  const root = await mkdtemp(join(tmpdir(), "privacy-cli-"));
  const path = join(root, "keys.json");
  const id = resolve(path);
  try {
    const store = createRestrictedFileKeyStore(path);
    const meta = commandMetadata(store, id);
    assert.equal(meta.store, "restricted-file");
    assert.equal(meta.active, 1);
    assert.deepEqual(meta.versions, [1]);
    assert.equal(meta.keyBytes, 64);

    const raw = JSON.parse(await readFile(path, "utf8")) as {
      keys: Record<string, string>;
    };
    const serializedKeys = Object.values(raw.keys);
    const metadataOutput = JSON.stringify(meta);
    assert.ok(!metadataOutput.includes('"keys"'));
    for (const encoded of serializedKeys) {
      assert.ok(!metadataOutput.includes(encoded));
    }

    assert.throws(
      () => commandRotate(store, id),
      (error: unknown) => error instanceof PrivacyConfigError,
    );
    const rotated = commandRotate(store, id, "rotate");
    assert.equal(rotated.active, 2);
    assert.deepEqual(rotated.versions, [1, 2]);

    assert.throws(
      () => commandRevoke(store, id, 1),
      (error: unknown) => error instanceof PrivacyConfigError,
    );
    const revoked = commandRevoke(store, id, 1, "revoke");
    assert.deepEqual(revoked.versions, [2]);

    assert.throws(
      () => commandReset(store, id),
      (error: unknown) => error instanceof PrivacyConfigError,
    );
    const reset = commandReset(store, id, "reset");
    assert.deepEqual(reset.versions, [1]);

    const finalRaw = JSON.parse(await readFile(path, "utf8")) as {
      keys: Record<string, string>;
    };
    const finalOutput = JSON.stringify([meta, rotated, revoked, reset]);
    for (const encoded of Object.values(finalRaw.keys)) {
      assert.ok(!finalOutput.includes(encoded));
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
