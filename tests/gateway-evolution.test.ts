import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import {
  BackendError,
  parseRetryAfterMs,
} from "../packages/backend-adapters/error.ts";
import {
  RoutingPool,
  computeResetUrgencyBonus,
  isFailoverEligibleError,
  readEarliestResetMs,
} from "../packages/core/routing-pool.ts";
import { validateConfig } from "../packages/core/config.ts";
import {
  privacyMaskingMiddleware,
  runAfterResponse,
  runBeforeRoute,
  runOnStreamChunk,
  type GatewayMiddlewareContext,
} from "../packages/core/middleware.ts";
import { FakePrivacySession } from "./helpers/fake-privacy.ts";
import {
  AnthropicStreamTranslator,
  ResponsesStreamTranslator,
  anthropicToOpenAIRequest,
  openAIToAnthropicResponse,
  openAIToResponsesResponse,
  responsesToOpenAIRequest,
} from "../packages/core/protocol-ir.ts";
import type { BackendQuota } from "../packages/core/quota.ts";

test("parseRetryAfterMs handles seconds, HTTP dates, and bounds", () => {
  const now = 1_700_000_000_000;
  assert.equal(parseRetryAfterMs("45", now), 45_000);
  assert.equal(parseRetryAfterMs("1", now), 5_000);
  assert.equal(parseRetryAfterMs("99999", now), 60 * 60_000);
  const futureDate = new Date(now + 90_000).toUTCString();
  assert.equal(parseRetryAfterMs(futureDate, now), 90_000);
  assert.equal(parseRetryAfterMs("", now), undefined);
});

test("isFailoverEligibleError applies 4-tier cooldowns and exponential backoff", () => {
  const now = 1_700_000_000_000;
  const creditErr = new BackendError("quota_exceeded", "out of credit");
  const c1 = isFailoverEligibleError(creditErr, { now });
  assert.equal(c1.tier, "credit_exhausted");
  assert.equal(c1.cooldownMs, 30 * 60_000);

  // Bounded by imminent resetsAt
  const c1Soon = isFailoverEligibleError(creditErr, {
    now,
    resetsAtMs: now + 5 * 60_000,
  });
  assert.equal(c1Soon.cooldownMs, 5 * 60_000);

  const usageErr = new BackendError("usage_limit", "period limit reached");
  const c2 = isFailoverEligibleError(usageErr, { now });
  assert.equal(c2.tier, "quota_exhausted");
  assert.equal(c2.cooldownMs, 15 * 60_000);

  const rateErr = new BackendError("rate_limited", "429", "http_429", {
    retryAfterMs: 75_000,
  });
  const c3 = isFailoverEligibleError(rateErr, { now });
  assert.equal(c3.tier, "rate_limited");
  assert.equal(c3.cooldownMs, 75_000);

  const rateNoHeader = new BackendError("rate_limited", "429");
  assert.equal(
    isFailoverEligibleError(rateNoHeader, { now }).cooldownMs,
    2 * 60_000,
  );

  const transient = new BackendError("upstream_unavailable", "503");
  assert.equal(
    isFailoverEligibleError(transient, { consecutiveFailures: 0, now })
      .cooldownMs,
    30_000,
  );
  assert.equal(
    isFailoverEligibleError(transient, { consecutiveFailures: 2, now })
      .cooldownMs,
    120_000,
  );
  assert.equal(
    isFailoverEligibleError(transient, { consecutiveFailures: 10, now })
      .cooldownMs,
    600_000,
  );
});

test("RoutingPool prefers soon-to-reset quota buckets via reset urgency bonus", () => {
  const now = 1_700_000_000_000;
  const pool = new RoutingPool({ now: () => now });
  const makeQuota = (adapter: string, hoursUntilReset: number): BackendQuota => ({
    backend: adapter,
    name: adapter,
    status: "available",
    checkedAt: new Date(now).toISOString(),
    groups: [
      {
        id: "g1",
        name: "plan",
        plan: "pro",
        windows: [
          {
            id: "w1",
            label: "daily",
            windowMinutes: 1440,
            remainingPercent: 50,
            remainingAmount: null,
            resetsAt: new Date(now + hoursUntilReset * 3_600_000).toISOString(),
            disabled: false,
          },
        ],
      },
    ],
  });

  const qFar = makeQuota("workbuddy-client", 500);
  const qSoon = makeQuota("trae-client", 2);
  assert.equal(computeResetUrgencyBonus(50, readEarliestResetMs(qFar, now), now), 0);
  assert.ok(computeResetUrgencyBonus(50, readEarliestResetMs(qSoon, now), now) > 7);

  const quotaByBackend = new Map<string, BackendQuota>([
    ["workbuddy-client", qFar],
    ["trae-client", qSoon],
  ]);
  const route = {
    fallbackEnabled: true,
    routingStrategy: "smart",
    stages: [
      { adapter: "workbuddy-client", model: "m-a" },
      { adapter: "trae-client", model: "m-b" },
    ],
  };
  const cands = pool.selectCandidates("smart-alias", route, { quotaByBackend });
  assert.equal(cands[0].adapter, "trae-client");
});

