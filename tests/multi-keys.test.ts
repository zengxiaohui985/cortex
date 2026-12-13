import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { RequestStore } from "../packages/core/store.ts";
import { InferenceKeys } from "../packages/core/keys.ts";
import { KeyRegistry } from "../packages/core/key-registry.ts";
import { createGateway } from "../apps/gateway/main.ts";
const primary = "owned-legacy-key-".repeat(3);
test("multiple keys persist hashes, support independent lifecycle and keep the existing default key", async () => {
  const root = await mkdtemp(join(tmpdir(), "aether-keys-")),
    path = join(root, "keys.sqlite");
  let store = new RequestStore(path);
  try {
    let registry = new KeyRegistry(new InferenceKeys(primary), store.db);
    const a = registry.create({ name: "Windows", note: "分配给设备 A" }),
      b = registry.create({ name: "Mac" });
    const identity = registry.authenticate("Bearer " + a.key)!;
    assert.ok(identity);
    assert.equal(
      registry.authenticate("Bearer " + primary)?.owner,
      new InferenceKeys(primary).owner(),
    );
    assert.notEqual(
      identity.owner,
      registry.authenticate("Bearer " + b.key)!.owner,
    );
    assert.ok(!JSON.stringify(registry.list()).includes(a.key));
    let changed = registry.update(a.id, {
      revision: a.revision,
      enabled: false,
    });
    assert.equal(registry.authenticate("Bearer " + a.key), null);
    assert.ok(registry.authenticate("Bearer " + b.key));
    assert.throws(
      () => registry.update(a.id, { revision: a.revision, name: "stale" }),
      { code: "key_conflict" },
    );
    changed = registry.update(a.id, {
      revision: changed.revision,
      enabled: true,
      name: "Windows OpenCode",
    });
    const next = await registry.rotate(a.id, {
      confirm: true,
      revision: changed.revision,
    });
    assert.equal(registry.authenticate("Bearer " + a.key), null);
    assert.notEqual(
      identity.owner,
      registry.authenticate("Bearer " + next.key)!.owner,
    );
    assert.equal(registry.reveal(a.id, { reveal: true }).key, next.key);
    assert.equal(registry.reveal(b.id, { reveal: true }).key, b.key);
    assert.equal(registry.list().find((k) => k.id === a.id)?.canReveal, true);
    assert.throws(() => registry.revoke(b.id, { revision: b.revision }), {
      code: "invalid_request",
    });
    registry.revoke(b.id, { revision: b.revision, confirm: true });
    assert.equal(registry.authenticate("Bearer " + b.key), null);
    store.close();
    store = new RequestStore(path);
    registry = new KeyRegistry(new InferenceKeys(primary), store.db);
    assert.ok(registry.authenticate("Bearer " + primary));
    assert.ok(registry.authenticate("Bearer " + next.key));
    assert.equal(registry.authenticate("Bearer " + b.key), null);
    const bytes = await readFile(path);
    assert.ok(!bytes.includes(Buffer.from(a.key)));
    assert.ok(!bytes.includes(Buffer.from(next.key)));
    assert.throws(() => registry.create({ name: "" }), {
      code: "invalid_request",
    });
    assert.throws(() => registry.create({ name: "bad\nname" }), {
      code: "invalid_request",
    });
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});
test("HTTP key administration is local/admin only, inference logs and tool rounds are key-scoped", async () => {
  const store = new RequestStore(),
    admin = "owned-admin-key-".repeat(3),
    registry = new KeyRegistry(new InferenceKeys(primary), store.db);
  const a = registry.create({ name: "Device A" }),
    b = registry.create({ name: "Device B" });
  let calls = 0;
  const server = createGateway(
    {
      port: 18870,
      parameterPolicy: "compatible",
      experimentalToolProtocol: true,
      aliases: {
        public: {
          enabled: true,
          adapter: "codex-client",
          model: "fixture",
          capabilities: { tools: true, reasoning: true },
        },
      },
    },
    primary,
    {
      store,
      adminKey: admin,
      keyRegistry: registry,
      adapters: {
        "codex-client": {
          async complete(_m: any, messages: any[], _s: any, options: any) {
            calls++;
            const instruction = messages.at(-1).content;
            const tag = instruction.match(/<gateway_result_[a-f0-9]+>/)[0];
            const data =
              calls === 1
                ? { text: "", calls: [{ name: "echo", arguments: {} }] }
                : { text: "READY", calls: [] };
            return {
              content: tag + JSON.stringify(data) + tag.replace("<", "</"),
            };
          },
        },
      },
    },
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  const headers = (key: string) => ({
    authorization: "Bearer " + key,
    "content-type": "application/json",
  });
  const post = (key: string, body: any, extra: any = {}) =>
    fetch(base + "/v1/chat/completions", {
      method: "POST",
      headers: { ...headers(key), ...extra },
      body: JSON.stringify({ model: "public", ...body }),
    });
  const tools = [
      {
        type: "function",
        function: {
          name: "echo",
          parameters: {
            type: "object",
            properties: {},
            additionalProperties: false,
          },
        },
      },
    ],
    user = { role: "user", content: "Use echo" };
  try {
    assert.equal(
      (await fetch(base + "/admin/api/keys", { headers: headers(a.key) }))
        .status,
      401,
    );
    const listing = await (
      await fetch(base + "/admin/api/keys", { headers: headers(admin) })
    ).json();
    assert.equal(listing.keys.length, 3);
    assert.ok(!JSON.stringify(listing).includes(a.key));
    const created = await fetch(base + "/admin/api/keys", {
      method: "POST",
      headers: headers(admin),
      body: JSON.stringify({ name: "HTTP allocation" }),
    });
    assert.equal(created.status, 201);
    const fresh = await created.json();
    assert.ok(fresh.key);
    assert.equal(
      (
        await fetch(base + `/admin/api/keys/${fresh.id}/revoke`, {
          method: "POST",
          headers: { ...headers(admin), origin: "https://foreign.invalid" },
          body: JSON.stringify({ confirm: true, revision: fresh.revision }),
        })
      ).status,
      403,
    );
    const trace = randomUUID();
    const first = await post(
      a.key,
      { messages: [user], tools },
      { "x-gateway-trace-id": trace },
    );
    assert.equal(first.status, 200);
    const message = (await first.json()).choices[0].message;
    const history = [
      user,
      message,
      {
        role: "tool",
        tool_call_id: message.tool_calls[0].id,
        content: "fixture result",
      },
    ];
    const foreign = await post(b.key, { messages: history, tools });
    assert.equal(foreign.status, 409);
    assert.equal(calls, 1);
    assert.equal(
      (await fetch(base + "/v1/progress/" + trace, { headers: headers(b.key) }))
        .status,
      404,
    );
    assert.equal(
      (await fetch(base + "/v1/progress/" + trace, { headers: headers(a.key) }))
        .status,
      200,
    );
    const ok = await post(a.key, { messages: history, tools });
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).choices[0].message.content, "READY");
    const entries = store.recent();
    assert.equal(entries.filter((r) => r.key_id === a.id).length, 2);
    assert.equal(entries.find((r) => r.key_id === b.id)!.key_name, "Device B");
    const metadata = JSON.stringify(entries);
    assert.ok(!metadata.includes(a.key));
    assert.ok(!metadata.includes("fixture result"));
    const usage = registry.list().find((r) => r.id === a.id)!;
    assert.equal(usage.requestCount, 2);
    assert.ok(usage.lastUsedAt);
    const revoked = await fetch(base + `/admin/api/keys/${fresh.id}/revoke`, {
      method: "POST",
      headers: headers(admin),
      body: JSON.stringify({ confirm: true, revision: fresh.revision }),
    });
    assert.equal(revoked.status, 200);
    assert.equal(
      (await fetch(base + "/v1/models", { headers: headers(fresh.key) }))
        .status,
      401,
    );
    assert.equal(
      (await fetch(base + "/v1/models", { headers: headers(primary) })).status,
      200,
    );
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    store.close();
  }
});
test("default key lifecycle stays independent and revocation survives restart", async () => {
  const store = new RequestStore(),
    base = new InferenceKeys(primary);
  let keys = new KeyRegistry(base, store.db);
  try {
    const child = keys.create({ name: "Independent client" });
    let current = keys.list().find((k) => k.isDefault)!;
    current = keys.update("default", {
      revision: current.revision,
      enabled: false,
    });
    assert.equal(keys.authenticate("Bearer " + primary), null);
    assert.ok(keys.authenticate("Bearer " + child.key));
    const rotated = await keys.rotate("default", {
      confirm: true,
      revision: current.revision,
    });
    assert.equal(rotated.status, "disabled");
    assert.equal(keys.authenticate("Bearer " + rotated.key), null);
    assert.ok(keys.authenticate("Bearer " + child.key));
    current = keys.update("default", {
      revision: rotated.revision,
      enabled: true,
    });
    assert.ok(keys.authenticate("Bearer " + rotated.key));
    assert.equal(keys.authenticate("Bearer " + primary), null);
    keys.revoke("default", { confirm: true, revision: current.revision });
    keys = new KeyRegistry(new InferenceKeys(rotated.key), store.db);
    assert.equal(keys.authenticate("Bearer " + rotated.key), null);
    assert.ok(keys.authenticate("Bearer " + child.key));
  } finally {
    store.close();
  }
});
