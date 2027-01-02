import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import {
  AntigravityBackend,
  CodexBackend,
  LobsterAIBackend,
  WorkBuddyBackend,
} from "@cortex/backends";
import {
  CortexError,
  type Backend,
  type BackendAdmin,
  type CanonicalEvent,
  type ChannelRegistryReader,
  type ModelDescriptor,
} from "@cortex/contracts";
import { CheckinService, ModelCatalogService } from "@cortex/control-plane";
import { RoutingPipeline } from "@cortex/orchestrator";
import {
  EnvelopeSecretStore,
  MemorySecretStore,
  previewClientWrite,
  writeClientConfig,
} from "@cortex/platform";
import {
  autoMapCellsFromWords,
  createAnthropicSseEncoder,
  createCortexToolStreamParser,
  createOpenAIResponsesSseEncoder,
  decodeOpenAIResponsesRequest,
  encodeAnthropicMessage,
  encodeOpenAIResponsesResult,
  parseToolEnvelopeResponse,
} from "@cortex/protocol";
import {
  CheckinStore,
  ConfigStore,
  RequestStore,
  listCoreTables,
  openCortexDatabase,
} from "@cortex/storage";
import {
  buildCodeoRequestBody,
  streamCodeoAnthropicSse,
} from "../../packages/backends/src/families/phanthy/codeo-protocol.ts";
import { CodeoSessionHost } from "../../packages/backends/src/families/phanthy/codeo-host.ts";
import { streamOpenAIChatResponse } from "../../packages/backends/src/shared/sse-chat.ts";
import { startCortexGateway } from "../../apps/gateway/src/main.ts";

async function collect<T>(iter: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const x of iter) out.push(x);
  return out;
}

