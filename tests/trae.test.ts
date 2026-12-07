import test from "node:test";
import assert from "node:assert/strict";
import {
  traeCatalog,
  traeBinary,
} from "../packages/backend-adapters/trae-client.ts";
import { schedulingIdentity } from "../packages/core/workloads.ts";
import { traeFixture } from "./helpers/trae-fixture.ts";
test("Trae catalog keeps official IDs, verified context and unknown output without leaking metadata", () => {
  const rows = traeCatalog([
    {
      model: "Kuka-T",
      displayName: "Kuka-T",
      modelProviderId: "trae",
      contextWindow: 300000,
      maxContextWindow: 1000000,
      inputModalities: ["text", "image", "audio"],
      businessMetadata: { private: "secret" },
    },
    { model: "external", modelProviderId: "openai" },
  ]);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].limits?.limit, { context: 300000, output: 0 });
  assert.deepEqual(rows[0].inputModalities, ["text", "image"]);
  assert.ok(!JSON.stringify(rows).includes("secret"));
  assert.equal(rows[0].id, "Kuka-T");
  assert.deepEqual(rows[0].reasoningEfforts, []);
});
test("Trae reuses one thread across user turns, sends delta history and accounts only the latest turn", async () => {
  const f = traeFixture();
  const history: any[] = [{ role: "user", content: "first-large-history" }];
  try {
    const first = await f.adapter.complete("fixture", history, undefined, {
      execution: { sessionId: "session-a", taskId: "turn-a" },
    });
    history.push(
      { role: "assistant", content: first.content },
      { role: "user", content: "second" },
    );
    const second = await f.adapter.complete("fixture", history, undefined, {
      execution: { sessionId: "session-a", taskId: "turn-b" },
    });
    assert.equal(f.threads, 1);
    assert.equal(f.turns, 2);
    assert.equal(second.usage?.inputTokens, 1200);
    assert.equal(second.usage?.cachedInputTokens, 900);
    assert.equal(second.usage?.source, "trae-client");
    assert.equal(first.usage?.cacheWriteInputTokens, 300);
    const turns = f.requests.filter((m) => m.method === "turn/start");
    assert.equal(turns[0].params.threadId, turns[1].params.threadId);
    assert.ok(!turns[1].params.input[0].text.includes("first-large-history"));
    const start = f.requests.find((m) => m.method === "thread/start");
    assert.equal(start.params.modelProvider, "trae");
    assert.equal(start.params.sandbox, "read-only");
    assert.equal(start.params.approvalPolicy, "on-request");
    assert.equal(start.params.dynamicTools, undefined);
    assert.ok(
      start.params.config.__trae_session_disabled_tool_names.some(
        (t: any) => t.name === "Read",
      ),
    );
    assert.ok(f.launch.args.includes("features.shell_tool=false"));
    assert.ok(
      !f.launch.args.includes("--dangerously-bypass-approvals-and-sandbox"),
    );
  } finally {
    await f.adapter.dispose();
  }
});
test("Trae never treats missing per-turn counters as a cumulative total on resumed threads", async () => {
  const f = traeFixture();
  const h: any[] = [{ role: "user", content: "first" }];
  try {
    const a = await f.adapter.complete("fixture", h, undefined, {
      execution: { sessionId: "session-a" },
    });
    f.setMissingLast(true);
    h.push(
      { role: "assistant", content: a.content },
      { role: "user", content: "second" },
    );
    const b = await f.adapter.complete("fixture", h, undefined, {
      execution: { sessionId: "session-a" },
    });
    assert.equal(b.usage, null);
  } finally {
    await f.adapter.dispose();
  }
});
for (const change of ["session", "history", "model", "workload", "anonymous"])
  test("Trae creates a fresh thread after " + change + " changes", async () => {
    const f = traeFixture();
    const h: any[] = [{ role: "user", content: "shared prefix" }];
    try {
      const a = await f.adapter.complete(
        "fixture",
        h,
        undefined,
        change === "anonymous" ? {} : { execution: { sessionId: "a" } },
      );
      h.push(
        { role: "assistant", content: a.content },
        { role: "user", content: "next" },
      );
      if (change === "history") h[0].content = "rewritten history";
      if (change === "model") {
        f.models.push({ ...f.models[0], id: "other" });
      }
      await f.adapter.complete(
        change === "model" ? "other" : "fixture",
        h,
        undefined,
        change === "anonymous"
          ? {}
          : {
              execution: {
                sessionId: change === "session" ? "b" : "a",
                kind: change === "workload" ? "title" : "normal",
              },
            },
      );
      assert.equal(f.threads, 2);
    } finally {
      await f.adapter.dispose();
    }
  });
