import test from "node:test";
import assert from "node:assert/strict";
import {
  MiniMaxAdapter,
  miniMaxUsage,
} from "../packages/backend-adapters/minimax.ts";
import { miniMaxCreditQuota, QuotaService } from "../packages/core/quota.ts";
import {
  miniMaxEnvironment,
  runMiniMaxProcess,
} from "../packages/backend-adapters/minimax-client.ts";
import { locateClients } from "../packages/core/locator.ts";
import { validateConfig } from "../packages/core/config.ts";
import { isFailoverEligibleError } from "../packages/core/routing-pool.ts";
import { BackendError } from "../packages/backend-adapters/error.ts";

const usage = (raw: any) =>
  miniMaxUsage({
    usage: raw,
    usageSource: "completed_responses",
    usageIncomplete: false,
  });
test("MiniMax official counters include cache reads once in OpenCode input", () => {
  for (const [input, output, cached, total] of [
    [2354, 37, 256, 2647],
    [952, 38, 2560, 3550],
    [1093, 146, 3328, 4567],
  ]) {
    assert.deepEqual(
      usage({
        inputTokens: input,
        outputTokens: output,
        cacheReadTokens: cached,
        totalTokens: total,
      }),
      {
        inputTokens: input + cached,
        outputTokens: output,
        totalTokens: total,
        cachedInputTokens: cached,
        source: "minimax-client",
      },
    );
  }
  for (const raw of [
    { inputTokens: 1 },
    { inputTokens: 1, outputTokens: 2, totalTokens: 99 },
    { inputTokens: 1, outputTokens: 2, cacheReadTokens: -1 },
    { inputTokens: 1, outputTokens: 2, cacheReadTokens: "2" },
  ])
    assert.equal(usage(raw), null);
  assert.deepEqual(usage({ inputTokens: 1, outputTokens: 2, totalTokens: 3 }), {
    inputTokens: 1,
    outputTokens: 2,
    totalTokens: 3,
    source: "minimax-client",
  });
  assert.equal(
    miniMaxUsage({
      usage: { inputTokens: 1, outputTokens: 2 },
      usageSource: "analytics_fallback",
    }),
    null,
  );
  assert.equal(
    miniMaxUsage({
      usage: { inputTokens: 1, outputTokens: 2 },
      usageSource: "completed_responses",
      usageIncomplete: true,
    }),
    null,
  );
});
test("MiniMax credits prefer authoritative total and retain fractions without invented M Plan windows", async () => {
  const q = miniMaxCreditQuota({
    credits: { total: "791.601", purchased: "0", free: "791.601" },
    quotaState: "not-subscribed",
    checkedAt: "2026-12-04T01:00:00Z",
    identity: { email: "private" },
  });
  assert.equal(q.groups[0].credits?.availablePoints, 791.601);
  assert.equal(q.groups[0].credits?.breakdown?.[0].availablePoints, 0);
  assert.equal(q.groups[0].credits?.breakdown?.[1].availablePoints, 791.601);
  assert.deepEqual(q.groups[0].windows, []);
  assert.ok(!JSON.stringify(q).includes("private"));
  assert.deepEqual(miniMaxCreditQuota({ credits: {} }), { groups: [] });
  assert.deepEqual(
    miniMaxCreditQuota({ loginRequired: true, credits: { total: 0 } }),
    { groups: [] },
  );
  const out = await new QuotaService({
    "minimax-client": async () => q,
  }).report();
  assert.equal(
    out.backends.find((b) => b.backend === "minimax-client")?.status,
    "available",
  );
  assert.equal(out.inferencePerformed, false);
});
function fixture() {
  const calls: any[] = [];
  let fail = false,
    native = false,
    pending = false;
  const client: any = {
    models: async () => [{ id: "model" }, { id: "other" }],
    modelLimits: () => null,
    async run(
      model: string,
      prompt: string,
      sessionId: string | undefined,
      onEvent: (e: any) => void,
      signal?: AbortSignal,
    ) {
      calls.push({ model, prompt, sessionId });
      if (pending)
        await new Promise((_, reject) =>
          signal!.addEventListener("abort", () => reject(signal!.reason), {
            once: true,
          }),
        );
      if (fail) throw new BackendError("minimax_turn_failed", "incomplete");
      if (native)
        onEvent({ type: "item.started", item: { id: "t", type: "tool_call" } });
      onEvent({
        type: "item.started",
        item: { id: "r", type: "reasoning", contentDelta: "summary" },
      });
      onEvent({
        type: "item.completed",
        item: { id: "r", type: "reasoning", content: "summary" },
      });
      onEvent({
        type: "item.started",
        item: { id: "a", type: "agent_message", contentDelta: "答" },
      });
      onEvent({
        type: "item.updated",
        item: { id: "a", type: "agent_message", contentDelta: "案" },
      });
      onEvent({
        type: "item.completed",
        item: { id: "a", type: "agent_message", content: "答案" },
      });
      return {
        sessionId: sessionId ?? `session-${calls.length}`,
        output: "答案",
        usage: {
          inputTokens: 1093,
          outputTokens: 146,
          cacheReadTokens: 3328,
          totalTokens: 4567,
        },
        usageSource: "completed_responses",
        usageIncomplete: false,
      };
    },
  };
  return {
    calls,
    adapter: new MiniMaxAdapter(client),
    setFail: (v: boolean) => {
      fail = v;
    },
    setNative: (v: boolean) => {
      native = v;
    },
    setPending: (v: boolean) => {
      pending = v;
    },
  };
}
test("MiniMax forwards real reasoning and completed snapshots without duplicate text", async () => {
  const f = fixture(),
    body: string[] = [],
    reasoning: string[] = [];
  try {
    const result = await f.adapter.complete(
      "model",
      [{ role: "user", content: "hello" }],
      undefined,
      {
        onDelta: (s: string) => body.push(s),
        onReasoning: (s: string) => reasoning.push(s),
      },
    );
    assert.equal(body.join(""), "答案");
    assert.equal(reasoning.join(""), "summary");
    assert.equal(result.usage?.inputTokens, 4421);
    const hidden = await f.adapter.complete(
      "model",
      [{ role: "user", content: "hello" }],
      undefined,
      { reasoningSummary: "none" },
    );
    assert.equal(hidden.reasoning, "");
  } finally {
    f.adapter.dispose();
  }
});
test("MiniMax resumes only owner-scoped conversation prefixes and sends new history", async () => {
  const f = fixture(),
    h: any[] = [{ role: "user", content: "old unique input" }];
  try {
    const first = await f.adapter.complete("model", h, undefined, {
      execution: { sessionId: "owner-a" },
    });
    h.push(
      { role: "assistant", content: first.content },
      { role: "user", content: "new input" },
    );
    await f.adapter.complete("model", h, undefined, {
      execution: { sessionId: "owner-a" },
    });
    assert.equal(f.calls[1].sessionId, "session-1");
    assert.ok(!f.calls[1].prompt.includes("old unique input"));
  } finally {
    f.adapter.dispose();
  }
});
for (const change of [
  "owner",
  "model",
  "history",
  "workload",
  "anonymous",
  "protocol",
  "repair",
])
  test("MiniMax isolates sessions across " + change, async () => {
    const f = fixture(),
      h: any[] = [{ role: "user", content: "old" }];
    try {
      const first = await f.adapter.complete(
        "model",
        h,
        undefined,
        change === "anonymous" ? {} : { execution: { sessionId: "a" } },
      );
      h.push(
        { role: "assistant", content: first.content },
        { role: "user", content: "next" },
      );
      if (change === "history") h[0].content = "edited";
      await f.adapter.complete(
        change === "model" ? "other" : "model",
        h,
        undefined,
        change === "anonymous"
          ? {}
          : {
              execution: {
                sessionId: change === "owner" ? "b" : "a",
                kind: change === "workload" ? "title" : "normal",
              },
              ...(change === "protocol"
                ? { responseProtocol: { prefixInstruction: "different tools" } }
                : {}),
              ...(change === "repair"
                ? { responseProtocol: { repair: true } }
                : {}),
            },
      );
      assert.equal(f.calls[1].sessionId, undefined);
    } finally {
      f.adapter.dispose();
    }
  });
