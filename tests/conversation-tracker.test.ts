import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { ConversationTracker } from "../packages/core/conversation-tracker.ts";
import { createGateway } from "../apps/gateway/main.ts";
import { RequestStore } from "../packages/core/store.ts";

test("ConversationTracker chains multi-turn history and ignores dynamic system prompts", () => {
  const tracker = new ConversationTracker();
  const owner = "key_a";

  // Turn 1
  const m1 = [
    { role: "system", content: "time=10:00, files=[a.ts]" },
    { role: "user", content: "帮我写个登录接口" },
  ];
  const s1 = tracker.resolve(owner, m1);
  tracker.record(owner, m1, { content: "好的，这是登录接口代码..." }, s1);

  // Turn 2 with mutated system prompt
  const m2 = [
    { role: "system", content: "time=10:02, files=[a.ts, b.ts]" },
    { role: "user", content: "帮我写个登录接口" },
    { role: "assistant", content: "好的，这是登录接口代码..." },
    { role: "user", content: "加上验证码校验" },
  ];
  const s2 = tracker.resolve(owner, m2);
  assert.equal(s2, s1);
  tracker.record(owner, m2, { content: "已加上验证码校验。" }, s2);

  // Turn 3
  const m3 = [
    { role: "system", content: "time=10:05" },
    ...m2.slice(1),
    { role: "assistant", content: "已加上验证码校验。" },
    { role: "user", content: "补上单测" },
  ];
  assert.equal(tracker.resolve(owner, m3), s1);

  // Regenerate Turn 2 (resending m2) still hits s1
  assert.equal(tracker.resolve(owner, m2), s1);
});

test("ConversationTracker prevents collision between parallel windows with identical opening prompt", () => {
  const tracker = new ConversationTracker();
  const owner = "key_a";

  const m1 = [{ role: "user", content: "你好" }];
  const winA = tracker.resolve(owner, m1);
  tracker.record(owner, m1, { content: "你好！有什么可以帮你？" }, winA);

  // Brand new Window B starts with exact same prompt "你好"
  const winB = tracker.resolve(owner, [{ role: "user", content: "你好" }]);
  assert.notEqual(winB, winA);
});

test("ConversationTracker preserves session across tool-call loops and resets on /compact", () => {
  const tracker = new ConversationTracker();
  const owner = "key_a";

  const tc = [
    {
      id: "call_1",
      type: "function",
      function: { name: "read_file", arguments: '{"path":"a.ts"}' },
    },
  ];
  const m1 = [{ role: "user", content: "检查 a.ts" }];
  const s1 = tracker.resolve(owner, m1);
  tracker.record(owner, m1, { content: "", toolCalls: tc }, s1);

  // Tool result continuation
  const m2 = [
    { role: "user", content: "检查 a.ts" },
    { role: "assistant", content: null, tool_calls: tc },
    { role: "tool", tool_call_id: "call_1", content: "export const x = 1;" },
  ];
  assert.equal(tracker.resolve(owner, m2), s1);
  tracker.record(owner, m2, { content: "文件没问题。" }, s1);

  // /compact rewrites history -> fresh session
  const compacted = [
    { role: "user", content: "[Summary of previous conversation] 继续优化" },
  ];
  assert.notEqual(tracker.resolve(owner, compacted), s1);
});

test("ConversationTracker isolates conversations across different API key owners", () => {
  const tracker = new ConversationTracker();
  const m1 = [{ role: "user", content: "hello" }];
  const sA = tracker.resolve("owner_a", m1);
  tracker.record("owner_a", m1, { content: "hi" }, sA);

  const m2 = [
    { role: "user", content: "hello" },
    { role: "assistant", content: "hi" },
    { role: "user", content: "next" },
  ];
  assert.equal(tracker.resolve("owner_a", m2), sA);
  assert.notEqual(tracker.resolve("owner_b", m2), sA);
});

test("End-to-end RoutingPool soft-budget stickiness works with ZERO client plugins or session headers", async () => {
  const key = "owned-prefix-chain-test-key-0000";
  const store = new RequestStore();
  let todayUsedPoints = 100;
  const calls: { adapter: string; sessionId?: string }[] = [];

  const mockAdapter = (name: string) => ({
    async complete(
      _model: string,
      messages: any[],
      _signal: AbortSignal,
      options: any,
    ) {
      calls.push({ adapter: name, sessionId: options.execution?.sessionId });
      const lastUser = [...messages].reverse().find((m) => m.role === "user");
      return {
        content: `[${name}] reply to: ${lastUser?.content ?? ""}`,
        reasoning: "",
        usage: null,
      };
    },
  });

  const server = createGateway(
    {
      port: 18870,
      aliases: {
        "DeepSeek-V4-Pro": {
          enabled: true,
          adapter: "phanthy-client",
          model: "ds-v4",
          fallbackEnabled: true,
          stages: [
            {
              adapter: "phanthy-client",
              model: "ds-v4",
              budgetType: "daily_credits",
              budgetValue: 300,
            },
            {
              adapter: "workbuddy-client",
              model: "ds-v4",
              budgetType: "none",
            },
          ],
        },
      },
    },
    key,
    {
      store,
      adapters: {
        "phanthy-client": mockAdapter("phanthy-client"),
        "workbuddy-client": mockAdapter("workbuddy-client"),
      },
      quotas: {
        cachedSnapshot: () =>
          new Map([
            [
              "phanthy-client",
              {
                status: "available",
                groups: [{ credits: { todayUsedPoints } }],
              },
            ],
            [
              "workbuddy-client",
              {
                status: "available",
                groups: [{ credits: { todayUsedPoints: 0 } }],
              },
            ],
          ]),
        report: async () => ({}),
      },
    },
  );

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as any).port;
  const post = async (messages: any[]) => {
    const r = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ model: "DeepSeek-V4-Pro", messages }),
    });
    assert.equal(r.status, 200);
    return (await r.json()).choices[0].message.content as string;
  };

  try {
    // 1. Window A Turn 1 (within 300 budget) -> phanthy-client
    const a1 = await post([
      { role: "system", content: "ts=1" },
      { role: "user", content: "写个接口" },
    ]);
    assert.equal(calls[0].adapter, "phanthy-client");

    // Budget is now exceeded (301 > 300)
    todayUsedPoints = 301;

    // 2. Window A Turn 2 (with changed system prompt, NO headers!) -> stays sticky on phanthy-client!
    const a2 = await post([
      { role: "system", content: "ts=2" },
      { role: "user", content: "写个接口" },
      { role: "assistant", content: a1 },
      { role: "user", content: "加参数校验" },
    ]);
    assert.equal(calls[1].adapter, "phanthy-client");
    assert.equal(calls[1].sessionId, calls[0].sessionId);

    // 3. Window B Turn 1 (brand new chat with IDENTICAL opening prompt!) -> switches to workbuddy-client!
    await post([
      { role: "system", content: "ts=3" },
      { role: "user", content: "写个接口" },
    ]);
    assert.equal(calls[2].adapter, "workbuddy-client");
    assert.notEqual(calls[2].sessionId, calls[0].sessionId);

    // 4. Window A after /compact -> history rewritten, switches cleanly to workbuddy-client!
    assert.ok(a2.includes("phanthy-client"));
    await post([
      { role: "system", content: "ts=4" },
      { role: "user", content: "[Compacted summary] 继续优化性能" },
    ]);
    assert.equal(calls[3].adapter, "workbuddy-client");
  } finally {
    server.close();
  }
});