describe("Audit Tier 1 regressions", () => {
  it("Anthropic cached tokens round-trip without double-counting or under-counting", async () => {
    const sseBody = [
      `event: message_start\ndata: ${JSON.stringify({
        type: "message_start",
        message: {
          usage: {
            input_tokens: 10,
            cache_read_input_tokens: 5000,
            cache_creation_input_tokens: 200,
          },
        },
      })}\n\n`,
      `event: content_block_start\ndata: ${JSON.stringify({
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" },
      })}\n\n`,
      `event: content_block_delta\ndata: ${JSON.stringify({
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "ok" },
      })}\n\n`,
      `event: message_delta\ndata: ${JSON.stringify({
        type: "message_delta",
        delta: { stop_reason: "end_turn" },
        usage: { output_tokens: 30 },
      })}\n\n`,
      `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
    ].join("");

    const res = new Response(sseBody, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
    const events = await collect(streamCodeoAnthropicSse(res, new AbortController().signal));
    const usageEv = events.find((e) => e.type === "usage");
    assert.ok(usageEv && usageEv.type === "usage");
    assert.equal(usageEv.usage.promptTokens, 5210);
    assert.equal(usageEv.usage.cachedTokens, 5000);
    assert.equal(usageEv.usage.completionTokens, 30);
    assert.equal(usageEv.usage.totalTokens, 5240);

    // Non-streaming Anthropic encoder must subtract cachedTokens from inclusive promptTokens
    const encoded = encodeAnthropicMessage("msg_1", "route-a", events) as {
      usage: { input_tokens: number; output_tokens: number; cache_read_input_tokens: number };
    };
    assert.equal(encoded.usage.input_tokens, 210);
    assert.equal(encoded.usage.cache_read_input_tokens, 5000);
    assert.equal(encoded.usage.input_tokens + encoded.usage.cache_read_input_tokens, 5210);
    assert.equal(encoded.usage.output_tokens, 30);

    // Streaming Anthropic encoder must match non-streaming subtraction
    const enc = createAnthropicSseEncoder("msg_2", "route-a");
    let streamed = enc.start();
    for (const ev of events) streamed += enc.push(ev);
    streamed += enc.finish();
    assert.ok(streamed.includes('"input_tokens":210'));
    assert.ok(streamed.includes('"cache_read_input_tokens":5000'));
  });

  it("Tool envelope does not let unclosed <cortex_tool> in prose swallow a later real tool call", () => {
    const raw =
      '不要手动输出 <cortex_tool> 标签文本，直接走协议即可。\n<cortex_tool>{"name":"read","arguments":{"path":"a.ts"}}</cortex_tool>';

    const batch = parseToolEnvelopeResponse(raw, ["read"]);
    assert.equal(batch.calls.length, 1);
    assert.equal(batch.calls[0].name, "read");
    assert.deepEqual(JSON.parse(batch.calls[0].arguments), { path: "a.ts" });
    assert.ok(batch.text.includes("<cortex_tool>"));

    // Streaming parser across small chunk splits
    const sp = createCortexToolStreamParser(["read"]);
    const out = [];
    for (let i = 0; i < raw.length; i += 5) {
      out.push(...sp.push(raw.slice(i, i + 5)));
    }
    out.push(...sp.flush());
    const calls = out.filter((c) => c.type === "tool_call");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].type === "tool_call" ? calls[0].call.name : "", "read");

    // Unbalanced JSON brace after an unclosed prose tag still rescues real call on flush
    const unbalanced =
      'Example <cortex_tool>{broken\n<cortex_tool>{"name":"read","arguments":{"path":"b.ts"}}</cortex_tool>';
    const sp2 = createCortexToolStreamParser(["read"]);
    const out2 = [...sp2.push(unbalanced), ...sp2.flush()];
    const calls2 = out2.filter((c) => c.type === "tool_call");
    assert.equal(calls2.length, 1);
    assert.deepEqual(
      JSON.parse(calls2[0].type === "tool_call" ? calls2[0].call.arguments : "{}"),
      { path: "b.ts" },
    );
  });

  it("OpenAI Responses & Phanthy Codeo normalize tool_choice, effort, assistant+call merging, and response.incomplete", () => {
    const req = decodeOpenAIResponsesRequest({
      model: "r1",
      tool_choice: { type: "function", name: "ls" },
      tools: [{ type: "function", name: "ls", parameters: { type: "object" } }],
      input: [
        { type: "message", role: "user", content: "list files" },
        { type: "message", role: "assistant", content: "Checking..." },
        { type: "function_call", call_id: "fc_1", name: "ls", arguments: '{"dir":"."}' },
        { type: "function_call_output", call_id: "fc_1", output: "README.md" },
      ],
    });
    assert.deepEqual(req.toolChoice, { type: "function", function: { name: "ls" } });
    // Assistant text + function_call must merge into one assistant turn
    assert.equal(req.messages.length, 3);
    assert.equal(req.messages[1].role, "assistant");
    assert.equal(req.messages[1].content, "Checking...");
    assert.equal(req.messages[1].toolCalls?.length, 1);

    // Codeo /responses maps canonical toolChoice to flat format and passes reasoning.effort
    const respBody = buildCodeoRequestBody({
      protocol: "responses",
      resolved: {
        request: req,
        actualModel: "phano-5",
        resolvedEffortWord: "xhigh",
        preset: "enhanced",
        signal: new AbortController().signal,
      },
      systemPrompt: "sys",
      sessionId: "sess_1",
    });
    assert.deepEqual(respBody.tool_choice, { type: "function", name: "ls" });
    assert.deepEqual(respBody.reasoning, { effort: "xhigh" });

    // Codeo /messages maps canonical toolChoice to Anthropic tool_choice and passes output_config.effort
    const msgBody = buildCodeoRequestBody({
      protocol: "messages",
      resolved: {
        request: req,
        actualModel: "phana-5.6s",
        resolvedEffortWord: "high",
        preset: "enhanced",
        signal: new AbortController().signal,
      },
      systemPrompt: "sys",
      sessionId: "sess_1",
    });
    assert.deepEqual(msgBody.tool_choice, { type: "tool", name: "ls" });
    assert.deepEqual(msgBody.output_config, { effort: "high" });

    const msgOffBody = buildCodeoRequestBody({
      protocol: "messages",
      resolved: {
        request: req,
        actualModel: "phana-5.6s",
        resolvedEffortWord: "off",
        preset: "enhanced",
        signal: new AbortController().signal,
      },
      systemPrompt: "sys",
      sessionId: "sess_1",
    });
    assert.deepEqual(msgOffBody.thinking, { type: "disabled" });

    // Responses encoders emit response.incomplete + incomplete_details on length
    const lenEvents: CanonicalEvent[] = [
      { type: "text_delta", text: "partial" },
      { type: "done", finishReason: "length" },
    ];
    const nonStream = encodeOpenAIResponsesResult("resp_len", "r1", lenEvents) as {
      status: string;
      incomplete_details?: { reason: string };
    };
    assert.equal(nonStream.status, "incomplete");
    assert.deepEqual(nonStream.incomplete_details, { reason: "max_output_tokens" });

    const enc = createOpenAIResponsesSseEncoder("resp_len", "r1");
    let sse = enc.start();
    for (const ev of lenEvents) sse += enc.push(ev);
    sse += enc.finish();
    assert.ok(sse.includes("event: response.incomplete"));
    assert.ok(!sse.includes("event: response.completed"));
  });

  it("streamOpenAIChatResponse preserves length on non-SSE and allows reasoning-only truncated SSE", async () => {
    const jsonRes = new Response(
      JSON.stringify({
        choices: [{ message: { content: "cut off" }, finish_reason: "length" }],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
    const jsonEvs = await collect(
      streamOpenAIChatResponse(jsonRes, { strict: false, signal: new AbortController().signal }),
    );
    const doneJson = jsonEvs.find((e) => e.type === "done");
    assert.ok(doneJson && doneJson.type === "done");
    assert.equal(doneJson.finishReason, "length");

    const reasoningOnlySse = [
      `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "deep thought..." } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "length" }] })}\n\n`,
      "data: [DONE]\n\n",
    ].join("");
    const sseRes = new Response(reasoningOnlySse, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
    const sseEvs = await collect(
      streamOpenAIChatResponse(sseRes, { strict: true, signal: new AbortController().signal }),
    );
    assert.ok(sseEvs.some((e) => e.type === "reasoning_delta" && e.text === "deep thought..."));
    const doneSse = sseEvs.find((e) => e.type === "done");
    assert.ok(doneSse && doneSse.type === "done");
    assert.equal(doneSse.finishReason, "length");
  });

  it("Antigravity concurrency cap does NOT trigger global cooldown & session cache checks tools/preset", async () => {
    let createdSessions = 0;
    const prompts: string[] = [];
    let releaseFirst!: () => void;
    let firstTurn = true;

    const backend = new AntigravityBackend({
      maxActiveProcesses: 1,
      sessionFactory: async () => {
        createdSessions += 1;
        return {
          sessionId: `s_${createdSessions}`,
          availableModels: [{ id: "gemini-pro", name: "Gemini Pro" }],
          currentModelId: "gemini-pro",
          tierName: "Pro",
          isAlive: true,
          setModel: async () => {},
          prompt: async (blocks, opts) => {
            prompts.push(blocks[0]?.type === "text" ? blocks[0].text : "");
            if (firstTurn) {
              firstTurn = false;
              await new Promise<void>((r) => {
                releaseFirst = r;
              });
            }
            opts?.hooks?.onReasoning?.("thinking");
            return { content: "ok", reasoning: "thinking", stopReason: "end_turn", usage: null };
          },
          close: async () => {},
        };
      },
    });

    const db = openCortexDatabase(":memory:");
    try {
      const config = new ConfigStore(db);
      config.upsertChannelSetting("antigravity", { enabled: true });
      const reqStore = new RequestStore(db);
      const model: ModelDescriptor = {
        id: "gemini-pro",
        backendId: "antigravity",
        context: { contextTokens: 128000, maxOutputTokens: 8192, source: "catalog" },
        toolsHttp: false,
        effort: { mode: "none", nativeWords: [], cells: autoMapCellsFromWords([], "none") },
        source: "catalog",
      };
      const registry: ChannelRegistryReader = {
        list: () => [backend],
        get: (id) => (id === "antigravity" ? backend : undefined),
        getAdmin: (id) => (id === "antigravity" ? backend : undefined),
      };
      const catalog = new ModelCatalogService(registry, config);
      config.upsertModelOverride({
        backendId: "antigravity",
        modelId: "gemini-pro",
        contextTokens: 128000,
        maxOutputTokens: 8192,
        effortMapping: model.effort,
      });
      config.saveRoute({
        name: "agy-r",
        strategy: "order",
        toolPolicy: "enhanced",
        targets: [{ channelId: "antigravity", model: "gemini-pro", effort: "off" }],
      });

      const pipeline = new RoutingPipeline({ registry, config, catalog, requests: reqStore });

      // Start first request occupying the single process slot
      const p1 = pipeline.run(
        {
          protocol: "openai_chat",
          model: "agy-r",
          messages: [{ role: "user", content: "turn 1" }],
          stream: false,
          thinkingDisabled: true,
          callerSessionHint: "conv_tools_change",
        },
        new AbortController().signal,
      );
      await new Promise((r) => setTimeout(r, 30));

      // Second concurrent request hits maxActiveProcesses -> 503 session_pool_saturated, NOT global cooldown!
      await assert.rejects(
        () =>
          pipeline.run(
            {
              protocol: "openai_chat",
              model: "agy-r",
              messages: [{ role: "user", content: "concurrent" }],
              stream: false,
              thinkingDisabled: true,
            },
            new AbortController().signal,
          ),
        (err: unknown) => err instanceof CortexError && err.code === "session_pool_saturated",
      );
      assert.equal(pipeline.getCooldown("antigravity"), null, "local concurrency cap must not ban channel");

      releaseFirst();
      const r1 = await p1;
      await collect(r1.stream);
      assert.equal(createdSessions, 1);

      // Turn 2 with same sessionHint but NEW tools -> must invalidate cached session and re-inject tool envelope!
      const r2 = await pipeline.run(
        {
          protocol: "openai_chat",
          model: "agy-r",
          messages: [
            { role: "user", content: "turn 1" },
            { role: "assistant", content: "ok" },
            { role: "user", content: "now use tool" },
          ],
          tools: [{ name: "read", description: "read file" }],
          stream: false,
          thinkingDisabled: true,
          callerSessionHint: "conv_tools_change",
        },
        new AbortController().signal,
      );
      await collect(r2.stream);
      assert.equal(createdSessions, 2, "adding tools mid-conversation must open fresh session");
      assert.ok(prompts[1].includes("<cortex_tool>"));
    } finally {
      await backend.close();
      db.close();
    }
  });

  it("WorkBuddy probe recovers from dead warmRuntime & session cache checks toolsSignature", async () => {
    let runtimeSeq = 0;
    let firstAlive = true;
    const backend = new WorkBuddyBackend({
      region: "cn",
      secrets: new MemorySecretStore(),
      runtimeFactory: async () => {
        const mySeq = ++runtimeSeq;
        return {
          cwd: "/tmp/wb-mock",
          version: `1.0.${mySeq}`,
          cliAccountName: "tester",
          isAlive: () => (mySeq === 1 ? firstAlive : true),
          request: async (method, _params, _sig, onUpdate) => {
            if (method === "session/new") return { sessionId: `wb_${mySeq}` };
            if (method === "session/set_config_option") {
              return { configOptions: [{ id: "model", currentValue: "m1" }] };
            }
            if (method === "session/prompt") {
              onUpdate?.({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" } });
              return { stopReason: "end_turn" };
            }
            return {};
          },
          stop: async () => {},
        };
      },
    });

    try {
      const p1 = await backend.probe();
      assert.equal(p1.ok, true);
      assert.ok(p1.message?.includes("1.0.1"));

      // Simulate warm runtime dying silently
      firstAlive = false;
      const p2 = await backend.probe();
      assert.equal(p2.ok, true);
      assert.ok(p2.message?.includes("1.0.2"), "probe must respawn dead warmRuntime");

      // Execute turn 1 without tools, turn 2 with tools -> must open fresh runtime
      const beforeToolsSeq = runtimeSeq;
      await collect(
        backend.execute({
          request: {
            protocol: "openai_chat",
            model: "m1",
            messages: [{ role: "user", content: "hello" }],
            stream: true,
            thinkingDisabled: true,
            callerSessionHint: "wb_conv_1",
          },
          actualModel: "m1",
          resolvedEffortWord: null,
          preset: "enhanced",
          signal: new AbortController().signal,
        }),
      );
      await collect(
        backend.execute({
          request: {
            protocol: "openai_chat",
            model: "m1",
            messages: [
              { role: "user", content: "hello" },
              { role: "assistant", content: "hi" },
              { role: "user", content: "call read" },
            ],
            tools: [{ name: "read", description: "read" }],
            stream: true,
            thinkingDisabled: true,
            callerSessionHint: "wb_conv_1",
          },
          actualModel: "m1",
          resolvedEffortWord: null,
          preset: "enhanced",
          signal: new AbortController().signal,
        }),
      );
      assert.ok(runtimeSeq > beforeToolsSeq, "changing tools must not reuse WorkBuddy session");
    } finally {
      await backend.close();
    }
  });

  it("Codex supports enhanced tool envelope and aborts cleanly even if child ignores SIGTERM", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "cortex-codex-reg-"));
    try {
      const envScript = path.join(dir, "mock-codex-env.mjs");
      await writeFile(
        envScript,
        `
        import readline from "node:readline";
        const rl = readline.createInterface({ input: process.stdin });
        rl.on("line", (line) => {
          const msg = JSON.parse(line);
          if (msg.method === "thread/start") {
            process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { threadId: "t1" } }) + "\\n");
          } else if (msg.method === "turn/start") {
            process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { turnId: "u1" } }) + "\\n");
            process.stdout.write(JSON.stringify({
              jsonrpc: "2.0",
              method: "turn/delta",
              params: { text: 'Running <cortex_tool>{"name":"read","arguments":{"path":"x.ts"}}</cortex_tool>' }
            }) + "\\n");
            process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "turn/completed", params: {} }) + "\\n");
          }
        });
        `,
        "utf8",
      );

      const envBackend = new CodexBackend({ command: process.execPath, args: [envScript] });
      const evs = await collect(
        envBackend.execute({
          request: {
            protocol: "openai_chat",
            model: "gpt-5.3-codex",
            messages: [{ role: "user", content: "read x.ts" }],
            tools: [{ name: "read", description: "read file" }],
            stream: true,
            thinkingDisabled: false,
            cwd: dir,
          },
          actualModel: "gpt-5.3-codex",
          resolvedEffortWord: "high",
          preset: "enhanced",
          signal: new AbortController().signal,
        }),
      );
      const tc = evs.find((e) => e.type === "tool_call");
      assert.ok(tc && tc.type === "tool_call");
      assert.equal(tc.call.name, "read");

      // Stubborn child ignoring SIGTERM must NOT hang on abort
      const hangScript = path.join(dir, "mock-codex-hang.mjs");
      await writeFile(
        hangScript,
        `
        import readline from "node:readline";
        process.on("SIGTERM", () => {});
        const rl = readline.createInterface({ input: process.stdin });
        rl.on("line", (line) => {
          const msg = JSON.parse(line);
          if (msg.method === "thread/start") {
            process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { threadId: "t1" } }) + "\\n");
          } else if (msg.method === "turn/start") {
            process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { turnId: "u1" } }) + "\\n");
          }
        });
        `,
        "utf8",
      );
      const hangBackend = new CodexBackend({ command: process.execPath, args: [hangScript] });
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 120);
      const t0 = Date.now();
      await assert.rejects(
        () =>
          collect(
            hangBackend.execute({
              request: {
                protocol: "openai_chat",
                model: "gpt-5.3-codex",
                messages: [{ role: "user", content: "hang" }],
                stream: true,
                thinkingDisabled: false,
                cwd: dir,
              },
              actualModel: "gpt-5.3-codex",
              resolvedEffortWord: null,
              preset: "host",
              signal: ac.signal,
            }),
          ),
        (err: unknown) => err instanceof CortexError && err.code === "cancelled",
      );
      assert.ok(Date.now() - t0 < 4000, "Codex abort must not hang when child ignores SIGTERM");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("CodeoSessionHost isolates concurrent callers when Caller 1 aborts", async () => {
    let resolveFetch!: (res: Response) => void;
    let fetchStarted!: () => void;
    const fetchReady = new Promise<void>((r) => {
      fetchStarted = r;
    });
    const host = new CodeoSessionHost({
      fetchImpl: async (url) => {
        if (String(url).includes("/session?directory=")) {
          fetchStarted();
          return new Promise<Response>((r) => {
            resolveFetch = r;
          });
        }
        return new Response("{}", { status: 200 });
      },
    });
    (host as unknown as { ensureRunning: () => Promise<string> }).ensureRunning = async () =>
      "http://127.0.0.1:49999";

    try {
      const ac1 = new AbortController();
      const ac2 = new AbortController();
      const p1 = host.ensureSession({
        conversationKey: "conv_shared",
        workDir: "/tmp/a",
        model: "phana-5.6s",
        titleHint: "hello",
        baseUrlHint: "http://127.0.0.1:49999",
        signal: ac1.signal,
      });
      const p2 = host.ensureSession({
        conversationKey: "conv_shared",
        workDir: "/tmp/a",
        model: "phana-5.6s",
        titleHint: "hello",
        baseUrlHint: "http://127.0.0.1:49999",
        signal: ac2.signal,
      });

      await fetchReady;
      ac1.abort();
      await assert.rejects(() => p1, /abort|取消/i);

      resolveFetch(
        new Response(JSON.stringify({ id: "ses_abc12345" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
      const sid2 = await p2;
      assert.equal(sid2, "ses_abc12345");
    } finally {
      await host.close();
    }
  });

  it("LobsterAIBackend does not cache empty model catalog for 60s", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "cortex-lb-empty-"));
    try {
      const dbPath = path.join(tmp, "lobsterai.sqlite");
      const ldb = new DatabaseSync(dbPath);
      ldb.exec(`CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT)`);
      ldb
        .prepare("INSERT INTO kv (key, value) VALUES (?, ?)")
        .run("auth_tokens", JSON.stringify({ accessToken: "t1", userId: "u1" }));
      ldb.close();

      let calls = 0;
      const backend = new LobsterAIBackend({
        dataDir: tmp,
        fetchImpl: async () => {
          calls += 1;
          if (calls === 1) {
            return new Response(JSON.stringify({ code: 0, data: [] }), { status: 200 });
          }
          return new Response(
            JSON.stringify({
              code: 0,
              data: [{ modelId: "m-recovered", contextWindow: 128000 }],
            }),
            { status: 200 },
          );
        },
      });
      const first = await backend.listCatalogModels();
      assert.equal(first.length, 0);
      const second = await backend.listCatalogModels();
      assert.equal(second.length, 1);
      assert.equal(second[0].id, "m-recovered");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("TOML merger handles UTF-8 BOM, quoted # headers, triple-quote literals/comments, and concurrent writes", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "cortex-toml-reg-"));
    try {
      const tomlPath = path.join(dir, "config.toml");
      const bomContent =
        "\uFEFF" +
        [
          '# """ comment with triple quotes',
          'note = \'"""\'',
          "",
          '[projects."/path/with/c#"]',
          'trust_level = "trusted"',
          "",
          "[model_providers.cortex]",
          'name = "Cortex"',
          'base_url = "http://127.0.0.1:3425/v1"',
          'experimental_bearer_token = "old"',
          "",
        ].join("\n");
      await writeFile(tomlPath, bomContent, "utf8");

      const pv = await previewClientWrite({
        clientId: "codex",
        configPathOverride: tomlPath,
        providerKey: "cortex",
        providerName: "Cortex",
        baseUrl: "http://127.0.0.1:3425/v1",
        apiKey: "cx_new_key",
        routes: [{ name: "r1", label: "r1" }],
        primaryRoute: "r1",
        setAsDefault: true,
      });
      const count = (pv.previewText.match(/\[model_providers\.cortex\]/g) ?? []).length;
      assert.equal(count, 1, "must replace existing [model_providers.cortex] without duplicating");
      assert.ok(pv.previewText.includes('[projects."/path/with/c#"]'));

      // Concurrent writes to the same file must serialize cleanly without EEXIST
      const writes = await Promise.all([
        writeClientConfig({
          clientId: "codex",
          configPathOverride: tomlPath,
          providerKey: "cortex",
          providerName: "Cortex",
          baseUrl: "http://127.0.0.1:3425/v1",
          apiKey: "cx_k1",
          routes: [{ name: "r1", label: "r1" }],
          primaryRoute: "r1",
          setAsDefault: true,
        }),
        writeClientConfig({
          clientId: "codex",
          configPathOverride: tomlPath,
          providerKey: "cortex",
          providerName: "Cortex",
          baseUrl: "http://127.0.0.1:3425/v1",
          apiKey: "cx_k2",
          routes: [{ name: "r2", label: "r2" }],
          primaryRoute: "r2",
          setAsDefault: true,
        }),
      ]);
      assert.equal(writes.length, 2);
      const finalRaw = await readFile(tomlPath, "utf8");
      assert.equal((finalRaw.match(/\[model_providers\.cortex\]/g) ?? []).length, 1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("EnvelopeSecretStore rolls back in-memory cache on disk flush failure", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "cortex-sec-rb-"));
    try {
      const store = new EnvelopeSecretStore(path.join(dir, "secrets.vault"));
      await store.set("k1", "v1");
      assert.equal(await store.get("k1"), "v1");

      // Corrupt vaultPath into a directory or replace flush via prototype stub to force failure
      const origFlush = (store as unknown as { flush: () => Promise<void> }).flush;
      (store as unknown as { flush: () => Promise<void> }).flush = async () => {
        throw new Error("ENOSPC");
      };
      await assert.rejects(() => store.set("k1", "v2"), /ENOSPC/);
      assert.equal(await store.get("k1"), "v1", "set() must roll back cache on flush error");

      await assert.rejects(() => store.set("k2", "v2"), /ENOSPC/);
      assert.equal(await store.get("k2"), null, "new key must be removed on flush error");

      await assert.rejects(() => store.delete("k1"), /ENOSPC/);
      assert.equal(await store.get("k1"), "v1", "delete() must restore key on flush error");

      (store as unknown as { flush: () => Promise<void> }).flush = origFlush;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("CheckinService preserves confirmed claimed records against status/failed overwrites and drops dead tables on v1->v2 migration", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "cortex-mig-v2-"));
    try {
      // Simulate legacy v1 database with the 3 dead tables
      const dbPath = path.join(dir, "legacy.db");
      const rawDb = new DatabaseSync(dbPath);
      rawDb.exec(`
        CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, checksum TEXT NOT NULL, applied_at INTEGER NOT NULL);
        INSERT INTO schema_migrations VALUES (1, '001_init_core_tables', 'old', 1);
        CREATE TABLE workspace_roots (realpath TEXT PRIMARY KEY, label TEXT, added_at INTEGER NOT NULL);
        CREATE TABLE scope_grants (subject_type TEXT NOT NULL, subject_id TEXT NOT NULL, scope TEXT NOT NULL, granted_at INTEGER NOT NULL, revoked_at INTEGER, updated_at INTEGER NOT NULL, PRIMARY KEY (subject_type, subject_id, scope));
        CREATE TABLE quota_snapshots (channel_id TEXT NOT NULL, account_key TEXT NOT NULL, bucket_id TEXT NOT NULL, fetched_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, PRIMARY KEY (channel_id, account_key, bucket_id));
      `);
      rawDb.close();

      const migrated = openCortexDatabase(dbPath);
      const tables = listCoreTables(migrated);
      assert.ok(!tables.includes("workspace_roots"));
      assert.ok(!tables.includes("scope_grants"));
      assert.ok(!tables.includes("quota_snapshots"));
      migrated.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }

    const db = openCortexDatabase(":memory:");
    try {
      const config = new ConfigStore(db);
      const checkinStore = new CheckinStore(db);
      config.upsertChannelSetting("workbuddy-cn", { enabled: true, autoCheckin: true });

      let nextOutcome: "claimed" | "failed" | "available" = "claimed";
      const fakeBackend: Backend & BackendAdmin = {
        descriptor: {
          id: "workbuddy-cn",
          catalogId: "workbuddy-cn",
          name: "WorkBuddy CN",
          family: "ACP",
          singleton: true,
          supportedPresets: ["enhanced"],
          toolPolicies: ["envelope"],
          hostExec: false,
          nativeHttp: false,
          checkinMode: "auto",
          filterSelfSkills: false,
          icon: "workbuddy-cn.svg",
        },
        execute: async function* () {},
        probe: async () => ({ ok: true, latencyMs: 1 }),
        getAuthStatus: async () => ({ authenticated: true, accountLabel: "u" }),
        getQuota: async () => ({ type: "cycle", windows: [] }),
        listCatalogModels: async () => [],
        runCheckin: async () =>
          nextOutcome === "claimed"
            ? { status: "claimed", final: true, earnedPoints: 25, pointsBalance: 125 }
            : nextOutcome === "failed"
              ? { status: "failed", final: false, detail: { error: "network" } }
              : { status: "available", final: false },
      };
      const registry: ChannelRegistryReader = {
        list: () => [fakeBackend],
        get: (id) => (id === "workbuddy-cn" ? fakeBackend : undefined),
        getAdmin: (id) => (id === "workbuddy-cn" ? fakeBackend : undefined),
      };
      const svc = new CheckinService(registry, config, checkinStore);
      await svc.runForChannel("workbuddy-cn", { action: "claim" });
      assert.equal(svc.getStatusForChannel("workbuddy-cn").checkinStatus, "done");

      // Transient failure or status recheck must NOT wipe confirmed daily claim
      nextOutcome = "failed";
      await svc.runForChannel("workbuddy-cn", { action: "status" });
      const afterFail = svc.getStatusForChannel("workbuddy-cn");
      assert.equal(afterFail.checkinStatus, "done");
      assert.equal(afterFail.checkinReward, "+25 积分");

      nextOutcome = "available";
      await svc.runForChannel("workbuddy-cn", { action: "status" });
      assert.equal(svc.getStatusForChannel("workbuddy-cn").checkinStatus, "done");
    } finally {
      db.close();
    }
  });

  it("Admin API: custom OpenAI effort upgrades to mapped, route: prefix rejected, disabled key not duplicated, clearApiKey works, and disabled channels excluded from /v1/models", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "cortex-admin-reg-"));
    const opencodePath = path.join(dir, "opencode.jsonc");
    await writeFile(opencodePath, "{}\n", "utf8");
    const gw = await startCortexGateway({
      dataDir: dir,
      port: 0,
      useMemorySecrets: true,
      clientConfigPaths: { opencode: opencodePath },
      enableAutoCheckinScheduler: false,
    });
    const base = `http://127.0.0.1:${gw.port}`;
    const hdr = {
      "content-type": "application/json",
      "x-cortex-admin-session": gw.adminSession,
      origin: base,
    };

    try {
      // 1. Reject route:-prefixed route name cleanly with 400 (not 500 or ghost row)
      const badRoute = await fetch(`${base}/admin/api/routes`, {
        method: "POST",
        headers: hdr,
        body: JSON.stringify({
          name: "route:bad",
          strategy: "order",
          toolPolicy: "enhanced",
          targets: [{ channelId: "codex", model: "gpt-5.3-codex", effort: "high" }],
        }),
      });
      assert.equal(badRoute.status, 400);

      // 2. Custom OpenAI channel: add model with effortMode="none" + filled cells -> auto-upgrades to "mapped"
      const addCh = await fetch(`${base}/admin/api/channels`, {
        method: "POST",
        headers: hdr,
        body: JSON.stringify({
          catalogId: "openai-custom",
          name: "my-oa",
          baseUrl: "https://example.invalid/v1",
          apiKey: "sk-test-1",
          effortFieldPath: "reasoning_effort",
        }),
      });
      assert.equal(addCh.status, 201);
      const chId = ((await addCh.json()) as { id: string }).id;

      const addModel = await fetch(`${base}/admin/api/models`, {
        method: "POST",
        headers: hdr,
        body: JSON.stringify({
          channelId: chId,
          id: "custom-thinker",
          contextTokens: 200000,
          maxOutputTokens: 16384,
          effortMode: "none",
          nativeWords: [],
          cells: {
            low: { value: "low", exact: true },
            medium: { value: "medium", exact: true },
            high: { value: "high", exact: true },
            max: { value: "high", exact: false },
            off: { value: null, exact: false },
          },
        }),
      });
      assert.equal(addModel.status, 201);
      const modelsRes = (await (await fetch(`${base}/admin/api/models`, { headers: hdr })).json()) as {
        items: Array<{ id: string; channelId: string; effortMode: string }>;
      };
      const added = modelsRes.items.find((m) => m.channelId === chId && m.id === "custom-thinker");
      assert.equal(added?.effortMode, "mapped");

      // 3. { clearApiKey: true } alone succeeds and removes stored keyRef from SQLite
      const clr = await fetch(`${base}/admin/api/channels/${encodeURIComponent(chId)}/settings`, {
        method: "PUT",
        headers: hdr,
        body: JSON.stringify({ clearApiKey: true }),
      });
      assert.equal(clr.status, 200);
      const checkDb = openCortexDatabase(path.join(dir, "cortex.sqlite"));
      try {
        const oaRow = new ConfigStore(checkDb).listOpenAIInstances().find((x) => x.id === chId);
        assert.equal(oaRow?.keyRef, null, "clearApiKey alone must clear keyRef");
      } finally {
        checkDb.close();
      }

      // 4. Create two routes: r-main (enabled) and r-off (disabled), connect OpenCode with only r-main
      const addCh2 = await fetch(`${base}/admin/api/channels`, {
        method: "POST",
        headers: hdr,
        body: JSON.stringify({
          catalogId: "openai-custom",
          name: "small-ch",
          baseUrl: "https://small.invalid/v1",
          apiKey: "sk-small",
        }),
      });
      const smallChId = ((await addCh2.json()) as { id: string }).id;
      await fetch(`${base}/admin/api/models`, {
        method: "POST",
        headers: hdr,
        body: JSON.stringify({
          channelId: smallChId,
          id: "tiny-m",
          contextTokens: 32000,
          maxOutputTokens: 4096,
          effortMode: "none",
        }),
      });
      // Disable small-ch -> /v1/models for route referencing both channels must report 200000, not 32000!
      await fetch(`${base}/admin/api/channels/${encodeURIComponent(smallChId)}/settings`, {
        method: "PUT",
        headers: hdr,
        body: JSON.stringify({ enabled: false }),
      });
      await fetch(`${base}/admin/api/routes`, {
        method: "POST",
        headers: hdr,
        body: JSON.stringify({
          name: "r-main",
          strategy: "order",
          toolPolicy: "enhanced",
          targets: [
            { channelId: chId, model: "custom-thinker", effort: "high" },
            { channelId: smallChId, model: "tiny-m", effort: "off" },
          ],
        }),
      });
      await fetch(`${base}/admin/api/routes`, {
        method: "POST",
        headers: hdr,
        body: JSON.stringify({
          name: "r-disabled",
          strategy: "order",
          toolPolicy: "enhanced",
          enabled: false,
          targets: [{ channelId: chId, model: "custom-thinker", effort: "high" }],
        }),
      });

      // Write OpenCode config
      const wr = await fetch(`${base}/admin/api/clients/opencode/write-config`, {
        method: "POST",
        headers: hdr,
        body: JSON.stringify({
          syncedRoutes: ["r-main", "r-disabled"],
          primaryRoute: "r-main",
          setAsDefault: true,
        }),
      });
      assert.equal(wr.status, 200);
      const ocJson = JSON.parse(await readFile(opencodePath, "utf8")) as {
        provider: { cortex: { models: Record<string, { limit?: { context?: number } }> } };
      };
      assert.ok(ocJson.provider.cortex.models["r-main"]);
      assert.equal(ocJson.provider.cortex.models["r-disabled"], undefined, "disabled route must not sync");
      assert.equal(
        ocJson.provider.cortex.models["r-main"].limit?.context,
        200000,
        "disabled channel must not lower advertised context limit",
      );

      // 5. Disable OpenCode API key -> modifying a route must NOT mint a duplicate enabled key!
      const keysBeforeRes = (await (await fetch(`${base}/admin/api/keys`, { headers: hdr })).json()) as {
        items: Array<{ id: string; name: string; enabled: boolean }>;
      };
      const keysBefore = keysBeforeRes.items.filter((k) => k.name === "OpenCode");
      assert.equal(keysBefore.length, 1);
      await fetch(`${base}/admin/api/keys/${encodeURIComponent(keysBefore[0].id)}`, {
        method: "PUT",
        headers: hdr,
        body: JSON.stringify({ enabled: false }),
      });
      await fetch(`${base}/admin/api/routes/r-main`, {
        method: "PUT",
        headers: hdr,
        body: JSON.stringify({ strategy: "smart" }),
      });
      const keysAfterRes = (await (await fetch(`${base}/admin/api/keys`, { headers: hdr })).json()) as {
        items: Array<{ id: string; name: string; enabled: boolean }>;
      };
      const keysAfter = keysAfterRes.items.filter((k) => k.name === "OpenCode");
      assert.equal(keysAfter.length, 1, "disabled client key must never be silently duplicated");
      assert.equal(keysAfter[0].enabled, false);

      // 6. GET /v1/models (using a fresh enabled key) must exclude disabled small-ch from r-main context_window
      const createdKeyRes = (await (
        await fetch(`${base}/admin/api/keys`, {
          method: "POST",
          headers: hdr,
          body: JSON.stringify({ name: "tester" }),
        })
      ).json()) as { fullKey: string };
      const v1ModelsRes = (await (
        await fetch(`${base}/v1/models`, {
          headers: { authorization: `Bearer ${createdKeyRes.fullKey}` },
        })
      ).json()) as { data: Array<{ id: string; context_window?: number }> };
      const rMainModel = v1ModelsRes.data.find((m) => m.id === "r-main");
      assert.equal(rMainModel?.context_window, 200000);
      assert.equal(
        v1ModelsRes.data.find((m) => m.id === "r-disabled"),
        undefined,
      );
    } finally {
      await gw.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("P0 Privacy cache stability: same session produces byte-identical historical prefix, different sessions/users stay isolated, and restore map is strictly per-request", async () => {
    const db = openCortexDatabase(":memory:");
    try {
      const config = new ConfigStore(db);
      const requests = new RequestStore(db);
      config.upsertChannelSetting("fake-ch", { enabled: true });
      const sentPayloads: string[][] = [];
      let nextReply = "ok";

      const backend: Backend & BackendAdmin = {
        descriptor: {
          id: "fake-ch",
          catalogId: "fake-ch",
          name: "Fake",
          family: "HTTP",
          singleton: true,
          supportedPresets: ["enhanced"],
          toolPolicies: ["nativeHttp"],
          hostExec: false,
          nativeHttp: true,
          checkinMode: "none",
          filterSelfSkills: false,
          icon: "openai.svg",
        },
        execute: async function* (resolved) {
          sentPayloads.push(
            resolved.request.messages.map((m) => (typeof m.content === "string" ? m.content : "")),
          );
          const reply = nextReply === "echo_last"
            ? String(resolved.request.messages[resolved.request.messages.length - 1]?.content ?? "")
            : nextReply;
          yield { type: "text_delta", text: reply };
          yield { type: "done", finishReason: "stop" };
        },
        probe: async () => ({ ok: true, latencyMs: 1 }),
        getAuthStatus: async () => ({ authenticated: true, accountLabel: "test" }),
        getQuota: async () => ({ type: "cycle", windows: [] }),
        listCatalogModels: async () => [],
      };

      const registry: ChannelRegistryReader = {
        list: () => [backend],
        get: (id) => (id === "fake-ch" ? backend : undefined),
        getAdmin: (id) => (id === "fake-ch" ? backend : undefined),
      };
      const catalog = new ModelCatalogService(registry, config);
      config.upsertModelOverride({
        backendId: "fake-ch",
        modelId: "m1",
        contextTokens: 200000,
        maxOutputTokens: 16384,
        effortMapping: { mode: "none", nativeWords: [], cells: autoMapCellsFromWords([], "none") },
      });
      config.saveRoute({
        name: "priv-r",
        strategy: "order",
        toolPolicy: "enhanced",
        targets: [{ channelId: "fake-ch", model: "m1", effort: "off" }],
      });

      const pipeline = new RoutingPipeline({ registry, config, catalog, requests });
      const secretMsg = "Author: alice@example.com api_key=sk-supersecret1234567890";

      // Turn 1 of Session A (User 1)
      nextReply = "echo_last";
      const t1 = await pipeline.run(
        {
          protocol: "openai_chat",
          model: "priv-r",
          messages: [
            { role: "user", content: "Start investigation A" },
            { role: "user", content: secretMsg },
          ],
          stream: true,
          thinkingDisabled: true,
          callerSessionHint: "ses_alpha",
        },
        new AbortController().signal,
        { apiKeyId: "key_user_1" },
      );
      const t1Evs = await collect(t1.stream);
      const t1Text = t1Evs.filter((e) => e.type === "text_delta").map((e) => e.text).join("");
      assert.equal(t1Text, secretMsg, "response must restore plaintext cleanly");

      // Turn 2 of Session A (User 1): append history -> prefix MUST be byte-for-byte identical!
      nextReply = "follow-up ok";
      const t2 = await pipeline.run(
        {
          protocol: "openai_chat",
          model: "priv-r",
          messages: [
            { role: "user", content: "Start investigation A" },
            { role: "user", content: secretMsg },
            { role: "assistant", content: t1Text },
            { role: "user", content: "Summarize findings" },
          ],
          stream: true,
          thinkingDisabled: true,
          callerSessionHint: "ses_alpha",
        },
        new AbortController().signal,
        { apiKeyId: "key_user_1" },
      );
      await collect(t2.stream);

      const t1Masked = sentPayloads[0][1];
      const t2MaskedHistory = sentPayloads[1][1];
      const t2MaskedAssistant = sentPayloads[1][2];
      assert.ok(t1Masked.includes("cx1:email:"));
      assert.ok(t1Masked.includes("cx1:api_key_token:"));
      assert.ok(!t1Masked.includes("alice@example.com"));
      assert.equal(t2MaskedHistory, t1Masked, "Turn 2 historical prefix must stay byte-identical to Turn 1 for KV cache");
      assert.equal(t2MaskedAssistant, t1Masked, "Assistant message referencing same secret must use same stable placeholder");

      // Different session (Session B, same User 1) -> MUST generate different placeholders
      const tB = await pipeline.run(
        {
          protocol: "openai_chat",
          model: "priv-r",
          messages: [
            { role: "user", content: "Start investigation B" },
            { role: "user", content: secretMsg },
          ],
          stream: true,
          thinkingDisabled: true,
          callerSessionHint: "ses_beta",
        },
        new AbortController().signal,
        { apiKeyId: "key_user_1" },
      );
      await collect(tB.stream);
      assert.notEqual(sentPayloads[2][1], t1Masked, "different session must be isolated with distinct placeholders");

      // Different API key (User 2, even with identical sessionHint!) -> MUST generate different placeholders
      const tU2 = await pipeline.run(
        {
          protocol: "openai_chat",
          model: "priv-r",
          messages: [
            { role: "user", content: "Start investigation A" },
            { role: "user", content: secretMsg },
          ],
          stream: true,
          thinkingDisabled: true,
          callerSessionHint: "ses_alpha",
        },
        new AbortController().signal,
        { apiKeyId: "key_user_2" },
      );
      await collect(tU2.stream);
      assert.notEqual(sentPayloads[3][1], t1Masked, "different API key/user must be cryptographically isolated");

      // Per-request-only restore map: Turn 3 of Session A WITHOUT secretMsg must NOT restore leaked placeholder from Turn 1
      nextReply = `leaked ${t1Masked}`;
      const t3 = await pipeline.run(
        {
          protocol: "openai_chat",
          model: "priv-r",
          messages: [{ role: "user", content: "No secrets in this request" }],
          stream: true,
          thinkingDisabled: true,
          callerSessionHint: "ses_alpha",
        },
        new AbortController().signal,
        { apiKeyId: "key_user_1" },
      );
      const t3Text = (await collect(t3.stream))
        .filter((e) => e.type === "text_delta")
        .map((e) => e.text)
        .join("");
      assert.ok(!t3Text.includes("alice@example.com"), "restore map must NEVER retain plaintext across requests");
    } finally {
      db.close();
    }
  });

  it("P1 Output exhaustion: truncated tool-call stream preserves finish_reason=length and pipeline logs truncated=true without 502", async () => {
    const truncatedToolSse = [
      `data: ${JSON.stringify({
        choices: [
          {
            delta: {
              reasoning_content: "thinking deeply...",
              tool_calls: [{ index: 0, id: "call_cut", type: "function", function: { name: "save_report", arguments: '{"body":"huge...' } }],
            },
          },
        ],
      })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "length" }] })}\n\n`,
      "data: [DONE]\n\n",
    ].join("");
    const res = new Response(truncatedToolSse, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
    const evs = await collect(
      streamOpenAIChatResponse(res, { strict: true, signal: new AbortController().signal }),
    );
    const doneEv = evs.find((e) => e.type === "done");
    assert.ok(doneEv && doneEv.type === "done");
    assert.equal(doneEv.finishReason, "length", "length truncation must NEVER be overwritten to tool_calls");

    // End-to-end through RoutingPipeline: reasoning-only length exhaustion returns 200 & logs truncated=true (not 502!)
    const db = openCortexDatabase(":memory:");
    try {
      const config = new ConfigStore(db);
      const requests = new RequestStore(db);
      config.upsertChannelSetting("len-ch", { enabled: true });
      const backend: Backend & BackendAdmin = {
        descriptor: {
          id: "len-ch",
          catalogId: "len-ch",
          name: "Len",
          family: "HTTP",
          singleton: true,
          supportedPresets: ["enhanced"],
          toolPolicies: ["nativeHttp"],
          hostExec: false,
          nativeHttp: true,
          checkinMode: "none",
          filterSelfSkills: false,
          icon: "openai.svg",
        },
        execute: async function* () {
          yield { type: "reasoning_delta", text: "spent all 16384 output tokens thinking" };
          yield { type: "usage", usage: { promptTokens: 50000, completionTokens: 16384, totalTokens: 66384 } };
          yield { type: "done", finishReason: "length" };
        },
        probe: async () => ({ ok: true, latencyMs: 1 }),
        getAuthStatus: async () => ({ authenticated: true, accountLabel: "test" }),
        getQuota: async () => ({ type: "cycle", windows: [] }),
        listCatalogModels: async () => [],
      };
      const registry: ChannelRegistryReader = {
        list: () => [backend],
        get: (id) => (id === "len-ch" ? backend : undefined),
        getAdmin: (id) => (id === "len-ch" ? backend : undefined),
      };
      const catalog = new ModelCatalogService(registry, config);
      config.upsertModelOverride({
        backendId: "len-ch",
        modelId: "m1",
        contextTokens: 200000,
        maxOutputTokens: 16384,
        effortMapping: { mode: "none", nativeWords: [], cells: autoMapCellsFromWords([], "none") },
      });
      config.saveRoute({
        name: "len-r",
        strategy: "order",
        toolPolicy: "enhanced",
        targets: [{ channelId: "len-ch", model: "m1", effort: "off" }],
      });
      const pipeline = new RoutingPipeline({ registry, config, catalog, requests });
      const run = await pipeline.run(
        {
          protocol: "openai_chat",
          model: "len-r",
          messages: [{ role: "user", content: "write huge report" }],
          stream: true,
          thinkingDisabled: true,
        },
        new AbortController().signal,
      );
      const out = await collect(run.stream);
      const outDone = out.find((e) => e.type === "done");
      assert.ok(outDone && outDone.type === "done");
      assert.equal(outDone.finishReason, "length");

      const logged = requests.list({ limit: 5 }).items[0];
      assert.equal(logged.status, "ok");
      assert.equal(logged.decision.finishReason, "length");
      assert.equal(logged.decision.truncated, true);
    } finally {
      db.close();
    }
  });
});