test("RoutingPool adaptive Prompt Cache sticky affinity and stickyMode", () => {
  let now = 1_700_000_000_000;
  const pool = new RoutingPool({ now: () => now });
  const route = {
    fallbackEnabled: true,
    routingStrategy: "smart",
    stickyMode: "auto",
    stages: [
      { adapter: "workbuddy-client", model: "m-slow" },
      { adapter: "trae-client", model: "m-fast" },
    ],
  };

  // Pin session to stage 0 (slow)
  pool.recordSessionStage(
    "sess-1",
    0,
    { adapter: "workbuddy-client", model: "m-slow" },
    "alias-a",
  );
  // Make stage 0 slow and stage 1 very fast so score gap >= 15
  for (let i = 0; i < 5; i++) {
    pool.recordOutcome("workbuddy-client", "m-slow", { ok: false });
    pool.recordOutcome("trae-client", "m-fast", { ok: true, ttftMs: 500 });
  }

  // With cache hit, auto mode preserves stickiness
  pool.recordCacheUsage("sess-1", 1200, "alias-a");
  const pinned = pool.selectCandidates("alias-a", route, {
    sessionKey: "sess-1",
  });
  assert.equal(pinned[0].adapter, "workbuddy-client");
  assert.equal(pinned[0].sticky, true);

  // After 2 consecutive cache misses, auto mode switches smoothly to higher-scoring target
  pool.recordCacheUsage("sess-1", 0, "alias-a");
  pool.recordCacheUsage("sess-1", 0, "alias-a");
  const switched = pool.selectCandidates("alias-a", route, {
    sessionKey: "sess-1",
  });
  assert.equal(switched[0].adapter, "trae-client");
  assert.match(switched[0].switchedFrom || "", /cache_miss_switch/);

  // stickyMode: "off" always ignores stickiness
  const offCands = pool.selectCandidates(
    "alias-a",
    { ...route, stickyMode: "off" },
    { sessionKey: "sess-1" },
  );
  assert.equal(offCands[0].adapter, "trae-client");
});

test("RoutingPool live decision ring buffer records and updates traces", () => {
  const pool = new RoutingPool();
  pool.markCooldown("trae-client", "m-b", "rate_limited", 120_000, "rate_limited");
  const trace = { candidates: [] as any[], stickyHit: false };
  const route = {
    fallbackEnabled: true,
    routingStrategy: "smart",
    stages: [
      { adapter: "workbuddy-client", model: "m-a" },
      { adapter: "trae-client", model: "m-b" },
    ],
  };
  const cands = pool.selectCandidates("alias-live", route, {}, trace);
  const rec = pool.recordDecision({
    alias: "alias-live",
    strategy: "smart",
    stickyMode: "auto",
    stickyHit: trace.stickyHit,
    chosen: { adapter: cands[0].adapter, model: cands[0].model },
    candidates: trace.candidates,
    failoverTrail: [],
    ttftMs: null,
    emittedReasoning: null,
    cachedInputTokens: null,
    outcome: "pending",
  });
  pool.updateDecision(rec.id, { outcome: "ok", ttftMs: 420 });
  const recent = pool.getRecentDecisions(10);
  assert.equal(recent.length, 1);
  assert.equal(recent[0].outcome, "ok");
  assert.equal(recent[0].ttftMs, 420);
  assert.equal(recent[0].candidates[0].status, "selected");
  assert.equal(recent[0].candidates[1].status, "skipped");
  assert.ok((recent[0].candidates[1].cooldownLeftMs ?? 0) > 0);
});