test("MiniMax rejects unverified capabilities and native tool execution before reusing a session", async () => {
  const f = fixture();
  try {
    for (const options of [
      { images: [{}] },
      { media: [{}] },
      { effort: "low" },
    ])
      await assert.rejects(
        () => f.adapter.complete("model", [], undefined, options),
        BackendError,
      );
    assert.equal(f.calls.length, 0);
    f.setNative(true);
    await assert.rejects(
      () =>
        f.adapter.complete(
          "model",
          [{ role: "user", content: "one" }],
          undefined,
          { execution: { sessionId: "a" } },
        ),
      /工具/,
    );
    f.setNative(false);
    await f.adapter.complete(
      "model",
      [
        { role: "user", content: "one" },
        { role: "user", content: "two" },
      ],
      undefined,
      { execution: { sessionId: "a" } },
    );
    assert.equal(f.calls[1].sessionId, undefined);
  } finally {
    f.adapter.dispose();
  }
});
test("MiniMax canceled turns are not reused and parallel tasks can launch independently", async () => {
  const f = fixture();
  try {
    const h: any[] = [{ role: "user", content: "one" }];
    await f.adapter.complete("model", h, undefined, {
      execution: { sessionId: "a" },
    });
    h.push(
      { role: "assistant", content: "答案" },
      { role: "user", content: "two" },
    );
    f.setPending(true);
    const c = new AbortController();
    const promise = f.adapter.complete("model", h, c.signal, {
      execution: { sessionId: "a" },
    });
    await new Promise((r) => setImmediate(r));
    c.abort(new BackendError("cancelled", "cancelled"));
    await assert.rejects(promise, /cancelled/);
    f.setPending(false);
    await Promise.all([
      f.adapter.complete("model", h, undefined, {
        execution: { sessionId: "a" },
      }),
      f.adapter.complete("model", h, undefined, {
        execution: { sessionId: "b" },
      }),
    ]);
    assert.ok(f.calls.slice(-2).every((c) => c.sessionId === undefined));
  } finally {
    f.adapter.dispose();
  }
});
test("MiniMax process sends prompt via stdin and decodes split UTF8 JSON events", async () => {
  const events: any[] = [];
  const code = `let s='';process.stdin.on('data',x=>s+=x);process.stdin.on('end',()=>{const b=Buffer.from(JSON.stringify({prompt:JSON.parse(s).prompt,args:process.argv.slice(1),text:'中文'})+'\\n');process.stdout.write(b.subarray(0,b.length-4));setTimeout(()=>process.stdout.end(b.subarray(b.length-4)),5)});`;
  await runMiniMaxProcess({
    command: process.execPath,
    args: ["-e", code],
    cwd: process.cwd(),
    input: JSON.stringify({ prompt: "private synthetic prompt" }),
    onEvent: (e) => events.push(e),
  });
  assert.equal(events[0].prompt, "private synthetic prompt");
  assert.deepEqual(events[0].args, []);
  assert.equal(events[0].text, "中文");
});
test("MiniMax process cancellation waits for actual child exit", async () => {
  const c = new AbortController();
  let pid = 0;
  const run = runMiniMaxProcess({
    command: process.execPath,
    args: [
      "-e",
      "process.on('SIGTERM',()=>setTimeout(()=>process.exit(0),120));console.log(JSON.stringify({pid:process.pid}));setInterval(()=>{},1000)",
    ],
    cwd: process.cwd(),
    signal: c.signal,
    onEvent: (e) => {
      pid = e.pid;
      c.abort(new BackendError("cancelled", "cancelled"));
    },
  });
  await assert.rejects(run, /cancelled/);
  assert.ok(pid > 0);
  assert.throws(() => process.kill(pid, 0));
});
test("MiniMax process sanitizes raw stderr and fails closed on malformed stream", async () => {
  await assert.rejects(
    () =>
      runMiniMaxProcess({
        command: process.execPath,
        args: [
          "-e",
          "console.error('401 secret-token-private');process.exit(1)",
        ],
        cwd: process.cwd(),
        onEvent: () => {},
      }),
    (e) =>
      e instanceof BackendError &&
      e.code === "minimax_login_required" &&
      !e.message.includes("secret"),
  );
  await assert.rejects(
    () =>
      runMiniMaxProcess({
        command: process.execPath,
        args: ["-e", "console.log('not json')"],
        cwd: process.cwd(),
        onEvent: () => {},
      }),
    /JSON/,
  );
});
test("MiniMax participates in central discovery, configuration and fallback without a backend concurrency cap", async () => {
  const path = "/user/bin/mcode";
  const found = locateClients(
    {},
    {
      platform: "linux",
      rootDir: "/root",
      env: { PATH: "/user/bin" },
      exists: (p) => p === path,
    },
  ).find((c) => c.id === "minimax-client");
  assert.equal(found?.source, "auto");
  assert.equal(found?.path, path);
  validateConfig({
    port: 18870,
    clients: { "minimax-client": { path } },
    aliases: {
      mini: { enabled: true, adapter: "minimax-client", model: "MiniMax-M3" },
    },
  });
  assert.equal(
    isFailoverEligibleError(
      new BackendError("minimax_login_required", "sign in"),
    ).eligible,
    true,
  );
  const env = await miniMaxEnvironment({
    HOME: "/owned",
    PATH: "/bin",
    HTTPS_PROXY: "http://localhost:9999",
    GATEWAY_API_KEY: "private",
    CORTEX_MINIMAX_REGION: "en",
  });
  assert.equal(env.HTTPS_PROXY, "http://localhost:9999");
  assert.equal(env.MAVIS_REGION, "en");
  assert.equal(env.GATEWAY_API_KEY, undefined);
});

