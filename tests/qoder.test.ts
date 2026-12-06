import test from "node:test";
import assert from "node:assert/strict";
import {
  QoderAdapter,
  qoderUsage,
} from "../packages/backend-adapters/qoder.ts";
import {
  qoderCatalog,
  QoderClient,
} from "../packages/backend-adapters/qoder-client.ts";
import { qoderCreditQuota, QuotaService } from "../packages/core/quota.ts";

function fixture() {
  const launches: any[] = [];
  const client = {
    models: async () => [
      { id: "fixture", inputModalities: ["text", "image"] },
      { id: "other", inputModalities: ["text"] },
    ],
    modelLimits: () => null,
    async openSession(model: string) {
      const session = {
        model,
        closed: false,
        prompts: [] as any[],
        native: false,
        fail: false,
        pending: false,
        async close() {
          this.closed = true;
        },
        async usageInfo() {
          return null;
        },
        initialization: {},
        async run(
          content: any[],
          onEvent: (message: any) => void,
          signal?: AbortSignal,
        ) {
          this.prompts.push(content);
          if (this.pending)
            return new Promise((_resolve, reject) =>
              signal!.addEventListener("abort", () => reject(signal!.reason), {
                once: true,
              }),
            );
          if (this.native)
            onEvent({
              type: "assistant",
              message: { content: [{ type: "tool_use", name: "Bash" }] },
            });
          onEvent({
            type: "assistant",
            message: {
              content: [],
              usage: { input_tokens: 0, output_tokens: 0 },
            },
          });
          onEvent({
            type: "stream_event",
            event: {
              delta: { type: "thinking_delta", thinking: "public summary" },
            },
          });
          onEvent({
            type: "stream_event",
            event: { delta: { type: "text_delta", text: "answer" } },
          });
          const usage = {
            input_tokens: 100 + this.prompts.length,
            output_tokens: 12,
            cache_read_input_tokens: 80,
            cache_creation_input_tokens: 0,
          };
          onEvent({
            type: "stream_event",
            event: { type: "message_delta", usage },
          });
          const result = {
            type: "result",
            subtype: this.fail ? "error" : "success",
            usage,
            total_credits: this.prompts.length * 0.5,
          };
          onEvent(result);
          return result;
        },
      };
      launches.push(session);
      return session;
    },
  };
  return { launches, client, adapter: new QoderAdapter(client) };
}
test("Qoder reads final counters without adding cached input twice or fabricating cache writes", () => {
  assert.equal(qoderUsage({ input_tokens: 0, output_tokens: 0 }), null);
  assert.equal(qoderUsage({ input_tokens: 3 }), null);
  assert.deepEqual(
    qoderUsage({
      input_tokens: 3651,
      output_tokens: 48,
      cache_read_input_tokens: 3520,
      cache_creation_input_tokens: 0,
    }),
    {
      inputTokens: 3651,
      outputTokens: 48,
      totalTokens: 3699,
      cachedInputTokens: 3520,
      source: "qoder-client",
    },
  );
});
test("Qoder keeps the same conversation and sends only new history; usage is per turn", async () => {
  const f = fixture();
  const h: any[] = [{ role: "user", content: "old input" }];
  const measured: any[] = [];
  try {
    const first = await f.adapter.complete("fixture", h, undefined, {
      execution: { sessionId: "owner-a-session" },
    });
    h.push(
      { role: "assistant", content: first.content },
      { role: "user", content: "new input" },
    );
    const next = await f.adapter.complete("fixture", h, undefined, {
      execution: { sessionId: "owner-a-session" },
      onUsage: (u: any) => measured.push(u),
    });
    assert.equal(f.launches.length, 1);
    assert.equal(f.launches[0].prompts.length, 2);
    assert.ok(!f.launches[0].prompts[1][0].text.includes("old input"));
    assert.equal(next.content, "answer");
    assert.equal(next.reasoning, "public summary");
    assert.equal(next.usage?.inputTokens, 102);
    assert.equal(next.usage?.cachedInputTokens, 80);
    assert.ok(measured.every((u) => u.inputTokens === 102));
  } finally {
    await f.adapter.dispose();
  }
});
for (const variation of [
  "owner",
  "model",
  "history",
  "workload",
  "anonymous",
  "protocol",
])
  test("Qoder does not share a session across " + variation, async () => {
    const f = fixture();
    const h: any[] = [{ role: "user", content: "old input" }];
    try {
      const a = await f.adapter.complete(
        "fixture",
        h,
        undefined,
        variation === "anonymous" ? {} : { execution: { sessionId: "a" } },
      );
      h.push(
        { role: "assistant", content: a.content },
        { role: "user", content: "next" },
      );
      if (variation === "history") h[0].content = "edited history";
      await f.adapter.complete(
        variation === "model" ? "other" : "fixture",
        h,
        undefined,
        variation === "anonymous"
          ? {}
          : {
              execution: {
                sessionId: variation === "owner" ? "b" : "a",
                kind: variation === "workload" ? "title" : "normal",
              },
              ...(variation === "protocol"
                ? { responseProtocol: { prefixInstruction: "different tools" } }
                : {}),
            },
      );
      assert.equal(f.launches.length, 2);
    } finally {
      await f.adapter.dispose();
    }
  });
