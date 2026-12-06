import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createGateway } from "../apps/gateway/main.ts";
import {
  CodexAdapter,
  CodexProcessPool,
} from "../packages/backend-adapters/codex.ts";
import { AntigravityAdapter } from "../packages/backend-adapters/antigravity.ts";

test("streamToolReasoning streams reasoning_content immediately during tool turns", async () => {
  const key = "owned-stream-reasoning-key-".repeat(2);
  const tool = {
    type: "function",
    function: {
      name: "lookup",
      parameters: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
    },
  };
  let releaseToolResponse: () => void = () => {};
  const toolGate = new Promise<void>((resolve) => {
    releaseToolResponse = resolve;
  });
  const server = createGateway(
    {
      port: 18870,
      experimentalToolProtocol: true,
      streamToolReasoning: true,
      aliases: {
        public: {
          enabled: true,
          adapter: "codex-client",
          model: "fixture",
          capabilities: { images: true, tools: true, reasoning: true },
        },
      },
    },
    key,
    {
      adapters: {
        "codex-client": {
          supportsReasoningSummary: true,
          async complete(_model: string, messages: any[], _sig: any, opts: any) {
            opts.onReasoning?.("thinking live before tool");
            await toolGate;
            const control = messages.at(-1).content;
            const tag = control.match(/<gateway_result_[a-f0-9]+>/)[0];
            return {
              content:
                tag +
                JSON.stringify({ calls: [{ name: "lookup", arguments: {} }] }) +
                tag.replace("<", "</"),
              reasoning: "thinking live before tool",
              usage: null,
            };
          },
        },
      },
    },
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  try {
    const res = await fetch(base + "/v1/chat/completions", {
      method: "POST",
      headers: {
        authorization: "Bearer " + key,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: "public",
        stream: true,
        messages: [{ role: "user", content: "use lookup" }],
        tools: [tool],
      }),
    });
    assert.equal(res.status, 200);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    const first = await reader.read();
    const firstText = decoder.decode(first.value);
    assert.ok(
      firstText.includes("thinking live before tool"),
      "reasoning_content should arrive before tool output completes",
    );
    releaseToolResponse();
    let rest = firstText;
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      rest += decoder.decode(next.value);
    }
    assert.ok(rest.includes('"name":"lookup"'));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("CodexProcessPool reuses initialized client across clean turns and disposes on failure", async () => {
  let created = 0;
  let initCalls = 0;
  let shutdownCalls = 0;
  let shouldFail = false;
  const makeFakeRpc = () => {
    created++;
    const fake: any = {
      closed: false,
      onEvent: () => {},
      onTransportStats: undefined,
      async initialize() {
        initCalls++;
      },
      async request(method: string) {
        if (method === "thread/start")
          return { thread: { id: "t1" }, model: "fixture" };
        if (method === "turn/start") {
          queueMicrotask(() => {
            if (shouldFail) {
              fake.onEvent({
                method: "turn/completed",
                params: {
                  threadId: "t1",
                  turn: { status: "failed", error: { codexErrorInfo: "other" } },
                },
              });
            } else {
              fake.onEvent({
                method: "item/agentMessage/delta",
                params: { threadId: "t1", delta: "ok" },
              });
              fake.onEvent({
                method: "turn/completed",
                params: { threadId: "t1", turn: { status: "completed" } },
              });
            }
          });
        }
        return {};
      },
      close() {
        fake.closed = true;
      },
      async shutdown() {
        fake.closed = true;
        shutdownCalls++;
      },
    };
    return fake;
  };
  const pool = new CodexProcessPool({
    factory: makeFakeRpc,
    maxIdle: 2,
    idleTtlMs: 60_000,
  });
  const adapter = new CodexAdapter(undefined, { pool });
  try {
    const r1 = await adapter.complete("fixture", [
      { role: "user", content: "first" },
    ]);
    assert.equal(r1.content, "ok");
    assert.equal(created, 1);
    assert.equal(initCalls, 1);
    assert.equal(pool.size, 1);

    const r2 = await adapter.complete("fixture", [
      { role: "user", content: "second" },
    ]);
    assert.equal(r2.content, "ok");
    assert.equal(created, 1);
    assert.equal(initCalls, 1);
    assert.equal(pool.size, 1);

    shouldFail = true;
    await assert.rejects(
      adapter.complete("fixture", [{ role: "user", content: "third" }]),
    );
    assert.equal(pool.size, 0);
    assert.equal(shutdownCalls, 1);
  } finally {
    await pool.dispose();
  }
});

test("AntigravityAdapter reuses cascadeId on strict prefix extension and rebuilds on history divergence", async () => {
  let startCount = 0;
  let deleteCount = 0;
  const sentTexts: string[] = [];
  const trajectories = new Map<string, any[]>();
  const adapter = new AntigravityAdapter({
    reuseCascades: true,
    cascadeIdleTtlMs: 60_000,
    discover: async () => ({ pid: 123, port: 4567, csrf: "tok" }),
    models: async () => [
      {
        id: "gemini-4-neon-high",
        rpcModel: "MODEL_NEON",
        inputModalities: ["text"],
      },
    ],
    sleep: async () => {},
    rpc: async (_ep, method, body: any) => {
      if (method === "StartCascade") {
        startCount++;
        const id = `casc_${startCount}`;
        trajectories.set(id, []);
        return { cascadeId: id };
      }
      if (method === "SendUserCascadeMessage") {
        const text = body.items[0].text;
        sentTexts.push(text);
        const steps = trajectories.get(body.cascadeId)!;
        const turnNum = steps.length / 2 + 1;
        steps.push(
          { type: "CORTEX_STEP_TYPE_USER_INPUT" },
          {
            type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
            plannerResponse: {
              response: `reply_${turnNum}`,
              thinking: `thought_${turnNum}`,
            },
          },
        );
        return {};
      }
      if (method === "GetCascadeTrajectory") {
        return {
          status: "CASCADE_RUN_STATUS_IDLE",
          trajectory: { steps: trajectories.get(body.cascadeId) ?? [] },
        };
      }
      if (method === "DeleteCascadeTrajectory") {
        deleteCount++;
        trajectories.delete(body.cascadeId);
        return {};
      }
      throw new Error("unexpected rpc: " + method);
    },
  });
  try {
    const r1 = await adapter.complete("gemini-4-neon-high", [
      { role: "user", content: "msg-1" },
    ]);
    assert.equal(r1.content, "reply_1");
    assert.equal(r1.reasoning, "thought_1");
    assert.equal(startCount, 1);
    assert.equal(deleteCount, 0);

    // Strict prefix extension: should reuse casc_1 and only send msg-2
    const r2 = await adapter.complete("gemini-4-neon-high", [
      { role: "user", content: "msg-1" },
      { role: "assistant", content: "reply_1" },
      { role: "user", content: "msg-2" },
    ]);
    assert.equal(r2.content, "reply_2");
    assert.equal(r2.reasoning, "thought_2");
    assert.equal(startCount, 1);
    assert.ok(!sentTexts[1].includes("msg-1"), "should only send delta messages");
    assert.ok(sentTexts[1].includes("msg-2"));

    // History diverged (msg-1 edited): must start a brand new cascade
    const r3 = await adapter.complete("gemini-4-neon-high", [
      { role: "user", content: "msg-1-edited" },
      { role: "assistant", content: "reply_1" },
      { role: "user", content: "msg-3" },
    ]);
    assert.equal(r3.content, "reply_1");
    assert.equal(startCount, 2);
  } finally {
    await adapter.dispose();
    assert.equal(deleteCount, 2);
  }
});

test("formatModelPrompt keeps history prefix byte-identical across turns when contextOpen is stable", async () => {
  const { formatModelPrompt } = await import(
    "../packages/backend-adapters/antigravity.ts"
  );
  const msg1 = { role: "user", content: "long shared conversation history" };
  const msg2 = { role: "assistant", content: "first reply" };
  const msg3 = { role: "user", content: "follow up" };
  const p1 = formatModelPrompt([msg1], "", {
    resultOpen: "<gateway_result_aaaa1111>",
    contextOpen: "<gateway_context_stable1234>",
    prefixInstruction: "STABLE_TOOLS",
    instruction: "TURN_1_CONTROL",
  });
  const p2 = formatModelPrompt([msg1, msg2, msg3], "", {
    resultOpen: "<gateway_result_bbbb2222>",
    contextOpen: "<gateway_context_stable1234>",
    prefixInstruction: "STABLE_TOOLS",
    instruction: "TURN_2_CONTROL",
  });
  const sharedEnd = p1.indexOf("</gateway_context_stable1234>");
  assert.ok(sharedEnd > 0);
  const prefixBeforeClose = p1.slice(0, sharedEnd - 1);
  assert.ok(
    p2.startsWith(prefixBeforeClose),
    "Turn 2 prompt must start with the exact Turn 1 prefix for cloud prompt caching",
  );
});

test("CodexAdapter reuseThreads reuses threadId on prefix extension, reads last usage, and rebuilds on divergence", async () => {
  let threadStarts = 0;
  const turnInputs: string[] = [];
  const makeFakeRpc = () => {
    const fake: any = {
      closed: false,
      onEvent: () => {},
      onTransportStats: undefined,
      async initialize() {},
      async request(method: string, params: any) {
        if (method === "thread/start") {
          threadStarts++;
          return { thread: { id: `thread_${threadStarts}` }, model: "fixture" };
        }
        if (method === "turn/start") {
          turnInputs.push(params.input[0].text);
          const tid = params.threadId;
          const turnNum = turnInputs.length;
          queueMicrotask(() => {
            fake.onEvent({
              method: "thread/tokenUsage/updated",
              params: {
                threadId: tid,
                tokenUsage: {
                  total: {
                    inputTokens: turnNum * 1000,
                    cachedInputTokens: turnNum > 1 ? 900 : 0,
                    outputTokens: 50 * turnNum,
                    totalTokens: turnNum * 1050,
                  },
                  last: {
                    inputTokens: 1000,
                    cachedInputTokens: 900,
                    outputTokens: 50,
                    totalTokens: 1050,
                  },
                },
              },
            });
            fake.onEvent({
              method: "item/agentMessage/delta",
              params: { threadId: tid, delta: `ans_${turnNum}` },
            });
            fake.onEvent({
              method: "turn/completed",
              params: { threadId: tid, turn: { status: "completed" } },
            });
          });
        }
        return {};
      },
      close() {
        fake.closed = true;
      },
      async shutdown() {
        fake.closed = true;
      },
    };
    return fake;
  };
  const pool = new CodexProcessPool({
    factory: makeFakeRpc,
    maxIdle: 2,
    idleTtlMs: 60_000,
  });
  const adapter = new CodexAdapter(undefined, { pool, reuseThreads: true });
  try {
    const r1 = await adapter.complete("fixture", [
      { role: "user", content: "turn-one-msg" },
    ]);
    assert.equal(r1.content, "ans_1");
    assert.equal(threadStarts, 1);
    assert.equal(r1.usage?.inputTokens, 1000);

    // Strict prefix extension: reuses thread_1, skips thread/start, sends delta only, uses `last` usage
    const r2 = await adapter.complete("fixture", [
      { role: "user", content: "turn-one-msg" },
      { role: "assistant", content: "ans_1" },
      { role: "user", content: "turn-two-msg" },
    ]);
    assert.equal(r2.content, "ans_2");
    assert.equal(threadStarts, 1);
    assert.ok(
      !turnInputs[1].includes("turn-one-msg"),
      "Reused Codex thread should only send delta messages",
    );
    assert.ok(turnInputs[1].includes("turn-two-msg"));
    assert.equal(r2.usage?.inputTokens, 1000);
    assert.equal(r2.usage?.cachedInputTokens, 900);

    // Diverged history: starts a fresh thread_2
    const r3 = await adapter.complete("fixture", [
      { role: "user", content: "turn-one-edited" },
      { role: "assistant", content: "ans_1" },
      { role: "user", content: "turn-three-msg" },
    ]);
    assert.equal(r3.content, "ans_3");
    assert.equal(threadStarts, 2);
  } finally {
    await pool.dispose();
  }
});

test("CodexSharedServer multiplexes concurrent sessions on 1 process and maps sessionId to threadId", async () => {
  const { CodexSharedServer } = await import(
    "../packages/backend-adapters/codex.ts"
  );
  let spawned = 0;
  let threadStarts = 0;
  const turnInputs: { threadId: string; text: string }[] = [];
  const server = new CodexSharedServer({
    maxThreads: 64,
    factory: () => {
      spawned++;
      const fake: any = {
        closed: false,
        onEvent: () => {},
        async initialize() {},
        async request(method: string, params: any) {
          if (method === "thread/start") {
            threadStarts++;
            return {
              thread: { id: `shared_t_${threadStarts}` },
              model: "fixture",
            };
          }
          if (method === "turn/start") {
            const tid = params.threadId;
            turnInputs.push({ threadId: tid, text: params.input[0].text });
            const reply = params.input[0].text.includes("sess-A")
              ? "reply-A"
              : "reply-B";
            setTimeout(() => {
              fake.onEvent({
                method: "item/agentMessage/delta",
                params: { threadId: tid, delta: reply },
              });
              fake.onEvent({
                method: "turn/completed",
                params: { threadId: tid, turn: { status: "completed" } },
              });
            }, 5);
          }
          return {};
        },
        close() {
          fake.closed = true;
        },
        async shutdown() {
          fake.closed = true;
        },
      };
      return fake;
    },
  });
  const adapter = new CodexAdapter(undefined, { server, reuseThreads: true });
  try {
    // Run two distinct OpenCode sessions concurrently on 1 single Codex process!
    const [a1, b1] = await Promise.all([
      adapter.complete(
        "fixture",
        [{ role: "user", content: "sess-A turn 1" }],
        undefined,
        { execution: { taskId: "opencode-sess-A" } },
      ),
      adapter.complete(
        "fixture",
        [{ role: "user", content: "sess-B turn 1" }],
        undefined,
        { execution: { taskId: "opencode-sess-B" } },
      ),
    ]);
    assert.equal(spawned, 1, "must only spawn 1 shared Codex process");
    assert.equal(threadStarts, 2);
    assert.equal(a1.content, "reply-A");
    assert.equal(b1.content, "reply-B");
    assert.equal(server.threadCount, 2);

    // Continue sess-A: reuses its own threadId without touching sess-B or spawning a process
    const a2 = await adapter.complete(
      "fixture",
      [
        { role: "user", content: "sess-A turn 1" },
        { role: "assistant", content: "reply-A" },
        { role: "user", content: "sess-A turn 2" },
      ],
      undefined,
      { execution: { taskId: "opencode-sess-A" } },
    );
    assert.equal(spawned, 1);
    assert.equal(threadStarts, 2, "must reuse sess-A threadId");
    assert.equal(a2.content, "reply-A");
    assert.ok(!turnInputs[2].text.includes("sess-A turn 1"));
    assert.ok(turnInputs[2].text.includes("sess-A turn 2"));
    assert.equal(server.threadCount, 2);
  } finally {
    await server.dispose();
  }
});

test("AntigravityAdapter sessionId mapping immediately deletes replaced cascade on compaction", async () => {
  let starts = 0;
  const deleted: string[] = [];
  const trajectories = new Map<string, any[]>();
  const adapter = new AntigravityAdapter({
    reuseCascades: true,
    maxCachedCascades: 64,
    discover: async () => ({ pid: 1, port: 2, csrf: "c" }),
    models: async () => [
      { id: "gemini-4-neon-high", rpcModel: "NEON", inputModalities: ["text"] },
    ],
    sleep: async () => {},
    rpc: async (_ep, method, body: any) => {
      if (method === "StartCascade") {
        starts++;
        const id = `c_${starts}`;
        trajectories.set(id, []);
        return { cascadeId: id };
      }
      if (method === "SendUserCascadeMessage") {
        trajectories.get(body.cascadeId)!.push(
          { type: "CORTEX_STEP_TYPE_USER_INPUT" },
          {
            type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
            plannerResponse: { response: "ok" },
          },
        );
        return {};
      }
      if (method === "GetCascadeTrajectory") {
        return {
          status: "CASCADE_RUN_STATUS_IDLE",
          trajectory: { steps: trajectories.get(body.cascadeId) ?? [] },
        };
      }
      if (method === "DeleteCascadeTrajectory") {
        deleted.push(body.cascadeId);
        trajectories.delete(body.cascadeId);
        return {};
      }
      throw new Error("unexpected " + method);
    },
  });
  try {
    await adapter.complete(
      "gemini-4-neon-high",
      [{ role: "user", content: "initial" }],
      undefined,
      { execution: { taskId: "sess-1" } },
    );
    assert.equal(starts, 1);
    assert.deepEqual(deleted, []);

    // Compacted history on same sessionId: immediately deletes c_1 and starts c_2
    await adapter.complete(
      "gemini-4-neon-high",
      [{ role: "user", content: "compacted summary" }],
      undefined,
      { execution: { taskId: "sess-1" } },
    );
    assert.equal(starts, 2);
    assert.deepEqual(deleted, ["c_1"]);
  } finally {
    await adapter.dispose();
    assert.deepEqual(deleted, ["c_1", "c_2"]);
  }
});

test("WorkBuddyAdapter reuseSessions keeps 1 shared runtime and maps sessionId to acpSessionId", async () => {
  const { WorkBuddyAdapter } = await import(
    "../packages/backend-adapters/workbuddy.ts"
  );
  const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "wb-reuse-test-"));
  const productPath = join(dir, "product.json");
  await writeFile(productPath, JSON.stringify({}), "utf8");
  let openCount = 0;
  let sessionNewCount = 0;
  let stopCount = 0;
  const sentPrompts: { sessionId: string; text: string }[] = [];
  const fakeRuntime: any = {
    cwd: dir,
    endpoint: { product: productPath, version: "5.8.3" },
    async request(method: string, params: any, _sig: any, onUpdate?: any) {
      if (method === "session/new") {
        sessionNewCount++;
        return {
          sessionId: `wb_sess_${sessionNewCount}`,
          models: {
            availableModels: [
              { modelId: "hy4flash-free", name: "hy4flash-free" },
            ],
          },
        };
      }
      if (method === "session/set_config_option") {
        return {
          configOptions: [{ id: "model", currentValue: params.value }],
        };
      }
      if (method === "session/prompt") {
        sentPrompts.push({
          sessionId: params.sessionId,
          text: params.prompt[0].text,
        });
        onUpdate?.({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "wb-ok" },
        });
        onUpdate?.({
          sessionUpdate: "usage_update",
          _meta: {
            "codebuddy.ai/messageId": "m_" + sentPrompts.length,
            usage: {
              prompt_tokens: 1000,
              completion_tokens: 20,
              total_tokens: 1020,
              prompt_tokens_details: {
                cached_tokens: sentPrompts.length > 1 ? 900 : 0,
              },
            },
          },
        });
        return { stopReason: "end_turn" };
      }
      throw new Error("unexpected " + method);
    },
    async stop() {
      stopCount++;
    },
  };
  const adapter = new WorkBuddyAdapter(
    async () => {
      openCount++;
      return fakeRuntime;
    },
    { reuseSessions: true, maxSessions: 64 },
  );
  try {
    const r1 = await adapter.complete(
      "hy4flash-free",
      [{ role: "user", content: "wb-turn-1" }],
      undefined,
      { execution: { taskId: "opencode-wb-1" } },
    );
    assert.equal(r1.content, "wb-ok");
    assert.equal(openCount, 1);
    assert.equal(sessionNewCount, 1);
    assert.equal(stopCount, 0);

    // Strict prefix extension on same sessionId: reuses runtime & wb_sess_1, delta only
    const r2 = await adapter.complete(
      "hy4flash-free",
      [
        { role: "user", content: "wb-turn-1" },
        { role: "assistant", content: "wb-ok" },
        { role: "user", content: "wb-turn-2" },
      ],
      undefined,
      { execution: { taskId: "opencode-wb-1" } },
    );
    assert.equal(r2.content, "wb-ok");
    assert.equal(openCount, 1);
    assert.equal(sessionNewCount, 1);
    assert.equal(sentPrompts[1].sessionId, "wb_sess_1");
    assert.ok(!sentPrompts[1].text.includes("wb-turn-1"));
    assert.ok(sentPrompts[1].text.includes("wb-turn-2"));

    // Diverged history on same sessionId: opens new acp session on SAME runtime
    await adapter.complete(
      "hy4flash-free",
      [{ role: "user", content: "wb-compacted" }],
      undefined,
      { execution: { taskId: "opencode-wb-1" } },
    );
    assert.equal(openCount, 1);
    assert.equal(sessionNewCount, 2);
    assert.equal(sentPrompts[2].sessionId, "wb_sess_2");
  } finally {
    await adapter.dispose();
    assert.equal(stopCount, 1);
    await rm(dir, { recursive: true, force: true });
  }
});

