import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AntigravityBackend } from "@cortex/backends";
import { CortexError, type CanonicalEvent } from "@cortex/contracts";
import { negotiateCandidate } from "@cortex/orchestrator";
import {
  groupAgyModelsToDescriptors,
  normalizeAgyUsage,
  parseAgyLoginStatus,
  parseAgyModelsOutput,
  parseAgyUsageOutput,
  type AgyAcpSessionLike,
  type AgyPromptBlock,
  type AgyRawModelEntry,
} from "../../packages/backends/src/families/antigravity/acp-runtime.ts";

const SAMPLE_MODELS_OUTPUT = [
  "\x1b[2K\r⠋ Fetching available models...\r⠙ Fetching available models...",
  "gemini-4-neon-high            Gemini Neon (High)",
  "gemini-4-neon-xhigh           Gemini Neon (XHigh)",
  "gemini-4-neon-medium          Gemini Neon (Medium)",
  "gemini-4-neon-low             Gemini Neon (Low)",
  "gemini-pro-orchestrator-neon  Orchestrator (Neon)",
  "gemini-pro-orchestrator       Orchestrator (Carbon)",
  "claude-opus-5-5-low           Claude Opus 5.5 (Low)",
  "claude-opus-5-5-medium        Claude Opus 5.5 (Medium)",
  "claude-opus-5-5-high          Claude Opus 5.5 (High)",
].join("\n");

const SAMPLE_USAGE_OUTPUT = [
  "⠋ Fetching usage...",
  "Quota:",
  "Gemini Models          Weekly Limit Remaining     36%   2027-01-03 06:42 CST",
  "Gemini Models          Five Hour Limit Remaining  21%   2026-12-30 02:13 CST",
  "Claude and GPT models  Weekly Limit Remaining     25%   2026-12-31 17:34 CST",
  "Claude and GPT models  Five Hour Limit Remaining  100%",
].join("\n");

function makeFakeSession(
  opts: {
    sessionId?: string;
    availableModels?: AgyRawModelEntry[];
    currentModelId?: string;
    prompt?: (
      blocks: AgyPromptBlock[],
      options?: {
        modelId?: string;
        signal?: AbortSignal;
        hooks?: {
          onDelta?: (chunk: string) => void;
          onReasoning?: (chunk: string) => void;
          onUsage?: (u: { promptTokens: number; completionTokens: number; totalTokens: number; cachedTokens?: number }) => void;
        };
      },
    ) => Promise<{
      content: string;
      reasoning: string;
      stopReason: string;
      usage: { promptTokens: number; completionTokens: number; totalTokens: number; cachedTokens?: number } | null;
    }>;
  } = {},
): AgyAcpSessionLike & { closedCount: number; promptCalls: Array<{ blocks: AgyPromptBlock[]; modelId?: string }> } {
  let alive = true;
  let currentModelId = opts.currentModelId ?? "gemini-4-neon-high";
  const promptCalls: Array<{ blocks: AgyPromptBlock[]; modelId?: string }> = [];
  const fake = {
    sessionId: opts.sessionId ?? "agy-sess-1",
    availableModels: opts.availableModels ?? [
      { id: "gemini-4-neon-low", name: "Gemini Neon (Low)" },
      { id: "gemini-4-neon-medium", name: "Gemini Neon (Medium)" },
      { id: "gemini-4-neon-high", name: "Gemini Neon (High)" },
      { id: "gemini-4-neon-xhigh", name: "Gemini Neon (XHigh)" },
    ],
    get currentModelId() {
      return currentModelId;
    },
    tierName: "Google AI Pro",
    get isAlive() {
      return alive;
    },
    closedCount: 0,
    promptCalls,
    async setModel(modelId: string) {
      currentModelId = modelId;
    },
    async prompt(blocks: AgyPromptBlock[], options?: {
      modelId?: string;
      signal?: AbortSignal;
      hooks?: {
        onDelta?: (chunk: string) => void;
        onReasoning?: (chunk: string) => void;
        onUsage?: (u: { promptTokens: number; completionTokens: number; totalTokens: number; cachedTokens?: number }) => void;
      };
    }) {
      promptCalls.push({ blocks, modelId: options?.modelId });
      if (opts.prompt) return opts.prompt(blocks, options);
      options?.hooks?.onReasoning?.("思考一下。");
      options?.hooks?.onDelta?.("你好");
      const usage = { promptTokens: 120, completionTokens: 20, totalTokens: 140, cachedTokens: 64 };
      options?.hooks?.onUsage?.(usage);
      return { content: "你好", reasoning: "思考一下。", stopReason: "end_turn", usage };
    },
    async close() {
      alive = false;
      fake.closedCount += 1;
    },
  };
  return fake;
}