test("Qoder cancellation closes only the owned session and never replays the prompt", async () => {
  const f = fixture();
  const a = new AbortController();
  const session = await f.client.openSession("fixture");
  session.pending = true;
  const custom = new QoderAdapter({
    ...f.client,
    openSession: async () => session,
  });
  const running = custom.complete(
    "fixture",
    [{ role: "user", content: "pending" }],
    a.signal,
  );
  await new Promise((resolve) => setTimeout(resolve, 10));
  a.abort(new Error("cancel fixture"));
  await assert.rejects(running, /cancel fixture/);
  assert.equal(session.prompts.length, 1);
  assert.equal(session.closed, true);
  await custom.dispose();
});
test("Qoder blocks unexpected native tools and disposes the poisoned conversation", async () => {
  const f = fixture();
  const session = await f.client.openSession("fixture");
  session.native = true;
  const adapter = new QoderAdapter({
    ...f.client,
    openSession: async () => session,
  });
  await assert.rejects(
    adapter.complete("fixture", [{ role: "user", content: "test" }]),
    (e: any) => e.reason === "qoder_native_tool_blocked",
  );
  assert.equal(session.closed, true);
  assert.equal(session.prompts.length, 1);
  await adapter.dispose();
});
test("Qoder refuses unsupported parameters and absent models before inference", async () => {
  const f = fixture();
  try {
    for (const [model, options, code] of [
      ["missing", {}, "model_unavailable"],
      ["fixture", { effort: "high" }, "unsupported_parameter"],
      ["fixture", { media: [{}] }, "unsupported_media"],
    ] as const)
      await assert.rejects(
        f.adapter.complete(model, [], undefined, options),
        (e: any) => e.code === code,
      );
    assert.equal(f.launches.length, 0);
  } finally {
    await f.adapter.dispose();
  }
});
test("Qoder catalog respects the default window and leaves unknown output limits unclaimed", () => {
  const catalog = qoderCatalog([
    {
      modelId: "g",
      isEnabled: true,
      isVl: true,
      defaultContextWindow: 200000,
      maxInputTokens: 1000000,
    },
    { modelId: "off", isEnabled: false },
  ]);
  assert.equal(catalog.length, 1);
  assert.equal(catalog[0].limits.limit.context, 200000);
  assert.equal(catalog[0].limits.limit.output, 0);
  assert.deepEqual(catalog[0].inputModalities, ["text", "image"]);
});
test("Qoder model and quota inspection opens no prompt and always closes its runtime", async () => {
  let opened = 0,
    closed = 0,
    inference = 0;
  const client = new QoderClient(async () => ({
    initialization: { models: [{ modelId: "auto" }] },
    close: async () => {
      closed++;
    },
    run: async () => {
      inference++;
    },
    usageInfo: async () => ({ userQuota: { total: 300, remaining: 299 } }),
    ...(opened++, {}),
  }));
  await Promise.all([client.models(), client.usageInfo()]);
  assert.equal(opened, 1);
  assert.equal(closed, 1);
  assert.equal(inference, 0);
});
test("Qoder quota shows separate official buckets, preserves unknowns, and excludes identity", async () => {
  const q = qoderCreditQuota({
    userId: "PRIVATE",
    userType: "personal_professional_trial",
    expiresAt: 1797481615656,
    userQuota: { total: 300, used: 1, remaining: 299, percentage: 1 },
    addOnQuota: { total: 100, used: 0, remaining: 100, detailUrl: "PRIVATE" },
  });
  assert.equal(q.groups.length, 2);
  assert.equal(q.groups[0].credits?.availablePoints, 299);
  assert.equal(q.groups[1].credits?.availablePoints, 100);
  assert.equal(q.groups[0].credits?.source, "qoder");
  assert.ok(q.groups[0].credits?.planExpiresAt);
  assert.equal(q.groups[1].credits?.planExpiresAt, undefined);
  assert.ok(!JSON.stringify(q).includes("PRIVATE"));
  assert.deepEqual(qoderCreditQuota({ session: { total_credits: 123 } }), {
    groups: [],
  });
  const report = await new QuotaService({
    "qoder-client": async () => q,
  }).report();
  assert.equal(
    report.backends.find((b) => b.backend === "qoder-client")?.status,
    "available",
  );
});

test("Qoder permits more than two independent simultaneous conversations", async () => {
  const f = fixture();
  try {
    const results = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        f.adapter.complete(
          "fixture",
          [{ role: "user", content: "parallel " + i }],
          undefined,
          { execution: { sessionId: "parallel-" + i } },
        ),
      ),
    );
    assert.equal(results.length, 5);
    assert.equal(f.launches.length, 5);
    assert.ok(results.every((r) => r.content === "answer"));
  } finally {
    await f.adapter.dispose();
  }
});