test("MiniMax never discovers a project-bundled runtime or installs a missing CLI", () => {
  const bundled =
    "/root/data/runtimes/minimax-code/0.8.2/node_modules/@minimax-ai/code/cli.js";
  const result = locateClients(
    {},
    {
      platform: "linux",
      rootDir: "/root",
      env: { PATH: "/empty", HOME: "/user" },
      exists: (p) => p === bundled || p.endsWith("minimax-code"),
      readdir: () => {
        throw Error("MiniMax must not scan managed runtimes");
      },
    },
  ).find((c) => c.id === "minimax-client");
  assert.equal(result?.found, false);
  assert.equal(result?.path, null);
  assert.equal(result?.source, "not_found");
  assert.ok(result?.hint.includes("自行安装"));
});
test("MiniMax finds user-installed CLI on service paths and Windows npm entries", () => {
  for (const [platform, env, path] of [
    ["darwin", { PATH: "/usr/bin", HOME: "/owned" }, "/owned/.local/bin/mcode"],
    [
      "win32",
      {
        PATH: "C:/custom/npm;C:/Windows",
        APPDATA: "C:/Users/admin/AppData/Roaming",
      },
      "C:/custom/npm/node_modules/@minimax-ai/code/cli.js",
    ],
    [
      "win32",
      { PATH: "C:/Windows", APPDATA: "C:/Users/admin/AppData/Roaming" },
      "C:/Users/admin/AppData/Roaming/npm/node_modules/@minimax-ai/code/cli.js",
    ],
  ] as const) {
    const found = locateClients(
      {},
      { platform, env, exists: (p) => p === path },
    ).find((c) => c.id === "minimax-client");
    assert.equal(found?.path, path);
    assert.equal(found?.source, "auto");
  }
  const found = locateClients(
    { "minimax-client": { path: "/chosen/cli.js" } },
    {
      platform: "linux",
      env: { CORTEX_MINIMAX_CLI: "/env/mcode", PATH: "/user/bin" },
      exists: () => true,
    },
  ).find((c) => c.id === "minimax-client");
  assert.equal(found?.path, "/chosen/cli.js");
  assert.equal(found?.source, "override");
});

