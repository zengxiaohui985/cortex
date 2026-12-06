import test from "node:test";
import assert from "node:assert/strict";

const load = async () =>
  (
    await import(
      new URL(
        "../integrations/opencode-v1/aether-workloads.ts",
        import.meta.url,
      ).href
    )
  ).default;
const input = (agent = "build") => ({
  model: { providerID: "local-gateway" },
  agent,
  sessionID: "ses_fixture",
  message: { id: "msg_fixture", agent: "build" },
});
const forbidden = (label: string) =>
  new Proxy(
    {},
    {
      get() {
        throw new Error(`Unexpected access: ${label}`);
      },
    },
  );

test("workload plugin exposes only the header hook and does not read its context", async () => {
  const plugin = await (await load())(forbidden("initialization context"));
  assert.deepEqual(Object.keys(plugin), ["chat.headers"]);
});

test("other providers are untouched without reading request metadata or output", async () => {
  const plugin = await (await load())();
  for (const providerID of [
    "openai",
    "opencode",
    "phanthy",
    "local-gateway-other",
    undefined,
  ]) {
    const value = new Proxy(
      { model: { providerID } },
      {
        get(target, property) {
          if (property === "model") return target.model;
          throw new Error(`Unexpected metadata access: ${String(property)}`);
        },
      },
    );
    await plugin["chat.headers"](value, forbidden("other provider output"));
  }
});

test("only exact execution agent names produce title, summary or compaction metadata", async () => {
  const plugin = await (await load())();
  for (const agent of ["title", "summary", "compaction"]) {
    const output = { headers: {} as Record<string, string> };
    await plugin["chat.headers"](input(agent), output);
    assert.equal(output.headers["x-gateway-workload"], agent);
    assert.equal(output.headers["x-gateway-client-session-id"], "ses_fixture");
    assert.equal(output.headers["x-gateway-client-turn-id"], "msg_fixture");
  }
  for (const agent of [
    "build",
    "plan",
    "explore",
    "Title",
    "TITLE",
    "title ",
    "summary-task",
    "compaction\n",
    "",
    undefined,
    null,
  ]) {
    const output = { headers: {} as Record<string, string> };
    await plugin["chat.headers"]({ ...input(), agent }, output);
    assert.equal(output.headers["x-gateway-workload"], "normal");
  }
});

test("initiating message agent cannot change workload classification", async () => {
  const plugin = await (await load())();
  for (const [agent, messageAgent] of [
    ["title", "build"],
    ["compaction", "plan"],
    ["build", "summary"],
  ]) {
    const value = {
      ...input(agent),
      message: { id: "msg_fixture", agent: messageAgent },
    };
    const output = { headers: {} as Record<string, string> };
    await plugin["chat.headers"](value, output);
    assert.equal(
      output.headers["x-gateway-workload"],
      agent === "build" ? "normal" : agent,
    );
  }
});

test("only bounded opaque ASCII identifiers are forwarded", async () => {
  const plugin = await (await load())();
  for (const id of ["A", "0", "ses_A0_.:/-", "a".repeat(128)]) {
    const output = { headers: {} as Record<string, string> };
    await plugin["chat.headers"](
      { ...input(), sessionID: id, message: { id } },
      output,
    );
    assert.equal(output.headers["x-gateway-client-session-id"], id);
    assert.equal(output.headers["x-gateway-client-turn-id"], id);
  }
  const invalid = [
    "",
    "a".repeat(129),
    "_a",
    "-a",
    "/a",
    ":a",
    ".a",
    "a b",
    "a\n",
    "a\r\n",
    "a\t",
    "a\0",
    "aé",
    "a中",
    "a?",
    "a#",
    123,
    null,
    undefined,
    forbidden("identifier coercion"),
  ];
  for (const id of invalid) {
    const output = {
      headers: {
        "X-Gateway-Client-Session-Id": "stale-session",
        "x-gateway-client-turn-id": "stale-turn",
      } as Record<string, string>,
    };
    await plugin["chat.headers"](
      { ...input(), sessionID: id, message: { id } },
      output,
    );
    assert.deepEqual(output.headers, { "x-gateway-workload": "normal" });
  }
});

test("owned headers are replaced case-insensitively and unrelated headers are preserved", async () => {
  const plugin = await (await load())();
  const headers = {
    "X-Gateway-Workload": "title",
    "x-gateway-workload": "summary",
    "X-Gateway-Client-Session-ID": "stale",
    "X-Gateway-Client-Turn-ID": "stale",
    authorization: "fixture-token",
    "x-gateway-trace-id": "trace_fixture",
    "x-session-affinity": "ses_fixture",
    "x-unrelated": "preserved",
  };
  const output = { headers };
  await plugin["chat.headers"](input(), output);
  assert.strictEqual(output.headers, headers);
  assert.deepEqual(headers, {
    authorization: "fixture-token",
    "x-gateway-trace-id": "trace_fixture",
    "x-session-affinity": "ses_fixture",
    "x-unrelated": "preserved",
    "x-gateway-workload": "normal",
    "x-gateway-client-session-id": "ses_fixture",
    "x-gateway-client-turn-id": "msg_fixture",
  });
});

test("the hook reads only provider ID, execution agent, session ID and user message ID", async () => {
  const plugin = await (await load())();
  const allow = (values: Record<string, unknown>, label: string) =>
    new Proxy(values, {
      get(target, property) {
        if (typeof property === "string" && Object.hasOwn(target, property))
          return target[property];
        throw new Error(`Unexpected access: ${label}.${String(property)}`);
      },
      set() {
        throw new Error(`Unexpected mutation: ${label}`);
      },
    });
  const value = allow(
    {
      model: allow({ providerID: "local-gateway" }, "model"),
      agent: "summary",
      sessionID: "ses_fixture",
      message: allow({ id: "msg_fixture" }, "message"),
    },
    "input",
  );
  const headers = { "content-type": "application/json" };
  const output = allow({ headers }, "output");
  await plugin["chat.headers"](value, output);
  assert.deepEqual(headers, {
    "content-type": "application/json",
    "x-gateway-workload": "summary",
    "x-gateway-client-session-id": "ses_fixture",
    "x-gateway-client-turn-id": "msg_fixture",
  });
});

test("missing messages and invalid IDs do not retain stale owned identifiers", async () => {
  const plugin = await (await load())();
  const output = {
    headers: {
      "x-gateway-client-session-id": "stale",
      "x-gateway-client-turn-id": "stale",
    } as Record<string, string>,
  };
  await plugin["chat.headers"](
    { model: { providerID: "local-gateway" }, agent: "build" },
    output,
  );
  assert.deepEqual(output.headers, { "x-gateway-workload": "normal" });
});