test("RoutingPool persists recent decisions to SQLite across restarts and caps at 50", () => {
  const db = new DatabaseSync(":memory:");
  let clock = 1_700_000_000_000;
  const pool1 = new RoutingPool({ db, now: () => (clock += 1000) });

  for (let i = 1; i <= 55; i++) {
    const rec = pool1.recordDecision({
      alias: `alias-${i}`,
      strategy: "smart",
      stickyMode: "auto",
      stickyHit: false,
      chosen: { adapter: "qoder-client", model: "glm-5.3-flash" },
      candidates: [
        {
          stageIndex: 0,
          adapter: "qoder-client",
          model: "glm-5.3-flash",
          status: "selected",
          score: 90 + (i % 5),
        },
      ],
      failoverTrail: [],
      ttftMs: null,
      emittedReasoning: null,
      cachedInputTokens: null,
      outcome: "pending",
    });
    if (i === 55) {
      pool1.updateDecision(rec.id, {
        outcome: "ok",
        ttftMs: 680,
        cachedInputTokens: 12000,
      });
    }
  }

  // Simulate gateway restart by instantiating a brand new RoutingPool on the same SQLite DB
  const pool2 = new RoutingPool({ db });
  const restored = pool2.getRecentDecisions(50);
  assert.equal(restored.length, 50);
  assert.equal(restored[0].alias, "alias-55");
  assert.equal(restored[0].outcome, "ok");
  assert.equal(restored[0].ttftMs, 680);
  assert.equal(restored[0].cachedInputTokens, 12000);
  assert.equal(restored[49].alias, "alias-6");

  const rowCount = db
    .prepare("SELECT COUNT(*) AS cnt FROM routing_decisions")
    .get() as { cnt: number };
  assert.equal(rowCount.cnt, 50);
  db.close();
});

test("privacy middleware uses a deterministic authenticated session across content, tools and SSE", () => {
  const session = new FakePrivacySession();
  const ctx: GatewayMiddlewareContext = {
    alias: "test",
    stream: true,
    privacyMasking: true,
    privacySession: session,
    state: {},
  };
  const secretKey = "sk-proj-1234567890abcdefghijklmnop";
  const email = "zhangsanlisi@tongbaninfo.com";
  const phone = "13812345678";
  const maskedMsgs = runBeforeRoute(
    [privacyMaskingMiddleware],
    [
      {
        role: "user",
        content: `Use key ${secretKey}, email ${email}, phone ${phone}`,
      },
      {
        role: "assistant",
        content: `Got ${email}`,
        tool_calls: [
          {
            id: "call_1",
            type: "function",
            function: {
              name: "send_mail",
              arguments: JSON.stringify({ to: email }),
            },
          },
        ],
      },
    ],
    ctx,
  );
  assert.ok(!maskedMsgs[0].content.includes(secretKey));
  assert.ok(!maskedMsgs[0].content.includes(email));
  assert.ok(!maskedMsgs[0].content.includes(phone));
  assert.match(maskedMsgs[0].content, /cx1:api_key:/);
  assert.match(maskedMsgs[0].content, /cx1:email:/);
  assert.match(maskedMsgs[0].content, /cx1:phone:/);
  // Stable tokenization across turns and tool_calls.
  assert.equal(maskedMsgs[1].content, "Got " + session.mask(email));
  assert.deepEqual(JSON.parse(maskedMsgs[1].tool_calls[0].function.arguments), {
    to: session.mask(email),
  });
  assert.ok((session.counts.email ?? 0) >= 2);
  assert.ok((session.counts.api_key ?? 0) >= 1);

  // Interleaved split SSE chunks restore only on final flush per channel.
  const reasoningParts = ["Thinking about ", session.mask(email), " and ", session.mask(phone), "..."];
  const contentParts = ["Sure, key is ", session.mask(secretKey), " and mail ", session.mask(email), "!"];
  let streamedReasoning = "";
  let streamedContent = "";
  for (let i = 0; i < reasoningParts.length; i++) {
    streamedReasoning += runOnStreamChunk(
      [privacyMaskingMiddleware],
      reasoningParts[i],
      ctx,
      false,
      "reasoning",
    );
    streamedContent += runOnStreamChunk(
      [privacyMaskingMiddleware],
      contentParts[i],
      ctx,
      false,
      "content",
    );
  }
  streamedReasoning += runOnStreamChunk(
    [privacyMaskingMiddleware],
    "",
    ctx,
    true,
    "reasoning",
  );
  streamedContent += runOnStreamChunk(
    [privacyMaskingMiddleware],
    "",
    ctx,
    true,
    "content",
  );
  assert.equal(streamedReasoning, `Thinking about ${email} and ${phone}...`);
  assert.equal(streamedContent, `Sure, key is ${secretKey} and mail ${email}!`);

  // Non-streaming afterResponse unmask.
  const full = runAfterResponse(
    [privacyMaskingMiddleware],
    "Reply: " + session.mask(secretKey) + " / " + session.mask(email),
    ctx,
  );
  assert.equal(full, `Reply: ${secretKey} / ${email}`);

  // Disabled by default: passes through untouched without a session.
  const offCtx: GatewayMiddlewareContext = {
    alias: "test",
    stream: false,
    privacyMasking: false,
    state: {},
  };
  const untouched = runBeforeRoute(
    [privacyMaskingMiddleware],
    [{ role: "user", content: secretKey }],
    offCtx,
  );
  assert.equal(untouched[0].content, secretKey);
});