test("MiniMaxAdapter forwards declared effort and rejects unsupported effort", async () => {
  const seen: any[] = [];
  const client: any = {
    models: async () => [
      {
        id: "MiniMax-M4",
        reasoningEfforts: [
          { reasoningEffort: "low" },
          { reasoningEffort: "high" },
        ],
      },
      { id: "MiniMax-M3", reasoningEfforts: [] },
    ],
    modelLimits: () => null,
    async run(
      model: string,
      _prompt: string,
      _sessionId: string | undefined,
      onEvent: (e: any) => void,
      _signal?: AbortSignal,
      effort?: string,
    ) {
      seen.push({ model, effort });
      onEvent({
        type: "item.started",
        item: { id: "m1", type: "agent_message", contentDelta: "ok" },
      });
      onEvent({
        type: "item.completed",
        item: { id: "m1", type: "agent_message", content: "ok" },
      });
      return { sessionId: "s1", usage: null };
    },
  };
  const adapter = new MiniMaxAdapter(client);
  const res = await adapter.complete(
    "MiniMax-M4",
    [{ role: "user", content: "hi" }],
    undefined,
    { effort: "high" },
  );
  assert.equal(res.content, "ok");
  assert.deepEqual(seen, [{ model: "MiniMax-M4", effort: "high" }]);
  await assert.rejects(
    () =>
      adapter.complete(
        "MiniMax-M3",
        [{ role: "user", content: "hi" }],
        undefined,
        { effort: "high" },
      ),
    (e: any) => e.code === "unsupported_parameter",
  );
});

test("manual MiniMax refresh bypasses cache and surfaces login state", async () => {
  const { MiniMaxClient } =
    await import("../packages/backend-adapters/minimax-client.ts");
  const c = new MiniMaxClient();
  c.inspect = async (force = false) => {
    assert.equal(force, true);
    return { loginRequired: true } as any;
  };
  await assert.rejects(c.models(true), { code: "minimax_login_required" });
});