describe("Antigravity CLI ACP adapter", () => {
  it("parses login status for authenticated and unauthenticated exits", () => {
    const ok = parseAgyLoginStatus("Signed in as alice@gmail.com (Google OAuth).\n", "", true);
    assert.equal(ok.authenticated, true);
    assert.equal(ok.email, "alice@gmail.com");
    assert.equal(ok.method, "Google OAuth");
    assert.equal(ok.accountLabel, "alice@gmail.com · Google OAuth");

    const fallbackOk = parseAgyLoginStatus("OK", "", true);
    assert.equal(fallbackOk.authenticated, true);
    assert.equal(fallbackOk.accountLabel, "本机 agy 已登录");

    const bad = parseAgyLoginStatus("", "Not logged in", false);
    assert.equal(bad.authenticated, false);
    assert.match(bad.accountLabel, /agy login/);
  });

  it("parses 4-window agy usage output with usedPct=100-remaining and 5h ordered before 周", () => {
    const q = parseAgyUsageOutput(SAMPLE_USAGE_OUTPUT);
    assert.equal(q.type, "cycle");
    if (q.type !== "cycle") throw new Error("expected cycle quota");
    assert.equal(q.windows.length, 4);

    assert.equal(q.windows[0].label, "Gemini 5h");
    assert.equal(q.windows[0].usedPct, 79);
    assert.equal(q.windows[0].resetText, "12-30 02:13 重置");
    assert.equal(q.windows[0].resetAtMs, Date.parse("2026-12-30T02:13:00+08:00"));

    assert.equal(q.windows[1].label, "Gemini 周");
    assert.equal(q.windows[1].usedPct, 64);
    assert.equal(q.windows[1].resetText, "01-03 06:42 重置");

    assert.equal(q.windows[2].label, "Claude/GPT 5h");
    assert.equal(q.windows[2].usedPct, 0);
    assert.equal(q.windows[2].resetText, "");
    assert.equal(q.windows[2].resetAtMs, undefined);

    assert.equal(q.windows[3].label, "Claude/GPT 周");
    assert.equal(q.windows[3].usedPct, 75);
    assert.equal(q.windows[3].resetText, "12-31 17:34 重置");
  });

  it("parses agy models output and groups effort suffixes into modelSuffix vs fixed", () => {
    const raw = parseAgyModelsOutput(SAMPLE_MODELS_OUTPUT);
    assert.equal(raw.length, 9);
    const descs = groupAgyModelsToDescriptors(raw, "antigravity");
    assert.equal(descs.length, 4);

    const neon = descs.find((d) => d.id === "gemini-4-neon")!;
    assert.equal(neon.backendId, "antigravity");
    assert.equal(neon.toolsHttp, false);
    assert.equal(neon.effort.mode, "modelSuffix");
    assert.deepEqual(neon.effort.nativeWords, ["low", "medium", "high", "xhigh"]);
    assert.equal(neon.effort.cells.max.value, "xhigh");
    assert.equal(neon.effort.cells.max.exact, true);

    const opus = descs.find((d) => d.id === "claude-opus-5-5")!;
    assert.equal(opus.effort.mode, "modelSuffix");
    assert.deepEqual(opus.effort.nativeWords, ["low", "medium", "high"]);
    assert.equal(opus.effort.cells.max.value, "high");
    assert.equal(opus.effort.cells.max.exact, false);

    const orch = descs.find((d) => d.id === "gemini-pro-orchestrator-neon")!;
    assert.equal(orch.effort.mode, "fixed");
    assert.deepEqual(orch.effort.nativeWords, []);
  });

  it("normalizes agy turnUsage with uncached input + cachedReadTokens", () => {
    const u = normalizeAgyUsage({
      inputTokens: 300,
      cachedReadTokens: 700,
      outputTokens: 150,
      thoughtTokens: 40,
    });
    assert.deepEqual(u, {
      promptTokens: 1000,
      completionTokens: 150,
      totalTokens: 1150,
      cachedTokens: 700,
    });
    assert.equal(normalizeAgyUsage({}), null);
  });

  it("streams reasoning_delta and text_delta live in plain mode", async () => {
    const backend = new AntigravityBackend({
      sessionFactory: async () =>
        makeFakeSession({
          async prompt(_blocks, opts) {
            opts?.hooks?.onReasoning?.("Step 1. ");
            opts?.hooks?.onDelta?.("Hello ");
            opts?.hooks?.onDelta?.("World");
            const usage = { promptTokens: 50, completionTokens: 10, totalTokens: 60 };
            opts?.hooks?.onUsage?.(usage);
            return {
              content: "Hello World",
              reasoning: "Step 1. ",
              stopReason: "end_turn",
              usage,
            };
          },
        }),
    });

    const events: CanonicalEvent[] = [];
    for await (const ev of backend.execute({
      request: {
        protocol: "openai_chat",
        model: "gemini-4-neon",
        messages: [{ role: "user", content: "hi" }],
        stream: true,
        thinkingDisabled: false,
      },
      actualModel: "gemini-4-neon-high",
      resolvedEffortWord: null,
      preset: "enhanced",
      signal: new AbortController().signal,
    })) {
      events.push(ev);
    }

    assert.deepEqual(
      events.map((e) => e.type),
      ["reasoning_delta", "text_delta", "text_delta", "usage", "done"],
    );
    assert.equal(events[0].type === "reasoning_delta" ? events[0].text : "", "Step 1. ");
    assert.equal(events[1].type === "text_delta" ? events[1].text : "", "Hello ");
    assert.equal(events[2].type === "text_delta" ? events[2].text : "", "World");
  });

  it("streams reasoning_delta before tool-envelope resolves and parses tool_call", async () => {
    let sawReasoningBeforeResolve = false;
    let resolvePrompt!: (v: {
      content: string;
      reasoning: string;
      stopReason: string;
      usage: { promptTokens: number; completionTokens: number; totalTokens: number } | null;
    }) => void;

    const backend = new AntigravityBackend({
      sessionFactory: async () =>
        makeFakeSession({
          async prompt(blocks, opts) {
            const text = blocks[0]?.type === "text" ? blocks[0].text : "";
            assert.ok(text.includes("<cortex_tool>"), "expected <cortex_tool> instruction in prompt");
            opts?.hooks?.onReasoning?.("Planning tool call");
            return new Promise((resolve) => {
              resolvePrompt = (val) => resolve(val);
              setTimeout(() => {
                resolvePrompt({
                  content: '<cortex_tool>{"name":"get_time","arguments":{"tz":"UTC"}}</cortex_tool>',
                  reasoning: "Planning tool call",
                  stopReason: "end_turn",
                  usage: { promptTokens: 80, completionTokens: 25, totalTokens: 105 },
                });
              }, 20);
            });
          },
        }),
    });

    const events: CanonicalEvent[] = [];
    let resolvedYet = false;
    for await (const ev of backend.execute({
      request: {
        protocol: "openai_chat",
        model: "gemini-4-neon",
        messages: [{ role: "user", content: "What time is it?" }],
        tools: [{ name: "get_time", parameters: { type: "object", properties: { tz: { type: "string" } } } }],
        stream: true,
        thinkingDisabled: false,
      },
      actualModel: "gemini-4-neon-high",
      resolvedEffortWord: null,
      preset: "enhanced",
      signal: new AbortController().signal,
    })) {
      if (ev.type === "reasoning_delta" && !resolvedYet) {
        sawReasoningBeforeResolve = true;
      }
      if (ev.type === "tool_call") resolvedYet = true;
      events.push(ev);
    }

    assert.equal(sawReasoningBeforeResolve, true);
    const callEv = events.find((e) => e.type === "tool_call");
    assert.ok(callEv && callEv.type === "tool_call");
    assert.equal(callEv.call.name, "get_time");
    assert.deepEqual(JSON.parse(callEv.call.arguments), { tz: "UTC" });
    const doneEv = events[events.length - 1];
    assert.deepEqual(doneEv, { type: "done", finishReason: "tool_calls" });
  });

  it("reuses session on matching callerSessionHint + prefix and rebuilds once on stale failure", async () => {
    const sessions: ReturnType<typeof makeFakeSession>[] = [];
    let turn = 0;
    const backend = new AntigravityBackend({
      sessionFactory: async () => {
        const idx = sessions.length;
        const s = makeFakeSession({
          sessionId: `sess-${idx}`,
          async prompt(_blocks, opts) {
            turn += 1;
            if (idx === 0 && turn === 3) {
              throw new CortexError("upstream_error", "stale session", {
                httpStatus: 502,
                retryable: true,
              });
            }
            const text = `reply-${turn}`;
            opts?.hooks?.onDelta?.(text);
            return {
              content: text,
              reasoning: "",
              stopReason: "end_turn",
              usage: { promptTokens: 20, completionTokens: 5, totalTokens: 25 },
            };
          },
        });
        sessions.push(s);
        return s;
      },
    });

    const run = async (messages: Array<{ role: "user" | "assistant"; content: string }>) => {
      const out: CanonicalEvent[] = [];
      for await (const ev of backend.execute({
        request: {
          protocol: "openai_chat",
          model: "gemini-4-neon",
          messages,
          stream: true,
          thinkingDisabled: false,
          callerSessionHint: "conv-1",
        },
        actualModel: "gemini-4-neon-high",
        resolvedEffortWord: null,
        preset: "enhanced",
        signal: new AbortController().signal,
      })) {
        out.push(ev);
      }
      return out;
    };

    await run([{ role: "user", content: "msg-1" }]);
    assert.equal(sessions.length, 1);

    await run([
      { role: "user", content: "msg-1" },
      { role: "assistant", content: "reply-1" },
      { role: "user", content: "msg-2" },
    ]);
    assert.equal(sessions.length, 1, "Turn 2 should reuse cached session");
    const turn2Prompt = sessions[0].promptCalls[1].blocks[0];
    assert.equal(turn2Prompt.type, "text");
    assert.ok(!turn2Prompt.text.includes("msg-1"), "Turn 2 should send incremental delta only");
    assert.ok(!turn2Prompt.text.includes("reply-1"), "Turn 2 should skip previous assistant turn already held by ACP");
    assert.ok(turn2Prompt.text.includes("msg-2"));

    // Turn 3 hits stale retryable error on sess-0 -> closes sess-0 and rebuilds sess-1
    await run([
      { role: "user", content: "msg-1" },
      { role: "assistant", content: "reply-1" },
      { role: "user", content: "msg-2" },
      { role: "assistant", content: "reply-2" },
      { role: "user", content: "msg-3" },
    ]);
    assert.equal(sessions.length, 2);
    assert.equal(sessions[0].closedCount, 1);
    backend.close();
    assert.equal(sessions[1].closedCount, 1);
  });

  it("closes session and propagates error on native tool attempt or abort", async () => {
    const fake1 = makeFakeSession({
      async prompt() {
        throw new CortexError("upstream_error", "Antigravity ACP 尝试请求本地工具权限，已拒绝", {
          httpStatus: 502,
          retryable: false,
        });
      },
    });
    const b1 = new AntigravityBackend({ sessionFactory: async () => fake1 });
    await assert.rejects(
      async () => {
        for await (const _ of b1.execute({
          request: {
            protocol: "openai_chat",
            model: "gemini-4-neon",
            messages: [{ role: "user", content: "run shell" }],
            stream: true,
            thinkingDisabled: false,
          },
          actualModel: "gemini-4-neon-high",
          resolvedEffortWord: null,
          preset: "enhanced",
          signal: new AbortController().signal,
        })) {
          // drain
        }
      },
      (err: unknown) => err instanceof CortexError && /本地工具/.test(err.message),
    );
    assert.equal(fake1.closedCount, 1);

    const ac = new AbortController();
    const fake2 = makeFakeSession({
      async prompt(_blocks, opts) {
        return new Promise((_resolve, reject) => {
          opts?.signal?.addEventListener(
            "abort",
            () => reject(new CortexError("cancelled", "Request cancelled", { httpStatus: 499, retryable: false })),
            { once: true },
          );
          opts?.hooks?.onDelta?.("partial");
        });
      },
    });
    const b2 = new AntigravityBackend({ sessionFactory: async () => fake2 });
    await assert.rejects(async () => {
      for await (const _ of b2.execute({
        request: {
          protocol: "openai_chat",
          model: "gemini-4-neon",
          messages: [{ role: "user", content: "cancel me" }],
          stream: true,
          thinkingDisabled: false,
        },
        actualModel: "gemini-4-neon-high",
        resolvedEffortWord: null,
        preset: "enhanced",
        signal: ac.signal,
      })) {
        ac.abort();
      }
    });
    assert.equal(fake2.closedCount, 1);
  });

  it("negotiates modelSuffix cleanly from gemini-4-neon + max -> gemini-4-neon-xhigh", () => {
    const raw = parseAgyModelsOutput(SAMPLE_MODELS_OUTPUT);
    const descs = groupAgyModelsToDescriptors(raw, "antigravity");
    const neon = descs.find((d) => d.id === "gemini-4-neon")!;
    const backend = new AntigravityBackend();
    const neg = negotiateCandidate({
      channel: backend.descriptor,
      model: neon,
      preset: "enhanced",
      targetEffort: "max",
      hasTools: true,
      estimatedInputTokens: 500,
    });
    assert.equal(neg.ok, true);
    assert.equal(neg.tier, "exact");
    assert.equal(neg.actualModel, "gemini-4-neon-xhigh");
    assert.equal(neg.resolvedEffortWord, null);

    // raw mode with tools must reject because nativeHttp=false
    const rawNeg = negotiateCandidate({
      channel: backend.descriptor,
      model: neon,
      preset: "raw",
      targetEffort: "high",
      hasTools: true,
      estimatedInputTokens: 500,
    });
    assert.equal(rawNeg.ok, false);
    assert.equal(rawNeg.code, "native_tools_unsupported");
  });
});
