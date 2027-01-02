import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CortexError,
  SwrCache,
  computeQuotaScore,
  type Backend,
  type CanonicalEvent,
  type ModelCatalogReader,
  type ModelDescriptor,
  type SessionHandle,
} from "@cortex/contracts";
import { CheckinService, computeTodayScheduledAtMs } from "@cortex/control-plane";
import { RoutingPipeline } from "@cortex/orchestrator";
import {
  createAnthropicSseEncoder,
  createCortexToolStreamParser,
  createOpenAIChatSseEncoder,
  createOpenAIResponsesSseEncoder,
  decodeAnthropicMessagesRequest,
  decodeOpenAIChatRequest,
  decodeOpenAIResponsesRequest,
  parseToolEnvelopeResponse,
} from "@cortex/protocol";
import { SessionPool } from "@cortex/session";
import { CheckinStore, ConfigStore, RequestStore, openCortexDatabase } from "@cortex/storage";
import { assertProperty } from "../_helpers/property.ts";

describe("Batch 3 Orchestrator, Protocol, Pool, SWR & Checkin invariants", () => {
  it("Invariant I8: SwrCache epoch prevents stale inflight from poisoning invalidated cache & enforces maxStaleMs", async () => {
    const cache = new SwrCache<string>(50, { maxStaleMs: 120 });

    let resolveOld!: (v: string) => void;
    const pOld = cache.getOrFetch(
      "k",
      () => new Promise<string>((r) => { resolveOld = r; }),
    );
    // Invalidate BEFORE slow inflight settles
    cache.invalidate("k");
    const vNew = await cache.getOrFetch("k", async () => "fresh-value");
    assert.equal(vNew, "fresh-value");

    resolveOld("stale-old-value");
    await pOld;
    assert.equal(cache.getStale("k"), "fresh-value", "Stale inflight must NEVER overwrite post-invalidation value");

    // forceRefresh supersedes inflight and writes latest epoch only
    let resolveSlow!: (v: string) => void;
    const pSlow = cache.getOrFetch("k2", () => new Promise<string>((r) => { resolveSlow = r; }));
    const fast = await cache.getOrFetch("k2", async () => "newest", { forceRefresh: true });
    assert.equal(fast, "newest");
    resolveSlow("older");
    await pSlow;
    assert.equal(cache.getStale("k2"), "newest");

    // maxStaleMs forces wait instead of returning stale after threshold
    const val = await cache.getOrFetch("k", async () => "refreshed-past-maxstale", {
      now: Date.now() + 500,
    });
    assert.equal(val, "refreshed-past-maxstale");
  });

  it("Invariant I9: SessionPool enforces strict maxActiveHandles across fresh+reused handles, abort close ordering, & shutdown", async () => {
    const pool = new SessionPool({ maxActiveHandles: 2, idleTtlMs: 60_000, sweepIntervalMs: 60_000 });
    let closedCount = 0;
    let closeFinishedBeforeRelease = true;
    let activeObserved = 0;
    let maxObserved = 0;
    let idSeq = 0;

    const makeHandle = (): SessionHandle => ({
      id: `s_${++idSeq}`,
      poolKey: "b|m|w|high|k",
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      interrupted: false,
      interrupt: async () => {},
      close: async () => {
        await new Promise((r) => setTimeout(r, 15));
        closedCount += 1;
      },
    });

    const baseId = {
      backendId: "b",
      model: "m",
      workspaceKey: "w",
      effortWord: "high",
      clientKeyId: "k",
    };

    const tasks = Array.from({ length: 12 }, async (_, idx) => {
      const lease = await pool.acquire(baseId, async () => makeHandle());
      activeObserved += 1;
      maxObserved = Math.max(maxObserved, activeObserved, pool.stats().active);
      assert.ok(pool.stats().active <= 2, `activeCount exceeded 2: ${pool.stats().active}`);
      await new Promise((r) => setTimeout(r, 10));
      activeObserved -= 1;
      if (idx % 3 === 0) {
        const beforeClose = closedCount;
        await lease.abort();
        if (closedCount === beforeClose) closeFinishedBeforeRelease = false;
      } else {
        lease.commit();
      }
    });

    await Promise.all(tasks);
    assert.ok(maxObserved <= 2);
    assert.equal(closeFinishedBeforeRelease, true);
    assert.equal(pool.stats().active, 0);

    // Hold one active lease + keep one idle, verify shutdown closes BOTH and rejects new acquire
    const held = await pool.acquire({ ...baseId, clientKeyId: "held" }, async () => makeHandle());
    const beforeShutdownClose = closedCount;
    await pool.shutdown();
    assert.ok(closedCount >= beforeShutdownClose + 1);
    assert.equal(pool.stats().active, 0);
    assert.equal(pool.stats().idle, 0);
    await assert.rejects(() => pool.acquire(baseId, async () => makeHandle()), /关闭/);
    held.commit();
  });

  it("Invariant I6: tool-envelope balanced scanner handles embedded </cortex_tool> inside JSON strings & random chunk splits", async () => {
    await assertProperty("tool_envelope_embedded_closing_tag", { seed: 0x33c03, runs: 120 }, (rng) => {
      const innerSnippet = rng.string({
        minLen: 2,
        maxLen: 24,
        alphabet: 'abcXYZ01289 \n\t"\\</>',
      });
      const payloadArgs = {
        file: "test.md",
        content: `before </cortex_tool> ${innerSnippet} </tool_call> after`,
      };
      const block = `<cortex_tool>${JSON.stringify({ name: "write_file", arguments: payloadArgs })}</cortex_tool>`;
      const fullText = `Pre-${rng.string({ minLen: 0, maxLen: 8, alphabet: "xyz " })} ${block} Post`;

      const parsed = parseToolEnvelopeResponse(fullText, ["write_file"]);
      assert.equal(parsed.calls.length, 1);
      assert.deepEqual(JSON.parse(parsed.calls[0].arguments), payloadArgs);
      assert.ok(!parsed.text.includes("<cortex_tool>"));

      // Stream parser under random small chunks (1..7 chars) must produce identical call & text
      const sp = createCortexToolStreamParser(["write_file"]);
      let streamedText = "";
      const streamedCalls = [];
      let pos = 0;
      while (pos < fullText.length) {
        const step = rng.int(1, 7);
        const evs = sp.push(fullText.slice(pos, pos + step));
        for (const e of evs) {
          if (e.type === "text_delta") streamedText += e.text;
          else streamedCalls.push(e.call);
        }
        pos += step;
      }
      for (const e of sp.flush()) {
        if (e.type === "text_delta") streamedText += e.text;
        else streamedCalls.push(e.call);
      }
      assert.equal(streamedCalls.length, 1);
      assert.deepEqual(JSON.parse(streamedCalls[0].arguments), payloadArgs);
      assert.notEqual(streamedCalls[0].id, parsed.calls[0].id);
      assert.equal(streamedText.trim(), parsed.text);
    });

    // Null arguments coerced cleanly to "{}"
    const nullArgs = parseToolEnvelopeResponse('<cortex_tool>{"name":"ping","arguments":null}</cortex_tool>', ["ping"]);
    assert.equal(nullArgs.calls[0].arguments, "{}");
  });

  it("Invariant I7: SSE encoders preserve trailing usage after done, coerce tool_calls finishReason, & decoders tolerate null items", () => {
    const events: CanonicalEvent[] = [
      { type: "text_delta", text: "calling tool" },
      { type: "tool_call", call: { id: "c_1", name: "ls", arguments: "{}" } },
      { type: "done", finishReason: "stop" },
      { type: "usage", usage: { promptTokens: 42, completionTokens: 9, totalTokens: 51, cachedTokens: 12 } },
    ];

    const oa = createOpenAIChatSseEncoder("chat_1", "r1");
    let oaOut = "";
    for (const ev of events) oaOut += oa.push(ev) ?? "";
    oaOut += oa.finish();
    const doneIdx = oaOut.indexOf("data: [DONE]");
    const usageIdx = oaOut.indexOf('"total_tokens":51');
    assert.ok(usageIdx > 0 && usageIdx < doneIdx, "Usage chunk must precede [DONE]");
    assert.ok(oaOut.includes('"finish_reason":"tool_calls"'));

    const ant = createAnthropicSseEncoder("m1", "r1");
    let antOut = ant.start();
    for (const ev of events) antOut += ant.push(ev);
    antOut += ant.finish();
    assert.ok(antOut.includes('"input_tokens":42'));
    assert.ok(antOut.includes('"stop_reason":"tool_use"'));

    const resp = createOpenAIResponsesSseEncoder("r1", "m1");
    let respOut = resp.start();
    for (const ev of events) respOut += resp.push(ev);
    respOut += resp.finish();
    assert.ok(respOut.includes('"input_tokens":42'));

    // Null array elements must never crash decoders; adaptive thinking + output_config.effort decoded
    const decOa = decodeOpenAIChatRequest({
      model: "m1",
      temperature: Number.NaN,
      messages: [{ role: "user", content: [null, { type: "text", text: "hi" }] }],
      tools: [null, { type: "function", function: { name: "ls" } }],
    });
    assert.equal(decOa.temperature, undefined);
    assert.equal(decOa.tools?.length, 1);

    const decAnt = decodeAnthropicMessagesRequest({
      model: "m1",
      max_tokens: 100,
      thinking: { type: "adaptive" },
      output_config: { effort: "max" },
      messages: [{ role: "user", content: [null, { type: "text", text: "hi" }] }],
    });
    assert.equal(decAnt.effort, "max");

    const decResp = decodeOpenAIResponsesRequest({
      model: "m1",
      output_config: { effort: "low" },
      input: [{ type: "message", role: "user", content: [null, { type: "input_text", text: "hi" }] }],
    });
    assert.equal(decResp.effort, "low");
  });

  it("CheckinService handles global timezones dynamically (UTC, Asia/Tokyo, America/New_York DST)", () => {
    const winter = computeTodayScheduledAtMs("2026-01-15", "10:00", 0, 0, "America/New_York");
    assert.equal(new Date(winter).toISOString(), "2026-01-15T15:00:00.000Z");

    const summer = computeTodayScheduledAtMs("2026-07-15", "10:00", 0, 0, "America/New_York");
    assert.equal(new Date(summer).toISOString(), "2026-07-15T14:00:00.000Z");

    const tokyo = computeTodayScheduledAtMs("2026-07-15", "09:30", 0, 0, "Asia/Tokyo");
    assert.equal(new Date(tokyo).toISOString(), "2026-07-15T00:30:00.000Z");

    const db = openCortexDatabase(":memory:");
    const config = new ConfigStore(db);
    const store = new CheckinStore(db);
    config.setCheckinSchedule({ time: "10:00", randomWindowMinutes: 0, timezone: "UTC", autoOnStartup: true });
    config.upsertChannelSetting("c1", { enabled: true, autoCheckin: true });
    const svc = new CheckinService(
      {
        list: () => [],
        get: () => ({
          descriptor: {
            id: "c1", catalogId: "c1", name: "c1", family: "HTTP", singleton: true,
            supportedPresets: ["enhanced"], toolPolicies: ["nativeHttp"], hostExec: false,
            nativeHttp: true, checkinMode: "auto", filterSelfSkills: false, icon: "",
          },
          async *execute() {},
        }),
        getAdmin: () => undefined,
      },
      config,
      store,
      { now: () => Date.UTC(2026, 6, 15, 8, 0, 0), random: () => 0 },
    );
    assert.equal(svc.getStatusForChannel("c1").nextCheckinAt, Date.UTC(2026, 6, 15, 10, 0, 0));
    db.close();
  });

  it("Invariant I5: RoutingPipeline fails over on auth_required/EOF, uses getQuotaScore, logs stream status, & preserves raw mode", async () => {
    const db = openCortexDatabase(":memory:");
    const config = new ConfigStore(db);
    const requests = new RequestStore(db);
    config.upsertChannelSetting("ch_bad", { enabled: true, autoCheckin: false });
    config.upsertChannelSetting("ch_good", { enabled: true, autoCheckin: false });
    config.upsertChannelSetting("ch_miderr", { enabled: true, autoCheckin: false });
    config.saveRoute({
      name: "failover-rt",
      strategy: "smart",
      toolPolicy: "enhanced",
      enabled: true,
      targets: [
        { channelId: "ch_bad", model: "m", effort: "high" },
        { channelId: "ch_good", model: "m", effort: "high" },
      ],
    });
    config.saveRoute({
      name: "raw-rt",
      strategy: "order",
      toolPolicy: "raw",
      enabled: true,
      targets: [{ channelId: "ch_good", model: "m", effort: "high" }],
    });
    config.saveRoute({
      name: "miderr-rt",
      strategy: "order",
      toolPolicy: "enhanced",
      enabled: true,
      targets: [{ channelId: "ch_miderr", model: "m", effort: "high" }],
    });

    const mkDesc = (id: string) => ({
      id, catalogId: id, name: id, family: "HTTP", singleton: true,
      supportedPresets: ["enhanced" as const, "raw" as const],
      toolPolicies: ["nativeHttp" as const],
      hostExec: false, nativeHttp: true, checkinMode: "none" as const, filterSelfSkills: false, icon: "",
    });
    const badBackend: Backend = {
      descriptor: mkDesc("ch_bad"),
      async *execute() {
        throw new CortexError("auth_required", "401 expired", { httpStatus: 401, retryable: false });
      },
    };
    let goodReturned = false;
    const goodBackend: Backend = {
      descriptor: mkDesc("ch_good"),
      async *execute() {
        try {
          yield { type: "text_delta", text: '<cortex_tool>{"name":"ls","arguments":{}}</cortex_tool>' };
          yield { type: "done", finishReason: "stop" };
        } finally {
          goodReturned = true;
        }
      },
    };
    let midReturned = false;
    const midErrBackend: Backend = {
      descriptor: mkDesc("ch_miderr"),
      async *execute() {
        try {
          yield { type: "text_delta", text: "partial" };
          throw new CortexError("upstream_error", "midstream exploded", { httpStatus: 502 });
        } finally {
          midReturned = true;
        }
      },
    };

    const mkModel = (backendId: string): ModelDescriptor => ({
      id: "m",
      backendId,
      context: { contextTokens: 128000, maxOutputTokens: 4096, source: "catalog" },
      toolsHttp: true,
      effort: {
        mode: "mapped",
        nativeWords: ["high"],
        cells: {
          low: { value: null, exact: false },
          medium: { value: null, exact: false },
          high: { value: "high", exact: true },
          max: { value: null, exact: false },
          off: { value: null, exact: false },
        },
      },
      source: "catalog",
    });

    const catalog: ModelCatalogReader = {
      async getModel(backendId) { return mkModel(backendId); },
      async listModels() { return []; },
    };

    // Give ch_bad HIGHER quota score so ch_bad runs first, then fails over to ch_good even with retryable:false!
    const quotaByCh = new Map<string, number>([
      ["ch_bad", computeQuotaScore({ type: "cycle", windows: [{ label: "5h", usedPct: 10, resetText: "" }] })],
      ["ch_good", computeQuotaScore({ type: "cycle", windows: [{ label: "5h", usedPct: 80, resetText: "" }] })],
    ]);

    const pipeline = new RoutingPipeline({
      registry: {
        list: () => [badBackend, goodBackend, midErrBackend],
        get: (id) => (id === "ch_bad" ? badBackend : id === "ch_good" ? goodBackend : midErrBackend),
        getAdmin: () => undefined,
      },
      catalog,
      config,
      requests,
      getQuotaScore: (id) => quotaByCh.get(id) ?? 0.5,
    });

    const run1 = await pipeline.run(
      {
        protocol: "openai_chat",
        model: "failover-rt",
        messages: [{ role: "user", content: "hi" }],
        tools: [{ name: "ls", parameters: { type: "object" } }],
        stream: true,
        thinkingDisabled: false,
      },
      new AbortController().signal,
    );
    assert.equal(run1.meta.channelId, "ch_good");
    const evs1: CanonicalEvent[] = [];
    for await (const ev of run1.stream) evs1.push(ev);
    assert.equal(goodReturned, true);
    assert.equal(evs1.some((e) => e.type === "tool_call"), true);

    // Raw mode must NOT parse <cortex_tool>
    const runRaw = await pipeline.run(
      {
        protocol: "openai_chat",
        model: "raw-rt",
        messages: [{ role: "user", content: "hi" }],
        tools: [{ name: "ls", parameters: { type: "object" } }],
        stream: true,
        thinkingDisabled: false,
      },
      new AbortController().signal,
    );
    const evsRaw: CanonicalEvent[] = [];
    for await (const ev of runRaw.stream) evsRaw.push(ev);
    assert.equal(evsRaw.some((e) => e.type === "tool_call"), false);
    assert.ok(evsRaw.some((e) => e.type === "text_delta" && e.text.includes("<cortex_tool>")));

    // Midstream error logs real 502 statusCode (not 200) and invokes generator finally
    const runErr = await pipeline.run(
      {
        protocol: "openai_chat",
        model: "miderr-rt",
        messages: [{ role: "user", content: "hi" }],
        stream: true,
        thinkingDisabled: false,
      },
      new AbortController().signal,
    );
    await assert.rejects(async () => {
      for await (const _ of runErr.stream) { /* drain */ }
    }, /midstream exploded/);
    assert.equal(midReturned, true);
    const errRow = requests.getById(runErr.meta.requestId);
    assert.equal(errRow?.statusCode, 502);
    assert.equal(errRow?.cancelReason, "midstream_error:upstream_error");

    db.close();
  });
});
