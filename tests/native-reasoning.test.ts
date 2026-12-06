import test from "node:test";
import assert from "node:assert/strict";
const load = async () =>
  (
    await import(
      new URL(
        "../integrations/opencode-v1/local-gateway-native-reasoning.mjs",
        import.meta.url,
      ).href
    )
  ).default;
const flush = () => new Promise((r) => setTimeout(r, 0));
const info = (id = "msg_fixture") => ({
  id,
  sessionID: "ses_fixture",
  role: "assistant",
  providerID: "local-gateway",
  time: { created: 1 },
});
async function setup(patch?: (value: any) => Promise<any>) {
  const calls: any[] = [];
  const plugin = await (
    await load()
  )({
    directory: "/owned/fixture",
    client: {
      _client: {
        patch: async (v: any) => {
          calls.push({ method: "PATCH", ...v });
          return patch?.(v) ?? { data: v.body };
        },
        delete: async (v: any) => {
          calls.push({ method: "DELETE", ...v });
          return { data: true };
        },
      },
    },
  });
  const send = (type: string, properties: any) =>
    plugin.event({ event: { type, properties } });
  return { plugin, calls, send };
}
test("native pending marker is empty, assistant-scoped and removed on the first real output", async () => {
  const { plugin, calls, send } = await setup();
  try {
    await send("message.updated", { info: { ...info(), providerID: "other" } });
    await send("message.updated", { info: { ...info(), role: "user" } });
    await flush();
    assert.equal(calls.length, 0);
    await send("message.updated", { info: info() });
    await flush();
    const part = calls[0].body;
    assert.equal(part.type, "reasoning");
    assert.equal(part.text, "");
    assert.equal(part.time.end, undefined);
    assert.ok(part.metadata.localGatewayPending);
    await send("message.part.updated", { part });
    await flush();
    assert.equal(calls.length, 1);
    await send("message.part.delta", {
      messageID: info().id,
      partID: "prt_real",
      field: "text",
      delta: "Real summary",
    });
    await flush();
    assert.equal(calls[1].method, "DELETE");
    assert.equal(calls[1].path.partID, part.id);
    await send("message.updated", { info: info() });
    await flush();
    assert.equal(calls.length, 2, "must not recreate after output");
  } finally {
    await plugin.dispose();
  }
});
test("completion, abort and failed requests remove native pending state", async () => {
  for (const end of [
    {
      type: "message.updated",
      properties: { info: { ...info(), time: { created: 1, completed: 2 } } },
    },
    {
      type: "session.status",
      properties: { sessionID: "ses_fixture", status: { type: "idle" } },
    },
    { type: "session.error", properties: { sessionID: "ses_fixture" } },
  ]) {
    const { plugin, calls, send } = await setup();
    try {
      await send("message.updated", { info: info() });
      await flush();
      await send(end.type, end.properties);
      await flush();
      assert.equal(calls.filter((c) => c.method === "DELETE").length, 1);
    } finally {
      await plugin.dispose();
    }
  }
});
test("late insertion is removed after cancellation and UI transport failure is isolated", async () => {
  let release: any;
  const gate = new Promise((r) => (release = r));
  const { plugin, calls, send } = await setup(() => gate);
  await send("message.updated", { info: info() });
  await flush();
  await send("session.idle", { sessionID: "ses_fixture" });
  await flush();
  assert.equal(calls.length, 1);
  release({ data: true });
  await flush();
  assert.equal(calls[1].method, "DELETE");
  await plugin.dispose();
  const failed = await setup(async () => {
    throw new Error("UI unavailable");
  });
  await failed.send("message.updated", { info: info() });
  await flush();
  await failed.plugin.dispose();
});
test("stale empty activity parts never become model history; real summaries stay unchanged", async () => {
  const { plugin, calls } = await setup();
  const stale = {
    id: "prt_stale",
    messageID: "msg_old",
    sessionID: "ses_fixture",
    type: "reasoning",
    text: "",
    metadata: { localGatewayPending: "local-ai-gateway/native-pending/v1" },
  };
  const real = { ...stale, id: "prt_real", text: "Actual upstream summary" },
    user = { type: "text", text: "Original input" };
  const output = { messages: [{ parts: [stale, real, user] }] };
  await plugin["experimental.chat.messages.transform"]({}, output);
  await flush();
  assert.deepEqual(output.messages[0].parts, [real, user]);
  assert.equal(calls[0].method, "DELETE");
  assert.equal(calls[0].path.partID, stale.id);
  await plugin.dispose();
});