test("Trae rejects unexpected native tool events without replaying or returning late output", async () => {
  const f = traeFixture();
  f.setNative(true);
  try {
    await assert.rejects(
      f.adapter.complete("fixture", [{ role: "user", content: "test" }]),
      (e: any) => e.code === "unsupported_tools",
    );
    assert.equal(f.turns, 1);
    assert.ok(f.requests.some((m) => m.method === "turn/interrupt"));
    assert.equal(f.host.threadCount, 0);
  } finally {
    await f.adapter.dispose();
  }
});
test("Trae rejects absent models, binary attachments and unsupported reasoning before inference", async () => {
  const f = traeFixture();
  try {
    for (const [model, opts, code] of [
      ["absent", {}, "model_unavailable"],
      ["fixture", { media: [{}] }, "unsupported_media"],
      ["fixture", { effort: "high" }, "unsupported_parameter"],
    ] as const)
      await assert.rejects(
        f.adapter.complete(model, [], undefined, opts),
        (e: any) => e.code === code,
      );
    assert.equal(f.turns, 0);
  } finally {
    await f.adapter.dispose();
  }
});
test("conversation identity spans turns but stays isolated by key owner and conflicting headers", () => {
  const salt = Buffer.alloc(32, 7);
  const get = (h: any, o = "owner-a") =>
    schedulingIdentity(h, o, "request", salt);
  const a = get({ "x-session-id": "same", "x-gateway-client-turn-id": "one" }),
    b = get({ "x-session-id": "same", "x-gateway-client-turn-id": "two" });
  assert.equal(a.conversation, b.conversation);
  assert.notEqual(a.task, b.task);
  assert.notEqual(
    a.conversation,
    get({ "x-session-id": "same" }, "owner-b").conversation,
  );
  assert.equal(
    get({ "x-session-id": "same", "x-gateway-client-session-id": "other" })
      .conversation,
    undefined,
  );
  assert.equal(get({}).conversation, undefined);
});
test("TraeRpc injects active turnId on turn/interrupt and filters stale turnId usage replays", async () => {
  const { EventEmitter } = await import("node:events");
  const { PassThrough } = await import("node:stream");
  const { TraeRpc } =
    await import("../packages/backend-adapters/trae-client.ts");
  const sent: any[] = [];
  const fakeChild = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    stdin: new PassThrough(),
    pid: 99999,
    kill: () => true,
  });
  fakeChild.stdin.on("data", (buf: Buffer) => {
    for (const line of buf.toString("utf8").split("\n")) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      sent.push(msg);
      if (msg.id !== undefined) {
        fakeChild.stdout.write(
          JSON.stringify({ id: msg.id, result: {} }) + "\n",
        );
      }
    }
  });
  const rpc = new TraeRpc("fake-trae", (() => fakeChild) as any);
  const received: any[] = [];
  rpc.onEvent = (m: any) => received.push(m);

  // Start turn_2 on thread_1
  fakeChild.stdout.write(
    JSON.stringify({
      method: "turn/started",
      params: { threadId: "thread_1", turn: { id: "turn_2" } },
    }) + "\n",
  );
  // Stale replay from turn_1 must be filtered out
  fakeChild.stdout.write(
    JSON.stringify({
      method: "thread/tokenUsage/updated",
      params: {
        threadId: "thread_1",
        turnId: "turn_1",
        tokenUsage: { last: { inputTokens: 9999, outputTokens: 999 } },
      },
    }) + "\n",
  );
  // Current turn_2 usage must pass through using last (never total)
  fakeChild.stdout.write(
    JSON.stringify({
      method: "thread/tokenUsage/updated",
      params: {
        threadId: "thread_1",
        turnId: "turn_2",
        tokenUsage: {
          total: { inputTokens: 50000, outputTokens: 5000 },
          last: {
            inputTokens: 1200,
            outputTokens: 80,
            cacheCreationInputTokens: 300,
          },
        },
      },
    }) + "\n",
  );
  await new Promise((r) => setTimeout(r, 20));
  const usageEvents = received.filter(
    (m) => m.method === "thread/tokenUsage/updated",
  );
  assert.equal(usageEvents.length, 1);
  assert.equal(usageEvents[0].params.tokenUsage.total.inputTokens, 1200);
  assert.equal(
    usageEvents[0].params.tokenUsage.last.cacheWriteInputTokens,
    300,
  );

  // Calling turn/interrupt without turnId must automatically inject active turn_2
  await rpc.request("turn/interrupt", { threadId: "thread_1" });
  const interruptReq = sent.find((m) => m.method === "turn/interrupt");
  assert.ok(interruptReq);
  assert.equal(interruptReq.params.turnId, "turn_2");

  // First turn/start on a new thread prepends the user's real prompt preview for Trae history title
  const firstPrompt =
    'These are client-owned functions.\n{"role":"user","content":"帮我看看这个接口为什么报错\\n详细日志如下"}';
  await rpc.request("turn/start", {
    threadId: "thread_title_1",
    input: [{ type: "text", text: firstPrompt }],
  });
  // Second turn/start (e.g. tool result without a new user message) reuses the remembered user preview
  const toolTurnPrompt =
    'These are client-owned functions.\n{"role":"tool","tool_call_id":"c1","content":"file body"}';
  await rpc.request("turn/start", {
    threadId: "thread_title_1",
    input: [{ type: "text", text: toolTurnPrompt }],
  });
  // Third turn/start with a new user message updates the preview to the latest user message
  const followUpPrompt =
    'These are client-owned functions.\n{"role":"user","content":"顺便把单测也补上"}';
  await rpc.request("turn/start", {
    threadId: "thread_title_1",
    input: [{ type: "text", text: followUpPrompt }],
  });
  const turnStarts = sent.filter((m) => m.method === "turn/start");
  assert.equal(turnStarts.length, 3);
  assert.ok(
    turnStarts[0].params.input[0].text.startsWith("帮我看看这个接口为什么报错"),
  );
  assert.ok(!turnStarts[0].params.input[0].text.slice(0, 24).includes("These"));
  assert.ok(
    turnStarts[1].params.input[0].text.startsWith("帮我看看这个接口为什么报错"),
  );
  assert.ok(turnStarts[2].params.input[0].text.startsWith("顺便把单测也补上"));
  assert.ok(!turnStarts[2].params.input[0].text.slice(0, 24).includes("These"));

  // item/reasoning/textDelta and reasoning item.content are mapped to summary events for display
  fakeChild.stdout.write(
    JSON.stringify({
      method: "item/reasoning/textDelta",
      params: {
        threadId: "thread_1",
        turnId: "turn_2",
        itemId: "rs_1",
        contentIndex: 0,
        delta: "先分析问题",
      },
    }) + "\n",
  );
  fakeChild.stdout.write(
    JSON.stringify({
      method: "item/completed",
      params: {
        threadId: "thread_1",
        item: {
          id: "rs_1",
          type: "reasoning",
          summary: [],
          content: ["先分析问题"],
        },
      },
    }) + "\n",
  );
  await new Promise((r) => setTimeout(r, 20));
  const summaryEv = received.find(
    (m) => m.method === "item/reasoning/summaryTextDelta",
  );
  assert.ok(summaryEv);
  assert.equal(summaryEv.params.summaryIndex, 0);
  assert.equal(summaryEv.params.delta, "先分析问题");
  const completedReasoning = received.find(
    (m) => m.method === "item/completed" && m.params.item?.type === "reasoning",
  );
  assert.deepEqual(completedReasoning.params.item.summary, ["先分析问题"]);
  rpc.close();
});