test("Protocol IR translates Anthropic Messages and OpenAI Responses requests/responses/streams", () => {
  // Anthropic request -> OpenAI
  const oaiFromAnth = anthropicToOpenAIRequest({
    model: "claude-alias",
    system: "Be concise",
    max_tokens: 1024,
    thinking: { type: "enabled", budget_tokens: 10000 },
    messages: [
      {
        role: "user",
        content: [{ type: "text", text: "Hello" }],
      },
    ],
    tools: [
      {
        name: "get_weather",
        description: "Weather lookup",
        input_schema: { type: "object", properties: { city: { type: "string" } } },
      },
    ],
    tool_choice: { type: "any" },
  });
  assert.equal(oaiFromAnth.model, "claude-alias");
  assert.equal(oaiFromAnth.reasoning_effort, "high");
  assert.equal(oaiFromAnth.tool_choice, "required");
  assert.equal(oaiFromAnth.messages[0].role, "system");
  assert.equal(oaiFromAnth.messages[1].content, "Hello");

  // OpenAI response -> Anthropic
  const anthResp = openAIToAnthropicResponse(
    {
      id: "chatcmpl-123",
      model: "claude-alias",
      choices: [
        {
          finish_reason: "stop",
          message: {
            role: "assistant",
            reasoning_content: "thinking...",
            content: "Hi!",
          },
        },
      ],
      usage: {
        prompt_tokens: 12,
        completion_tokens: 5,
        prompt_tokens_details: { cached_tokens: 4 },
      },
    },
    "claude-alias",
  );
  assert.equal(anthResp.type, "message");
  assert.equal(anthResp.content[0].type, "thinking");
  assert.equal(anthResp.content[1].text, "Hi!");
  assert.equal(anthResp.usage.cache_read_input_tokens, 4);

  // Anthropic SSE translator
  const aStream = new AnthropicStreamTranslator("claude-alias");
  const s1 = aStream.pushOpenAIChunk({
    choices: [{ delta: { reasoning_content: "step 1" } }],
  });
  const s2 = aStream.pushOpenAIChunk({
    choices: [{ delta: { content: "answer" }, finish_reason: "stop" }],
  });
  const s3 = aStream.finish();
  assert.match(s1, /event: message_start/);
  assert.match(s1, /thinking_delta/);
  assert.match(s2, /text_delta/);
  assert.match(s3, /event: message_stop/);

  // OpenAI Responses request -> OpenAI Chat
  const oaiFromResp = responsesToOpenAIRequest({
    model: "codex-alias",
    instructions: "System rule",
    input: "Solve 2+2",
    reasoning: { effort: "medium" },
    max_output_tokens: 512,
  });
  assert.equal(oaiFromResp.messages.length, 2);
  assert.equal(oaiFromResp.reasoning_effort, "medium");
  assert.equal(oaiFromResp.max_tokens, 512);

  // OpenAI Chat response -> OpenAI Responses
  const rResp = openAIToResponsesResponse(
    {
      id: "chatcmpl-456",
      choices: [{ finish_reason: "stop", message: { content: "4" } }],
      usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 },
    },
    "codex-alias",
  );
  assert.equal(rResp.object, "response");
  assert.equal(rResp.output_text, "4");
  assert.equal(rResp.usage.total_tokens, 6);

  // Responses SSE translator
  const rStream = new ResponsesStreamTranslator("codex-alias");
  const rs1 = rStream.pushOpenAIChunk({
    choices: [{ delta: { content: "4" }, finish_reason: "stop" }],
  });
  const rs2 = rStream.finish();
  assert.match(rs1, /response\.output_text\.delta/);
  assert.match(rs2, /response\.completed/);
});

test("validateConfig accepts stickyMode and privacyMasking", () => {
  const cfg = validateConfig({
    port: 8787,
    privacyMasking: true,
    aliases: {
      smart: {
        enabled: true,
        adapter: "workbuddy-client",
        model: "m1",
        fallbackEnabled: true,
        routingStrategy: "smart",
        stickyMode: "auto",
        stages: [
          { adapter: "workbuddy-client", model: "m1" },
          { adapter: "trae-client", model: "m2" },
        ],
      },
    },
  });
  assert.equal(cfg.privacyMasking, true);
  assert.equal(cfg.aliases.smart.stickyMode, "auto");
});

test("backend_not_ready (client_unavailable) triggers failover in smart routing", () => {
  const err = new BackendError("backend_not_ready", "unavailable", "client_unavailable");
  const fo = isFailoverEligibleError(err);
  assert.equal(fo.eligible, true);
  assert.equal(fo.tier, "transient");
  assert.ok(fo.cooldownMs > 0);
});