test("AntigravityAdapter reuses cascadeId incrementally when history contains images", async () => {
  let startCount = 0;
  let deleteCount = 0;
  const sentCalls: { cascadeId: string; text: string; mediaCount: number }[] =
    [];
  const trajectories = new Map<string, any[]>();
  const pngA =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  const pngB =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
  const imgA = {
    mimeType: "image/png",
    base64: pngA,
    dataUrl: `data:image/png;base64,${pngA}`,
  };
  const imgB = {
    mimeType: "image/png",
    base64: pngB,
    dataUrl: `data:image/png;base64,${pngB}`,
  };
  const adapter = new AntigravityAdapter({
    reuseCascades: true,
    discover: async () => ({ pid: 123, port: 4567, csrf: "tok" }),
    models: async () => [
      {
        id: "gemini-4-neon-high",
        rpcModel: "MODEL_NEON",
        inputModalities: ["text", "image"],
      },
    ],
    sleep: async () => {},
    rpc: async (_ep, method, body: any) => {
      if (method === "StartCascade") {
        startCount++;
        const id = `casc_img_${startCount}`;
        trajectories.set(id, []);
        return { cascadeId: id };
      }
      if (method === "SendUserCascadeMessage") {
        sentCalls.push({
          cascadeId: body.cascadeId,
          text: body.items[0].text,
          mediaCount: body.media?.length ?? 0,
        });
        const steps = trajectories.get(body.cascadeId)!;
        const turnNum = steps.length / 2 + 1;
        steps.push(
          { type: "CORTEX_STEP_TYPE_USER_INPUT" },
          {
            type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
            plannerResponse: {
              response: `img_reply_${turnNum}`,
              thinking: `img_thought_${turnNum}`,
            },
          },
        );
        return {};
      }
      if (method === "GetCascadeTrajectory") {
        return {
          status: "CASCADE_RUN_STATUS_IDLE",
          trajectory: { steps: trajectories.get(body.cascadeId) ?? [] },
        };
      }
      if (method === "DeleteCascadeTrajectory") {
        deleteCount++;
        trajectories.delete(body.cascadeId);
        return {};
      }
      throw new Error("unexpected rpc: " + method);
    },
  });
  try {
    // Turn 1: 1 image -> starts casc_img_1, sends 1 media item
    const m1 = { role: "user", content: "see A [image 1]" };
    const r1 = await adapter.complete("gemini-4-neon-high", [m1], undefined, {
      execution: { taskId: "img-sess-1" },
      images: [imgA],
    });
    assert.equal(r1.content, "img_reply_1");
    assert.equal(startCount, 1);
    assert.equal(sentCalls[0].mediaCount, 1);

    // Turn 2: same 1 image in history + new text -> reuses casc_img_1, sends 0 media items
    const a1 = { role: "assistant", content: "img_reply_1" };
    const m2 = { role: "user", content: "follow up without new image" };
    const r2 = await adapter.complete(
      "gemini-4-neon-high",
      [m1, a1, m2],
      undefined,
      { execution: { taskId: "img-sess-1" }, images: [imgA] },
    );
    assert.equal(r2.content, "img_reply_2");
    assert.equal(startCount, 1);
    assert.equal(sentCalls[1].cascadeId, "casc_img_1");
    assert.equal(sentCalls[1].mediaCount, 0);
    assert.ok(!sentCalls[1].text.includes("see A"));
    assert.ok(sentCalls[1].text.includes("follow up without new image"));

    // Turn 3: adds 2nd image -> reuses casc_img_1, sends ONLY the 1 new media item
    const a2 = { role: "assistant", content: "img_reply_2" };
    const m3 = { role: "user", content: "see B [image 2]" };
    const r3 = await adapter.complete(
      "gemini-4-neon-high",
      [m1, a1, m2, a2, m3],
      undefined,
      { execution: { taskId: "img-sess-1" }, images: [imgA, imgB] },
    );
    assert.equal(r3.content, "img_reply_3");
    assert.equal(startCount, 1);
    assert.equal(sentCalls[2].cascadeId, "casc_img_1");
    assert.equal(sentCalls[2].mediaCount, 1);

    // Turn 4: historical image removed/compacted -> deletes old cascade, starts casc_img_2
    const r4 = await adapter.complete(
      "gemini-4-neon-high",
      [{ role: "user", content: "only B [image 1]" }],
      undefined,
      { execution: { taskId: "img-sess-1" }, images: [imgB] },
    );
    assert.equal(r4.content, "img_reply_1");
    assert.equal(startCount, 2);
    assert.equal(deleteCount, 1);
    assert.equal(sentCalls[3].cascadeId, "casc_img_2");
    assert.equal(sentCalls[3].mediaCount, 1);
  } finally {
    await adapter.dispose();
  }
  assert.equal(deleteCount, 2);
});