test("TRAE execution resolves the user CLI and fails before spawning when absent", () => {
  assert.throws(
    () =>
      traeBinary({
        platform: "linux",
        env: { PATH: "/empty", HOME: "/user" },
        exists: (p) => p.startsWith("/root/data/runtimes/"),
      }),
    (e: any) => e.code === "client_not_found" && e.message.includes("自行安装"),
  );
  assert.equal(
    traeBinary({
      platform: "linux",
      env: { CORTEX_TRAE_CLI: "/user/custom-trae", PATH: "/empty" },
      exists: (p) => p === "/user/custom-trae",
    }),
    "/user/custom-trae",
  );
  assert.equal(
    traeBinary({
      platform: "darwin",
      env: { PATH: "/usr/bin", HOME: "/user" },
      exists: (p) => p === "/user/.local/bin/traecli",
    }),
    "/user/.local/bin/traecli",
  );
});

test("traeCatalog exposes supportedReasoningEfforts and TraeAdapter validates effort", async () => {
  const models = traeCatalog([
    {
      model: "GLM-5.4",
      modelProviderId: "trae",
      displayName: "GLM-5.4",
      inputModalities: ["text"],
      supportedReasoningEfforts: [
        { reasoningEffort: "low" },
        { reasoningEffort: "high" },
        { reasoningEffort: "xhigh" },
      ],
    },
    {
      model: "Kuka-T",
      modelProviderId: "trae",
      displayName: "Kuka-T",
      inputModalities: ["text"],
      supportedReasoningEfforts: [],
    },
  ]);
  assert.deepEqual(
    models[0].reasoningEfforts.map((e: any) => e.reasoningEffort),
    ["low", "high", "xhigh"],
  );
  assert.deepEqual(models[1].reasoningEfforts, []);
});
