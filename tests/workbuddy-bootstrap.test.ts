import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const fs = require("node:fs/promises"),
  os = require("node:os"),
  path = require("node:path");
const {
  prepareBootstrap,
  validReady,
  readOnlyLoginProfile,
} = require("../packages/backend-adapters/workbuddy-bootstrap-helper.cjs");
test("native bootstrap is never read without explicit authorization", () => {
  let reads = 0;
  assert.throws(
    () =>
      prepareBootstrap({
        authorized: false,
        native: {
          loggerGet() {
            reads++;
          },
        },
        material: {},
        config: "/unused",
        owner: process.getuid?.() ?? 0,
      }),
    /consent_required/,
  );
  assert.equal(reads, 0);
});
test("official bootstrap uses fields policy and existing read-only keyblob; no secret leaves through errors", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wb-bootstrap-fixture-"));
  const secret = Buffer.alloc(32, 17),
    user = Buffer.alloc(32, 18);
  let option: any,
    reads = 0,
    disposed = false;
  try {
    await fs.writeFile(path.join(dir, "keyblob"), "fixture", { mode: 0o600 });
    const material: any = {
      G: () => ({
        symmetric: {
          status: "available",
          value: { keyId: "fixture", key: secret },
        },
        developerPublicKey: { status: "available", value: { id: "public" } },
      }),
      k: (d: string) => path.join(d, "keyblob"),
      A: (o: any) => (
        (option = o),
        { status: "available", value: { keyId: "fixture-user", key: user } }
      ),
      w: (b: any) => {
        b.symmetricKey.key.fill(0);
        b.userKey?.key.fill(0);
        disposed = true;
      },
    };
    const b = prepareBootstrap({
      authorized: true,
      native: {
        loggerGet() {
          reads++;
          return "PRIVATE_NATIVE_PAYLOAD";
        },
      },
      material,
      config: dir,
      owner: process.getuid?.() ?? 0,
    });
    assert.equal(reads, 1);
    assert.equal(b.policy, "fields");
    assert.equal(option.createIfMissing, false);
    assert.equal(b.symmetricKey.key.length, 32);
    assert.equal(b.userKey.key.length, 32);
    material.w(b);
    assert.equal(disposed, true);
    assert.ok(secret.every((x) => x === 0));
    assert.ok(user.every((x) => x === 0));
    await fs.chmod(path.join(dir, "keyblob"), 0o644);
    assert.throws(
      () =>
        prepareBootstrap({
          authorized: true,
          native: { loggerGet: () => "PRIVATE_NATIVE_PAYLOAD" },
          material,
          config: dir,
          owner: process.getuid?.() ?? 0,
        }),
      (e: any) =>
        e.message === "bootstrap_unavailable" && !e.message.includes("PRIVATE"),
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
test("missing optional keyblob is never created, invalid symmetric material fails closed", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wb-bootstrap-fixture-"));
  let creates = 0;
  try {
    const material: any = {
      G: () => ({
        symmetric: { status: "available", value: { key: Buffer.alloc(32, 7) } },
        developerPublicKey: { status: "available", value: {} },
      }),
      k: (d: string) => path.join(d, "keyblob"),
      A: () => {
        creates++;
        throw Error("unexpected write");
      },
      w: (b: any) => b.symmetricKey.key.fill(0),
    };
    const b = prepareBootstrap({
      authorized: true,
      native: { loggerGet: () => "fixture" },
      material,
      config: dir,
      owner: process.getuid?.() ?? 0,
    });
    assert.equal(creates, 0);
    assert.equal(b.asymmetricUnavailable, "missing-key");
    assert.equal(
      await fs.access(path.join(dir, "keyblob")).then(
        () => true,
        () => false,
      ),
      false,
    );
    material.w(b);
    material.G = () => ({ symmetric: { status: "unavailable" } });
    assert.throws(
      () =>
        prepareBootstrap({
          authorized: true,
          native: { loggerGet: () => "fixture" },
          material,
          config: dir,
          owner: process.getuid?.() ?? 0,
        }),
      /bootstrap_unavailable/,
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
test("runtime readiness is bound to owned PID, random session identity and valid port", () => {
  const expected = {
      pid: 123,
      token: "private-local-nonce",
      sessionId: "cortex-fixture",
    },
    good = { protocolVersion: 1, ...expected, port: 4567 };
  assert.equal(validReady(good, expected), true);
  for (const bad of [
    { pid: 124 },
    { token: "other" },
    { sessionId: "other" },
    { protocolVersion: 2 },
    { port: 0 },
    { port: 65536 },
    { port: 2.5 },
  ])
    assert.equal(validReady({ ...good, ...bad }, expected), false);
});

test("login read-only sandbox protects the official auth directories and keyblob without denying reads", () => {
  const profile = readOnlyLoginProfile(
    "/Users/fixture",
    "/Users/fixture/.workbuddy",
  );
  assert.match(profile, /deny file-write\*/);
  assert.ok(profile.includes("WorkBuddy/Data/Public/auth"));
  assert.ok(profile.includes("CodeBuddyExtension/Data/Public/auth"));
  assert.ok(profile.includes(".workbuddy/keyblob"));
  assert.equal(profile.includes("deny file-read"), false);
});

test("independent host accepts only bounded startup metadata and does not forward Cortex credentials", async () => {
  const { WorkBuddyBootstrapHost } =
    await import("../packages/backend-adapters/workbuddy-bootstrap.ts");
  const { EventEmitter } = await import("node:events");
  const { PassThrough } = await import("node:stream");
  const oldConsent = process.env.CORTEX_WORKBUDDY_BOOTSTRAP_CONSENT,
    oldKey = process.env.GATEWAY_API_KEY;
  process.env.CORTEX_WORKBUDDY_BOOTSTRAP_CONSENT = "1";
  process.env.GATEWAY_API_KEY = "PRIVATE_CORTEX_KEY";
  try {
    for (const invalid of [false, true]) {
      const child: any = new EventEmitter();
      child.pid = 900001;
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.stdin = new PassThrough();
      let stopped = false,
        options: any;
      child.stdin.once("finish", () => {
        stopped = true;
        child.emit("close", 0);
      });
      const host = new WorkBuddyBootstrapHost(
        {
          app: "/Applications/WorkBuddy.app/Contents",
          version: "5.8.3",
          config: "/fixture",
          product: "/fixture/product",
          cli: "/fixture/cli",
        },
        { CODEBUDDY_GATEWAY_PASSWORD: "local-only-fixture-password" },
        "/owned-fixture",
        false,
        {
          spawnProcess: ((file: any, args: any, opts: any) => {
            options = opts;
            return child;
          }) as any,
          kill: ((pid: number) => {
            assert.equal(pid, -900001);
            if (stopped) {
              const e: any = Error();
              e.code = "ESRCH";
              throw e;
            }
            return true;
          }) as any,
        },
      );
      const ready = host.open();
      const value = {
        ready: true,
        pid: 900002,
        port: 12345,
        policy: "fields",
        ...(invalid ? { token: "PRIVATE_UNEXPECTED_TOKEN" } : {}),
      };
      const wire = JSON.stringify(value) + "\n";
      child.stdout.write(wire.slice(0, 12));
      child.stdout.write(wire.slice(12));
      if (invalid)
        await assert.rejects(
          ready,
          (e: any) =>
            e.code === "workbuddy_initialization_failed" &&
            !e.message.includes("PRIVATE"),
        );
      else
        assert.equal(
          (await ready).acpEndpoint,
          "http://127.0.0.1:12345/api/v1/acp",
        );
      assert.equal(options.env.GATEWAY_API_KEY, undefined);
      assert.equal(options.detached, true);
      assert.equal(options.env.CORTEX_WORKBUDDY_RUNTIME_MODE, "model");
      await host.stop();
      assert.equal(stopped, true);
    }
  } finally {
    if (oldConsent === undefined)
      delete process.env.CORTEX_WORKBUDDY_BOOTSTRAP_CONSENT;
    else process.env.CORTEX_WORKBUDDY_BOOTSTRAP_CONSENT = oldConsent;
    if (oldKey === undefined) delete process.env.GATEWAY_API_KEY;
    else process.env.GATEWAY_API_KEY = oldKey;
  }
});

test("independent host requires authorization before spawning anything", async () => {
  const { WorkBuddyBootstrapHost } =
    await import("../packages/backend-adapters/workbuddy-bootstrap.ts");
  const old = process.env.CORTEX_WORKBUDDY_BOOTSTRAP_CONSENT;
  delete process.env.CORTEX_WORKBUDDY_BOOTSTRAP_CONSENT;
  let spawned = false;
  try {
    assert.throws(
      () =>
        new WorkBuddyBootstrapHost(
          {
            app: "/unused",
            version: "5.8.3",
            config: "/unused",
            product: "/unused",
            cli: "/unused",
          },
          {},
          "/unused",
          false,
          {
            spawnProcess: (() => {
              spawned = true;
              throw Error();
            }) as any,
          },
        ),
    );
    assert.equal(spawned, false);
  } finally {
    if (old !== undefined) process.env.CORTEX_WORKBUDDY_BOOTSTRAP_CONSENT = old;
  }
});
