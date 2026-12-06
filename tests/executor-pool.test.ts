import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createGateway } from "../apps/gateway/main.ts";
import { RequestStore } from "../packages/core/store.ts";
const key = "owned-executor-pool-fixture-key";
async function harness(
  limit: number,
  work: (post: any, store: RequestStore) => Promise<void>,
  adapter: any,
) {
  const store = new RequestStore();
  const server = createGateway(
    {
      port: 18870,
      maxConcurrency: limit,
      experimentalToolProtocol: true,
      aliases: {
        owned: {
          enabled: true,
          adapter: "codex-client",
          model: "owned-fixture",
          capabilities: { tools: true },
        },
      },
    },
    key,
    { store, adapters: { "codex-client": adapter } },
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const post = (kind = "normal", session = "ses_owned", extra: any = {}) =>
    fetch(
      `http://127.0.0.1:${(server.address() as any).port}/v1/chat/completions`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${key}`,
          "content-type": "application/json",
          "x-gateway-workload": kind,
          "x-session-id": session,
        },
        body: JSON.stringify({
          model: "owned",
          messages: [{ role: "user", content: "owned fixture" }],
          ...extra,
        }),
      },
    );
  try {
    await work(post, store);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
  }
}
test("four same-backend requests use four global permits and distinct executor IDs without sharing native session state", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let entered!: () => void;
  const allEntered = new Promise<void>((resolve) => (entered = resolve));
  let calls = 0;
  await harness(
    4,
    async (post, store) => {
      const pending = Array.from({ length: 4 }, () => post());
      await allEntered;
      assert.equal(calls, 4);
      release();
      const responses = await Promise.all(pending);
      for (const response of responses) {
        assert.equal(response.status, 200);
        await response.text();
      }
      const rows = store.recent();
      assert.equal(new Set(rows.map((row) => row.executor_id)).size, 4);
      assert.equal(new Set(rows.map((row) => row.task_id)).size, 1);
      assert.ok(
        rows.every(
          (row) =>
            row.workload === "normal" &&
            !JSON.stringify(row).includes("ses_owned"),
        ),
      );
    },
    {
      async complete() {
        calls++;
        if (calls === 4) entered();
        await gate;
        return { content: "READY", usage: null };
      },
    },
  );
});
test("completed requests release their model executor permits", async () => {
  let calls = 0;
  await harness(
    1,
    async (post, store) => {
      const first = await post("normal", "ses_a");
      await first.text();
      const second = await post("normal", "ses_b");
      assert.equal(second.status, 200);
      await second.text();
      assert.equal(calls, 2);
      assert.equal(
        new Set(store.recent().map((row) => row.executor_id)).size,
        2,
      );
      assert.equal(new Set(store.recent().map((row) => row.task_id)).size, 2);
    },
    {
      async complete() {
        calls++;
        return { content: "READY", usage: null };
      },
    },
  );
});

test("a pending client-tool round releases its executor while another task runs, then resumes on a new executor", async () => {
  const user = {
    role: "user",
    content: "Call owned_probe with marker OWNED_TOOL, then report the result.",
  };
  const tools = [
    {
      type: "function",
      function: {
        name: "owned_probe",
        parameters: {
          type: "object",
          properties: { marker: { type: "string" } },
          required: ["marker"],
          additionalProperties: false,
        },
      },
    },
  ];
  await harness(
    1,
    async (post, store) => {
      const first = await post("normal", "ses_a", {
        messages: [user],
        tools,
        tool_choice: "required",
      });
      assert.equal(first.status, 200);
      const result = await first.json();
      const assistant = result.choices[0].message;
      const call = assistant.tool_calls[0];
      assert.equal(call.function.name, "owned_probe");
      assert.equal(
        store.db.prepare("SELECT COUNT(*) n FROM tool_rounds").get()!.n,
        1,
      );
      const other = await post("normal", "ses_b");
      assert.equal(other.status, 200);
      await other.text();
      const final = await post("normal", "ses_a", {
        tools,
        tool_choice: "none",
        messages: [
          user,
          assistant,
          { role: "tool", tool_call_id: call.id, content: "OWNED_TOOL_RESULT" },
        ],
      });
      assert.equal(final.status, 200);
      assert.equal(
        (await final.json()).choices[0].message.content,
        "TOOL_FINISHED",
      );
      const rows = store.recent();
      assert.equal(new Set(rows.map((row) => row.executor_id)).size, 3);
      assert.equal(new Set(rows.map((row) => row.task_id)).size, 2);
    },
    {
      async complete(
        _m: string,
        messages: any[],
        _s: AbortSignal,
        options: any,
      ) {
        if (!options.responseProtocol)
          return {
            content: messages.some((message) => message.role === "tool")
              ? "TOOL_FINISHED"
              : "READY",
            usage: null,
          };
        const protocol = options.responseProtocol;
        if (messages.some((message) => message.role === "tool"))
          return {
            content:
              protocol.textOpen +
              "TOOL_FINISHED" +
              protocol.textOpen.replace("<", "</"),
            usage: null,
          };
        return {
          content:
            protocol.resultOpen +
            JSON.stringify({
              text: "",
              calls: [
                { name: "owned_probe", arguments: { marker: "OWNED_TOOL" } },
              ],
            }) +
            protocol.resultOpen.replace("<", "</"),
          usage: null,
        };
      },
    },
  );
});
