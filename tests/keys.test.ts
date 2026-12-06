import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, stat, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { InferenceKeys } from "../packages/core/keys.ts";
import { createGateway } from "../apps/gateway/main.ts";

test("key rotation is atomic, preserves unrelated env values and revokes the old key", async () => {
  const root = await mkdtemp(join(tmpdir(), "gateway-key-test-")),
    path = join(root, ".env"),
    original = "old-test-key-".repeat(4);
  try {
    await writeFile(
      path,
      "GATEWAY_CONFIG=config.local.json\nGATEWAY_API_KEY=" +
        original +
        "\nGATEWAY_ADMIN_KEY=test-admin-preserved\n",
      { mode: 0o600 },
    );
    const keys = new InferenceKeys(original, path),
      owner = keys.owner();
    assert.ok(!JSON.stringify(keys.metadata()).includes(original));
    await keys.rotate(1);
    const current = keys.reveal();
    assert.match(current, /^[a-f0-9]{64}$/);
    assert.equal(keys.matches("Bearer " + original), false);
    assert.equal(keys.matches("Bearer " + current), true);
    assert.notEqual(keys.owner(), owner);
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    const content = await readFile(path, "utf8");
    assert.ok(content.includes("GATEWAY_ADMIN_KEY=test-admin-preserved"));
    assert.ok(content.includes("GATEWAY_API_KEY=" + current));
    assert.ok(!content.includes(original));
    await assert.rejects(keys.rotate(1), (e: any) => e.code === "key_conflict");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
test("failed key persistence leaves the in-memory key unchanged", async () => {
  const root = await mkdtemp(join(tmpdir(), "gateway-key-fail-")),
    path = join(root, ".env"),
    old = "test-old-key-".repeat(4);
  try {
    await writeFile(path, "GATEWAY_API_KEY=a\nGATEWAY_API_KEY=b\n");
    const keys = new InferenceKeys(old, path);
    await assert.rejects(
      keys.rotate(1),
      (e: any) => e.code === "invalid_config",
    );
    assert.equal(keys.matches("Bearer " + old), true);
    assert.equal(keys.revision, 1);
    assert.equal(
      await readFile(path, "utf8"),
      "GATEWAY_API_KEY=a\nGATEWAY_API_KEY=b\n",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
test("local key management requires explicit actions and does not change browser management authentication", async () => {
  const key = "client-test-".repeat(4),
    admin = "admin-test-".repeat(4),
    server = createGateway(
      {
        port: 18870,
        aliases: {
          public: {
            enabled: true,
            adapter: "codex-client",
            model: "fake",
            effort: "low",
          },
        },
      },
      key,
      {
        adminKey: admin,
        adapters: {
          "codex-client": {
            async complete() {
              return { content: "OK" };
            },
          },
        },
      },
    );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = "http://127.0.0.1:" + (server.address() as any).port;
  try {
    const html = await (await fetch(base + "/admin")).text(),
      session = html.match(/const adminSession = "([a-f0-9]{64})"/)![1],
      headers = {
        "x-gateway-admin-session": session,
        "content-type": "application/json",
        origin: base,
      };
    assert.equal(
      (
        await fetch(base + "/admin/api/key", {
          headers: { authorization: "Bearer " + key },
        })
      ).status,
      401,
    );
    const info = await (
      await fetch(base + "/admin/api/key", { headers })
    ).json();
    assert.equal(info.key, undefined);
    assert.ok(!JSON.stringify(info).includes(key));
    assert.equal(
      (
        await fetch(base + "/admin/api/key/reveal", {
          method: "POST",
          headers,
          body: "{}",
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await fetch(base + "/admin/api/key/rotate", {
          method: "POST",
          headers,
          body: JSON.stringify({ confirm: false, revision: 1 }),
        })
      ).status,
      400,
    );
    const reveal = await (
      await fetch(base + "/admin/api/key/reveal", {
        method: "POST",
        headers,
        body: JSON.stringify({ reveal: true }),
      })
    ).json();
    assert.equal(reveal.key, key);
    assert.equal(
      (
        await fetch(base + "/admin/api/key/rotate", {
          method: "POST",
          headers: { ...headers, origin: "https://foreign.invalid" },
          body: JSON.stringify({ confirm: true, revision: 1 }),
        })
      ).status,
      403,
    );
    const rotation = await fetch(base + "/admin/api/key/rotate", {
      method: "POST",
      headers,
      body: JSON.stringify({ confirm: true, revision: 1 }),
    });
    assert.equal(rotation.status, 200);
    assert.equal((await rotation.json()).key, undefined);
    const changed = await (
      await fetch(base + "/admin/api/key/reveal", {
        method: "POST",
        headers,
        body: JSON.stringify({ reveal: true }),
      })
    ).json();
    assert.notEqual(changed.key, key);
    assert.equal(
      (
        await fetch(base + "/v1/models", {
          headers: { authorization: "Bearer " + key },
        })
      ).status,
      401,
    );
    assert.equal(
      (
        await fetch(base + "/v1/models", {
          headers: { authorization: "Bearer " + changed.key },
        })
      ).status,
      200,
    );
    assert.equal(
      (await fetch(base + "/admin/api/config", { headers })).status,
      200,
    );
    assert.equal(
      (
        await fetch(base + "/admin/api/config", {
          headers: { authorization: "Bearer " + admin },
        })
      ).status,
      200,
    );
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});
test("request effort overrides the mapping default", async () => {
  const seen: string[] = [];
  const key = "effort-test-".repeat(4),
    server = createGateway(
      {
        port: 18870,
        aliases: {
          public: {
            enabled: true,
            adapter: "codex-client",
            model: "fake",
            effort: "low",
          },
        },
      },
      key,
      {
        adapters: {
          "codex-client": {
            async complete(_m: any, _msg: any, _s: any, options: any) {
              seen.push(options.effort);
              return { content: "OK" };
            },
          },
        },
      },
    );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = "http://127.0.0.1:" + (server.address() as any).port;
  try {
    for (const extra of [{}, { reasoning_effort: "high" }]) {
      const r = await fetch(base + "/v1/chat/completions", {
        method: "POST",
        headers: {
          authorization: "Bearer " + key,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: "public",
          messages: [{ role: "user", content: "test" }],
          ...extra,
        }),
      });
      assert.equal(r.status, 200);
    }
    assert.deepEqual(seen, ["low", "high"]);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});