test("normalizeMessages parses txt/md/sql/docx/pdf/audio/video and AntigravityAdapter caches them incrementally", async () => {
  const { normalizeMessages } = await import("../packages/core/protocol.ts");
  const { deflateRawSync } = await import("node:zlib");
  const makeZip = (name: string, content: Buffer): Buffer => {
    const nameBuf = Buffer.from(name, "utf8");
    const data = deflateRawSync(content);
    const lh = Buffer.alloc(30 + nameBuf.length);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(8, 8);
    lh.writeUInt32LE(data.length, 18);
    lh.writeUInt32LE(content.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(lh, 30);
    const cd = Buffer.alloc(46 + nameBuf.length);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(8, 10);
    cd.writeUInt32LE(data.length, 20);
    cd.writeUInt32LE(content.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(0, 42);
    nameBuf.copy(cd, 46);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(1, 8);
    eocd.writeUInt16LE(1, 10);
    eocd.writeUInt32LE(cd.length, 12);
    eocd.writeUInt32LE(lh.length + data.length, 16);
    return Buffer.concat([lh, data, cd, eocd]);
  };

  const docxXml = Buffer.from(
    '<w:document><w:body><w:p><w:r><w:t>Hello &amp; DOCX</w:t></w:r></w:p><w:p><w:r><w:t>Line 2</w:t></w:r></w:p></w:body></w:document>',
    "utf8",
  );
  const docxB64 = makeZip("word/document.xml", docxXml).toString("base64");
  const sqlB64 = Buffer.from("SELECT * FROM orders WHERE id = 1;", "utf8").toString("base64");
  const mdB64 = Buffer.from("# Title\nBody text", "utf8").toString("base64");
  const pdfB64 = Buffer.from("%PDF-1.4\n%fake-pdf", "utf8").toString("base64");
  const wavB64 = Buffer.from("RIFFfakewav", "utf8").toString("base64");
  const mp4B64 = Buffer.from("ftypisomfakevideo", "utf8").toString("base64");

  const msg1Raw = {
    role: "user",
    content: [
      { type: "text", text: "Analyze these files" },
      { type: "file", file: { filename: "spec.docx", file_data: docxB64 } },
      { type: "file", file: { filename: "query.sql", file_data: sqlB64 } },
      { type: "file", file: { filename: "readme.md", file_data: mdB64 } },
      {
        type: "file",
        file: {
          filename: "report.pdf",
          file_data: `data:application/pdf;base64,${pdfB64}`,
        },
      },
    ],
  };
  const norm1 = normalizeMessages([msg1Raw]);
  assert.ok(norm1.messages[0].content.includes("Hello & DOCX\nLine 2"));
  assert.ok(norm1.messages[0].content.includes("SELECT * FROM orders WHERE id = 1;"));
  assert.ok(norm1.messages[0].content.includes("# Title\nBody text"));
  assert.equal(norm1.images.length, 0);
  assert.equal(norm1.media.length, 1);
  assert.equal(norm1.media[0].mimeType, "application/pdf");

  // Reject remote URLs and bad PDF header
  assert.throws(() =>
    normalizeMessages([
      {
        role: "user",
        content: [
          { type: "file", file: { filename: "a.pdf", file_data: "http://127.0.0.1/a.pdf" } },
        ],
      },
    ]),
  );
  assert.throws(() =>
    normalizeMessages([
      {
        role: "user",
        content: [
          {
            type: "file",
            file: {
              filename: "bad.pdf",
              file_data: `data:application/pdf;base64,${Buffer.from("NOTPDF").toString("base64")}`,
            },
          },
        ],
      },
    ]),
  );

  // Test incremental media caching on AntigravityAdapter
  let startCount = 0;
  let deleteCount = 0;
  const sent: { cascadeId: string; text: string; mediaMimes: string[] }[] = [];
  const trajectories = new Map<string, any[]>();
  const adapter = new AntigravityAdapter({
    reuseCascades: true,
    discover: async () => ({ pid: 123, port: 4567, csrf: "tok" }),
    models: async () => [
      {
        id: "gemini-4-neon-high",
        rpcModel: "MODEL_NEON",
        inputModalities: ["text", "image"],
      },
    ],
    sleep: async () => {},
    rpc: async (_ep, method, body: any) => {
      if (method === "StartCascade") {
        startCount++;
        const id = `casc_mm_${startCount}`;
        trajectories.set(id, []);
        return { cascadeId: id };
      }
      if (method === "SendUserCascadeMessage") {
        sent.push({
          cascadeId: body.cascadeId,
          text: body.items[0].text,
          mediaMimes: (body.media ?? []).map((m: any) => m.mimeType),
        });
        const steps = trajectories.get(body.cascadeId)!;
        const turnNum = steps.length / 2 + 1;
        steps.push(
          { type: "CORTEX_STEP_TYPE_USER_INPUT" },
          {
            type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
            plannerResponse: {
              response: `mm_reply_${turnNum}`,
              thinking: `mm_thought_${turnNum}`,
            },
          },
        );
        return {};
      }
      if (method === "GetCascadeTrajectory") {
        return {
          status: "CASCADE_RUN_STATUS_IDLE",
          trajectory: { steps: trajectories.get(body.cascadeId) ?? [] },
        };
      }
      if (method === "DeleteCascadeTrajectory") {
        deleteCount++;
        trajectories.delete(body.cascadeId);
        return {};
      }
      throw new Error("unexpected rpc: " + method);
    },
  });
  try {
    // Turn 1: docx + sql + md (inlined in text) + PDF (binary media)
    const r1 = await adapter.complete(
      "gemini-4-neon-high",
      norm1.messages,
      undefined,
      { execution: { taskId: "mm-sess-1" }, images: norm1.images, media: norm1.media },
    );
    assert.equal(r1.content, "mm_reply_1");
    assert.equal(startCount, 1);
    assert.deepEqual(sent[0].mediaMimes, ["application/pdf"]);

    // Turn 2: follow-up text only -> reuses casc_mm_1, sends 0 media, does NOT re-send docx/sql
    const norm2 = normalizeMessages([
      msg1Raw,
      { role: "assistant", content: "mm_reply_1" },
      { role: "user", content: "Now summarize the SQL" },
    ]);
    const r2 = await adapter.complete(
      "gemini-4-neon-high",
      norm2.messages,
      undefined,
      { execution: { taskId: "mm-sess-1" }, images: norm2.images, media: norm2.media },
    );
    assert.equal(r2.content, "mm_reply_2");
    assert.equal(startCount, 1);
    assert.equal(sent[1].cascadeId, "casc_mm_1");
    assert.deepEqual(sent[1].mediaMimes, []);
    assert.ok(!sent[1].text.includes("Hello & DOCX"));
    assert.ok(!sent[1].text.includes("SELECT * FROM orders"));
    assert.ok(sent[1].text.includes("Now summarize the SQL"));

    // Turn 3: appends audio + video -> reuses casc_mm_1, sends ONLY audio + video (not PDF)
    const norm3 = normalizeMessages([
      msg1Raw,
      { role: "assistant", content: "mm_reply_1" },
      { role: "user", content: "Now summarize the SQL" },
      { role: "assistant", content: "mm_reply_2" },
      {
        role: "user",
        content: [
          { type: "text", text: "Also check this audio and video" },
          { type: "input_audio", input_audio: { data: wavB64, format: "wav" } },
          {
            type: "video_url",
            video_url: { url: `data:video/mp4;base64,${mp4B64}` },
          },
        ],
      },
    ]);
    const r3 = await adapter.complete(
      "gemini-4-neon-high",
      norm3.messages,
      undefined,
      { execution: { taskId: "mm-sess-1" }, images: norm3.images, media: norm3.media },
    );
    assert.equal(r3.content, "mm_reply_3");
    assert.equal(startCount, 1);
    assert.equal(sent[2].cascadeId, "casc_mm_1");
    assert.deepEqual(sent[2].mediaMimes, ["audio/wav", "video/mp4"]);
  } finally {
    await adapter.dispose();
  }
  assert.equal(deleteCount, 1);
});

test("RequestStore daily_usage_rollup aggregates multi-day usage and survives 30-day raw log pruning", async () => {
  const { RequestStore } = await import("../packages/core/store.ts");
  const store = new RequestStore(":memory:");
  try {
    const oldDate = new Date(Date.now() - 45 * 86400000).toISOString();
    const todayDate = new Date().toISOString();
    store.record({
      id: "req_old_1",
      timestamp: oldDate,
      alias: "Gemini-Pro",
      backend: "antigravity-client",
      model: "gemini-3.1-pro",
      status: "succeeded",
      durationMs: 2400,
      firstContentMs: 600,
      usage: {
        inputTokens: 10000,
        outputTokens: 500,
        totalTokens: 10500,
        cachedInputTokens: 8000,
      },
      usageStatus: "reported",
    });
    store.record({
      id: "req_today_1",
      timestamp: todayDate,
      alias: "Gemini-Pro",
      backend: "antigravity-client",
      model: "gemini-3.1-pro",
      status: "succeeded",
      durationMs: 1200,
      firstReasoningMs: 300,
      usage: {
        inputTokens: 20000,
        outputTokens: 1000,
        totalTokens: 21000,
        cachedInputTokens: 16000,
      },
      usageStatus: "reported",
    });
    store.record({
      id: "req_today_2",
      timestamp: todayDate,
      alias: "GPT-Codex",
      backend: "codex-client",
      model: "gpt-5.4",
      status: "failed",
      durationMs: 3600,
      usageStatus: "unavailable",
    });
    // Raw log pruned >30d row (only 2 today rows left)
    assert.equal(store.recent().length, 2);
    // Daily rollup retains both old day (45d ago) and today
    const analytics = store.usageAnalytics(365);
    assert.equal(analytics.days.length, 2);
    assert.equal(analytics.days[0].calls, 1);
    assert.equal(analytics.days[0].totalTokens, 10500);
    assert.equal(analytics.days[0].cachedInputTokens, 8000);
    const today = analytics.days[1];
    assert.equal(today.calls, 2);
    assert.equal(today.succeeded, 1);
    assert.equal(today.failed, 1);
    assert.equal(today.avgLatencyMs, 2400);
    assert.equal(today.avgTtftMs, 300);
    assert.equal(today.models.length, 2);
  } finally {
    store.close();
  }
});

test("toolProtocol tolerates harmless trailing text after textClose and streamToolReasoning still auto-repairs before body", async () => {
  const { compileTools, toolProtocol } = await import(
    "../packages/core/protocol.ts"
  );
  const tool = {
    type: "function",
    function: {
      name: "lookup",
      parameters: { type: "object", properties: {}, additionalProperties: false },
    },
  };
  const proto = toolProtocol(compileTools([tool]), "auto", true)!;
  assert.deepEqual(
    proto.parse(proto.textOpen + "Final answer." + proto.textClose + "\nDone."),
    { content: "Final answer.", toolCalls: [] },
  );
  assert.throws(() =>
    proto.parse(
      proto.textOpen +
        "Final answer." +
        proto.textClose +
        proto.resultOpen +
        '{"calls":[]}' +
        proto.resultOpen.replace("<", "</"),
    ),
  );

  // Verify streamToolReasoning still auto-repairs malformed tool JSON after reasoning_content streamed
  const key = "owned-repair-reasoning-key-".repeat(2);
  let attempts = 0;
  const server = createGateway(
    {
      port: 18870,
      experimentalToolProtocol: true,
      streamToolReasoning: true,
      aliases: {
        public: {
          enabled: true,
          adapter: "codex-client",
          model: "fixture",
          capabilities: { images: true, tools: true, reasoning: true },
        },
      },
    },
    key,
    {
      adapters: {
        "codex-client": {
          supportsReasoningSummary: true,
          async complete(_model: string, messages: any[], _sig: any, opts: any) {
            attempts++;
            opts.onReasoning?.(`thinking_${attempts}`);
            const control = messages.at(-1).content;
            const tag = control.match(/<gateway_result_[a-f0-9]+>/)[0];
            if (attempts === 1) {
              // Malformed JSON triggers automatic 1-shot repair even though reasoning streamed
              return {
                content: tag + "{bad json" + tag.replace("<", "</"),
                reasoning: "thinking_1",
                usage: null,
              };
            }
            return {
              content:
                tag +
                JSON.stringify({ calls: [{ name: "lookup", arguments: {} }] }) +
                tag.replace("<", "</"),
              reasoning: "thinking_2",
              usage: null,
            };
          },
        },
      },
    },
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  try {
    const res = await fetch(base + "/v1/chat/completions", {
      method: "POST",
      headers: {
        authorization: "Bearer " + key,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: "public",
        stream: true,
        messages: [{ role: "user", content: "run lookup" }],
        tools: [tool],
      }),
    });
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.equal(attempts, 2);
    assert.ok(body.includes("thinking_1"));
    assert.ok(body.includes('"name":"lookup"'));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("RoutingPool enforces budgets, preserves soft-budget session stickiness, and fails over across backends including ToolLedger", async () => {
  const { RoutingPool } = await import("../packages/core/routing-pool.ts");
  const { BackendError } = await import("../packages/backend-adapters/error.ts");
  const pool = new RoutingPool();
  const route = {
    enabled: true,
    adapter: "phanthy-client",
    model: "glm-5-pro",
    fallbackEnabled: true,
    stages: [
      {
        adapter: "phanthy-client",
        model: "glm-5-pro",
        budgetType: "daily_credits",
        budgetValue: 300,
      },
      {
        adapter: "workbuddy-client",
        model: "glm-5-pro",
        budgetType: "min_remaining_credits",
        budgetValue: 100,
      },
      {
        adapter: "phanthy-client",
        model: "glm-5-pro",
        budgetType: "none",
      },
    ],
  };

  // Quota shows Phanthy used 320 today (>300 budget) while WorkBuddy has 500 remaining (>100)
  const quotaMap = new Map<string, any>([
    [
      "phanthy-client",
      {
        backend: "phanthy-client",
        status: "available",
        groups: [{ credits: { todayUsedPoints: 320, availablePoints: 1800 }, windows: [] }],
      },
    ],
    [
      "workbuddy-client",
      {
        backend: "workbuddy-client",
        status: "available",
        groups: [{ credits: { availablePoints: 500 }, windows: [] }],
      },
    ],
  ]);

  // New session skips stage #1 (daily_credits reached) and hits stage #2 WorkBuddy
  const c1 = pool.selectCandidates("glm-5-pro", route, {
    sessionKey: "u:glm-5-pro:new-sess",
    quotaByBackend: quotaMap,
  });
  assert.equal(c1[0].adapter, "workbuddy-client");
  assert.equal(c1[0].stageIndex, 1);

  // Ongoing sticky session on stage #1 stays glued to #1 despite soft budget (protects cache!)
  pool.recordSessionStage("u:glm-5-pro:old-sess", 0);
  const cSticky = pool.selectCandidates("glm-5-pro", route, {
    sessionKey: "u:glm-5-pro:old-sess",
    quotaByBackend: quotaMap,
  });
  assert.equal(cSticky[0].adapter, "phanthy-client");
  assert.equal(cSticky[0].stageIndex, 0);
  assert.equal(cSticky[0].sticky, true);

  // If WorkBuddy also drops below min_remaining_credits (80 <= 100), new session loops back to stage #3 Phanthy fallback!
  quotaMap.set("workbuddy-client", {
    backend: "workbuddy-client",
    status: "available",
    groups: [{ credits: { availablePoints: 80 }, windows: [] }],
  });
  const c3 = pool.selectCandidates("glm-5-pro", route, {
    sessionKey: "u:glm-5-pro:sess-3",
    quotaByBackend: quotaMap,
  });
  assert.equal(c3[0].adapter, "phanthy-client");
  assert.equal(c3[0].stageIndex, 2);

  // End-to-end gateway failover + cross-backend ToolLedger continuation
  const key = "owned-pool-failover-key-".repeat(2);
  const tool = {
    type: "function",
    function: {
      name: "lookup",
      parameters: { type: "object", properties: {}, additionalProperties: false },
    },
  };
  let wbCalls = 0;
  let phCalls = 0;
  let wbQuotaExhausted = false;
  const server = createGateway(
    {
      port: 18870,
      experimentalToolProtocol: true,
      aliases: {
        pooled: {
          enabled: true,
          adapter: "workbuddy-client",
          model: "wb-m1",
          fallbackEnabled: true,
          stages: [
            { adapter: "workbuddy-client", model: "wb-m1", budgetType: "none" },
            { adapter: "codex-client", model: "cx-m2", budgetType: "none" },
          ],
          capabilities: { images: true, tools: true, reasoning: true },
        },
      },
    },
    key,
    {
      adapters: {
        "workbuddy-client": {
          supportsReasoningSummary: true,
          async complete(_model: string, messages: any[]) {
            wbCalls++;
            if (wbQuotaExhausted) {
              throw new BackendError("quota_exceeded", "WorkBuddy credits exhausted");
            }
            const control = messages.at(-1).content;
            const tag = control.match(/<gateway_result_[a-f0-9]+>/)[0];
            return {
              content:
                tag +
                JSON.stringify({ calls: [{ name: "lookup", arguments: {} }] }) +
                tag.replace("<", "</"),
              reasoning: "",
              usage: null,
            };
          },
        },
        "codex-client": {
          supportsReasoningSummary: true,
          async complete(_model: string, messages: any[]) {
            phCalls++;
            const control = messages.at(-1).content;
            const textOpen = control.match(/<gateway_text_[a-f0-9]+>/)[0];
            return {
              content: textOpen + "Continued on fallback!" + textOpen.replace("<", "</"),
              reasoning: "",
              usage: null,
            };
          },
        },
      },
    },
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  try {
    // Turn 1: hits WorkBuddy and returns tool_call
    const r1 = await fetch(base + "/v1/chat/completions", {
      method: "POST",
      headers: {
        authorization: "Bearer " + key,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: "pooled",
        messages: [{ role: "user", content: "use lookup" }],
        tools: [tool],
      }),
    });
    assert.equal(r1.status, 200);
    const j1: any = await r1.json();
    const callId = j1.choices[0].message.tool_calls[0].id;
    assert.equal(wbCalls, 1);
    assert.equal(phCalls, 0);

    // Turn 2: WorkBuddy hits quota_exceeded -> seamlessly fails over to Codex and consumes tool result!
    wbQuotaExhausted = true;
    const r2 = await fetch(base + "/v1/chat/completions", {
      method: "POST",
      headers: {
        authorization: "Bearer " + key,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: "pooled",
        messages: [
          { role: "user", content: "use lookup" },
          j1.choices[0].message,
          { role: "tool", tool_call_id: callId, content: "ok-result" },
        ],
        tools: [tool],
      }),
    });
    assert.equal(r2.status, 200);
    const j2: any = await r2.json();
    assert.equal(j2.choices[0].message.content, "Continued on fallback!");
    assert.equal(wbCalls, 2);
    assert.equal(phCalls, 1);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
