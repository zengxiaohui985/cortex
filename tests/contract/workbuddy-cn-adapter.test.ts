import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { WorkBuddyBackend } from "@cortex/backends";
import { CortexError, type CanonicalEvent } from "@cortex/contracts";
import { MemorySecretStore } from "@cortex/platform";
import {
  fetchCodeBuddyCloudQuota,
  getCodeBuddyOAuthStatus,
  revokeCodeBuddyOAuth,
  runCodeBuddyCloudCheckin,
  startCodeBuddyOAuth,
} from "../../packages/backends/src/families/workbuddy/cloud.ts";
import {
  ensureCodeBuddyIntlProductConfig,
  parseCodeBuddyAcpCatalog,
  readChunkWithAbort,
  type CodeBuddyAcpLike,
} from "../../packages/backends/src/families/workbuddy/acp-runtime.ts";

async function collect(iter: AsyncIterable<CanonicalEvent>): Promise<CanonicalEvent[]> {
  const out: CanonicalEvent[] = [];
  for await (const ev of iter) out.push(ev);
  return out;
}

describe("WorkBuddy CN cloud + standalone codebuddy CLI ACP adapter", () => {
  it("cloud OAuth start -> poll (11217 pending -> 0 token -> account) -> SecretStore -> revoke", async () => {
    const secrets = new MemorySecretStore();
    let pollCount = 0;
    let authorizedFired = false;

    const mockFetch: typeof fetch = async (url) => {
      const u = String(url);
      if (u.includes("/v2/plugin/auth/state")) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: { state: "st_123", authUrl: "https://copilot.tencent.com/login?foo=1" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("/v2/plugin/auth/token")) {
        pollCount += 1;
        if (pollCount === 1) {
          return new Response(JSON.stringify({ code: 11217 }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify({
            code: 0,
            data: { accessToken: "wb-access-tok", refreshToken: "wb-refresh-tok", expiresIn: 3600 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("/v2/plugin/login/account")) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: { uid: "u_999", nickname: "曾同学", enterpriseId: "ent_1" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("{}", { status: 404 });
    };

    const started = await startCodeBuddyOAuth({
      secrets,
      region: "cn",
      fetchImpl: mockFetch,
      originOverride: "http://mock.wb.local",
      onAuthorized: () => {
        authorizedFired = true;
      },
    });
    assert.equal(started.state, "st_123");
    assert.ok(started.authUrl.includes("version=1.106.1"));
    assert.ok(started.authUrl.includes("loginSessionId="));

    const deadline = Date.now() + 8_000;
    while (!authorizedFired && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(authorizedFired, true);
    assert.ok(pollCount >= 2);

    const status = await getCodeBuddyOAuthStatus(secrets, "cn");
    assert.equal(status.authorized, true);
    assert.equal(status.expired, false);
    assert.equal(status.nickname, "曾同学");

    await revokeCodeBuddyOAuth(secrets, "cn");
    const after = await getCodeBuddyOAuthStatus(secrets, "cn");
    assert.equal(after.authorized, false);
  });

  it("cloud quota aggregation & 2-step checkin (status -> claim, already claimed, unavailable, expired)", async () => {
    const secrets = new MemorySecretStore();

    // Unauthorized first
    const noAuthQuota = await fetchCodeBuddyCloudQuota(secrets, "cn", async () => new Response("{}", { status: 200 }), "http://mock.wb.local");
    assert.equal(noAuthQuota.type, "usage_only");
    assert.equal(noAuthQuota.label, "未授权");

    await secrets.set(
      "workbuddy-cn:cloud-oauth",
      JSON.stringify({
        version: 1,
        accessToken: "wb-tok",
        userId: "u_1",
        expiresAt: Date.now() + 3_600_000,
        updatedAt: new Date().toISOString(),
      }),
    );

    const futureEnd = Date.now() + 10 * 86400_000;
    let mode: "available" | "claimed" | "unavailable" = "available";
    let claimCalls = 0;
    const mockFetch: typeof fetch = async (url) => {
      const u = String(url);
      if (u.endsWith("/v2/billing/meter/get-user-resource")) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              Response: {
                Data: {
                  Accounts: [
                    { CycleCapacitySizePrecise: 1000, CycleCapacityRemainPrecise: 750.5, CycleCapacityUsedPrecise: 249.5, Status: 0, DeductionEndTime: futureEnd },
                    { CycleCapacitySize: 200, CycleCapacityRemain: 150, CycleCapacityUsed: 50, Status: 0, DeductionEndTime: futureEnd + 86400_000 },
                  ],
                },
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.endsWith("/v2/billing/meter/checkin-activity-status")) {
        if (mode === "unavailable") {
          return new Response(JSON.stringify({ code: 1002 }), { status: 200, headers: { "content-type": "application/json" } });
        }
        if (mode === "claimed") {
          return new Response(JSON.stringify({ code: 10001, data: { daily_credit: 50, today_credit: 50 } }), { status: 200, headers: { "content-type": "application/json" } });
        }
        return new Response(JSON.stringify({ code: 0, data: { active: true, today_checked_in: false, daily_credit: 50 } }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (u.endsWith("/v2/billing/meter/daily-checkin")) {
        claimCalls += 1;
        return new Response(JSON.stringify({ code: 0, data: { credit: 50 } }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response("{}", { status: 404 });
    };

    const q = await fetchCodeBuddyCloudQuota(secrets, "cn", mockFetch, "http://mock.wb.local");
    assert.equal(q.type, "points");
    if (q.type === "points") {
      assert.equal(q.remaining, 900.5);
      assert.equal(q.total, 1200);
      assert.equal(q.used, 299.5);
    }

    const st = await runCodeBuddyCloudCheckin(secrets, "cn", { day: "2026-12-29", action: "status" }, mockFetch, "http://mock.wb.local");
    assert.equal(st.status, "available");

    const cl = await runCodeBuddyCloudCheckin(secrets, "cn", { day: "2026-12-29", action: "claim" }, mockFetch, "http://mock.wb.local");
    assert.equal(cl.status, "claimed");
    assert.equal(cl.final, true);
    assert.equal(cl.earnedPoints, 50);
    assert.equal(claimCalls, 1);

    mode = "claimed";
    const already = await runCodeBuddyCloudCheckin(secrets, "cn", { day: "2026-12-29", action: "claim" }, mockFetch, "http://mock.wb.local");
    assert.equal(already.status, "claimed");
    assert.equal(already.earnedPoints, 50);
    assert.equal(claimCalls, 1);

    mode = "unavailable";
    const unavail = await runCodeBuddyCloudCheckin(secrets, "cn", { day: "2026-12-29", action: "status" }, mockFetch, "http://mock.wb.local");
    assert.equal(unavail.status, "unverified");

    // Expired auth
    await secrets.set(
      "workbuddy-cn:cloud-oauth",
      JSON.stringify({ version: 1, accessToken: "old", userId: "u_1", expiresAt: Date.now() - 1000, updatedAt: new Date().toISOString() }),
    );
    const expCi = await runCodeBuddyCloudCheckin(secrets, "cn", { day: "2026-12-29", action: "status" }, mockFetch, "http://mock.wb.local");
    assert.equal(expCi.status, "failed");
    assert.equal(expCi.detail?.reason, "login_required");
  });

  it("parseCodeBuddyAcpCatalog filters auto/fast/custom models, parses effortOptions, and sets toolsHttp=false", () => {
    const models = parseCodeBuddyAcpCatalog(
      {
        models: {
          availableModels: [
            { modelId: "auto", _meta: { maxInputTokens: 100000 } },
            { modelId: "max-model", _meta: { maxInputTokens: 100000 } },
            { modelId: "fast-model", _meta: { maxInputTokens: 100000 } },
            { modelId: "custom-proxy", _meta: { maxInputTokens: 100000 } },
            {
              modelId: "mimo-v2.6-pro",
              _meta: {
                maxInputTokens: 1000000,
                maxOutputTokens: 131072,
                supportsReasoning: true,
                effortOptions: [
                  { value: "low", name: "Low" },
                  { value: "medium", name: "Medium" },
                  { value: "high", name: "High" },
                  { value: "xhigh", name: "X-High" },
                ],
              },
            },
            { modelId: "fixed-reasoning", _meta: { maxInputTokens: 200000, supportsReasoning: true } },
            { modelId: "plain-model", _meta: { maxInputTokens: 128000, supportsReasoning: false } },
          ],
        },
      },
      "workbuddy-cn",
    );
    assert.deepEqual(models.map((m) => m.id), ["mimo-v2.6-pro", "fixed-reasoning", "plain-model"]);
    assert.equal(models[0].toolsHttp, false);
    assert.equal(models[0].effort.mode, "mapped");
    assert.deepEqual(models[0].effort.nativeWords, ["low", "medium", "high", "xhigh"]);
    assert.equal(models[0].effort.cells.low.value, "low");
    assert.equal(models[0].effort.cells.medium.value, "medium");
    assert.equal(models[0].effort.cells.high.value, "high");
    assert.equal(models[0].effort.cells.max.value, "xhigh");
    assert.equal(models[0].context.contextTokens, 1000000);
    assert.equal(models[0].context.maxOutputTokens, 131072);
    assert.equal(models[1].effort.mode, "fixed");
    assert.equal(models[2].effort.mode, "none");
    assert.equal(models[2].context.maxOutputTokens, 65536);
  });

  it("WorkBuddyBackend.execute: confirms model, streams reasoning+text+deduped usage, reuses session, parses tool envelope, and rebuilds stale session", async () => {
    let sessionSeq = 0;
    const promptsSent: Array<{ sessionId: string; text: string }> = [];
    const setModelCalls: Array<{ sessionId: string; configId: string; value: string }> = [];
    let failFirstReuse = true;

    const fakeRuntime: CodeBuddyAcpLike = {
      cwd: "/tmp/wb-mock",
      version: "2.191.1",
      cliAccountName: "cli-user",
      async request(method, params, _signal, onUpdate) {
        if (method === "session/new") {
          sessionSeq += 1;
          return {
            sessionId: `ses_${sessionSeq}`,
            models: {
              availableModels: [
                { modelId: "glm-5.3-flash", _meta: { maxInputTokens: 1000000, supportsReasoning: true } },
              ],
            },
          };
        }
        if (method === "session/set_config_option") {
          setModelCalls.push({
            sessionId: String(params.sessionId),
            configId: String(params.configId),
            value: String(params.value),
          });
          return {
            configOptions: [
              { id: "model", currentValue: params.value },
              { id: "thought_level", options: [{ value: "low" }, { value: "high" }, { value: "xhigh" }] },
            ],
          };
        }
        if (method === "session/prompt") {
          const blocks = params.prompt as Array<{ type: string; text?: string }>;
          const text = blocks.map((b) => b.text ?? "").join("");
          const sid = String(params.sessionId);
          promptsSent.push({ sessionId: sid, text });

          if (sid === "ses_1" && promptsSent.length === 3 && failFirstReuse) {
            failFirstReuse = false;
            throw new CortexError("upstream_error", "session expired", { httpStatus: 409, retryable: true });
          }

          if (text.includes("<cortex_tool>")) {
            onUpdate?.({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "planning tool" } });
            onUpdate?.({
              sessionUpdate: "agent_message_chunk",
              content: {
                type: "text",
                text: 'checking<cortex_tool>{"name":"read_file","arguments":{"path":"a.txt"}}</cortex_tool>',
              },
            });
            onUpdate?.({
              sessionUpdate: "usage_update",
              _meta: { "codebuddy.ai/messageId": "m_tool", usage: { prompt_tokens: 50, completion_tokens: 15, total_tokens: 65 } },
            });
            return { stopReason: "end_turn" };
          }

          onUpdate?.({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } });
          onUpdate?.({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello " } });
          onUpdate?.({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "world" } });
          // Duplicate messageId must deduplicate
          onUpdate?.({
            sessionUpdate: "usage_update",
            _meta: { "codebuddy.ai/messageId": "m_1", usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110, prompt_tokens_details: { cached_tokens: 40 } } },
          });
          onUpdate?.({
            sessionUpdate: "usage_update",
            _meta: { "codebuddy.ai/messageId": "m_1", usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_tokens_details: { cached_tokens: 40 } } },
          });
          return { stopReason: "end_turn" };
        }
        return {};
      },
      async stop() {},
    };

    const backend = new WorkBuddyBackend({
      region: "cn",
      secrets: new MemorySecretStore(),
      runtimeFactory: async () => fakeRuntime,
    });

    try {
      // Turn 1: streaming reasoning + text + deduped usage
      const ev1 = await collect(
        backend.execute({
          request: {
            protocol: "openai_chat",
            model: "glm-5.3-flash",
            callerSessionHint: "conv_wb_1",
            messages: [
              { role: "system", content: "SYS_PROMPT" },
              { role: "user", content: "turn one" },
            ],
            stream: true,
            thinkingDisabled: false,
          },
          actualModel: "glm-5.3-flash",
          resolvedEffortWord: "xhigh",
          preset: "enhanced",
          signal: AbortSignal.timeout(5_000),
        }),
      );
      assert.deepEqual(setModelCalls.slice(0, 2), [
        { sessionId: "ses_1", configId: "model", value: "glm-5.3-flash" },
        { sessionId: "ses_1", configId: "thought_level", value: "xhigh" },
      ]);
      assert.equal(ev1.filter((e) => e.type === "reasoning_delta").map((e) => e.text).join(""), "thinking");
      assert.equal(ev1.filter((e) => e.type === "text_delta").map((e) => e.text).join(""), "hello world");
      const u1 = ev1.find((e) => e.type === "usage");
      assert.ok(u1 && u1.type === "usage");
      assert.equal(u1.usage.promptTokens, 100);
      assert.equal(u1.usage.completionTokens, 20);
      assert.equal(u1.usage.cachedTokens, 40);

      // Turn 2: reuses ses_1 and sends ONLY incremental delta (no SYS_PROMPT)
      await collect(
        backend.execute({
          request: {
            protocol: "openai_chat",
            model: "glm-5.3-flash",
            callerSessionHint: "conv_wb_1",
            messages: [
              { role: "system", content: "SYS_PROMPT" },
              { role: "user", content: "turn one" },
              { role: "assistant", content: "hello world" },
              { role: "user", content: "turn two delta" },
            ],
            stream: true,
            thinkingDisabled: false,
          },
          actualModel: "glm-5.3-flash",
          resolvedEffortWord: "low",
          preset: "enhanced",
          signal: AbortSignal.timeout(5_000),
        }),
      );
      assert.deepEqual(setModelCalls[2], { sessionId: "ses_1", configId: "thought_level", value: "low" });
      assert.equal(promptsSent[1].sessionId, "ses_1");
      assert.ok(!promptsSent[1].text.includes("SYS_PROMPT"));
      assert.ok(!promptsSent[1].text.includes("hello world"), "incremental delta must skip previous assistant reply");
      assert.ok(promptsSent[1].text.includes("turn two delta"));

      // Turn 3: stale ses_1 fails -> rebuilds ses_2 and retries once
      await collect(
        backend.execute({
          request: {
            protocol: "openai_chat",
            model: "glm-5.3-flash",
            callerSessionHint: "conv_wb_1",
            messages: [
              { role: "system", content: "SYS_PROMPT" },
              { role: "user", content: "turn one" },
              { role: "assistant", content: "hello world" },
              { role: "user", content: "turn two delta" },
              { role: "assistant", content: "hello world" },
              { role: "user", content: "turn three" },
            ],
            stream: true,
            thinkingDisabled: false,
          },
          actualModel: "glm-5.3-flash",
          resolvedEffortWord: null,
          preset: "enhanced",
          signal: AbortSignal.timeout(5_000),
        }),
      );
      assert.equal(promptsSent[2].sessionId, "ses_1");
      assert.equal(promptsSent[3].sessionId, "ses_2");

      // Turn 4: tool-envelope mode emits parsed tool_call
      const evTool = await collect(
        backend.execute({
          request: {
            protocol: "openai_chat",
            model: "glm-5.3-flash",
            callerSessionHint: "conv_wb_tool",
            messages: [{ role: "user", content: "read a.txt" }],
            tools: [{ name: "read_file", description: "read", parameters: { type: "object", properties: { path: { type: "string" } } } }],
            stream: true,
            thinkingDisabled: false,
          },
          actualModel: "glm-5.3-flash",
          resolvedEffortWord: null,
          preset: "enhanced",
          signal: AbortSignal.timeout(5_000),
        }),
      );
      const tc = evTool.find((e) => e.type === "tool_call");
      assert.ok(tc && tc.type === "tool_call");
      assert.equal(tc.call.name, "read_file");
      assert.equal(tc.call.arguments, '{"path":"a.txt"}');
      const doneEv = evTool.find((e) => e.type === "done");
      assert.ok(doneEv && doneEv.type === "done");
      assert.equal(doneEv.finishReason, "tool_calls");
    } finally {
      backend.close();
    }
  });

  it("WorkBuddyBackend.runAction(start_oauth) triggers onCloudAuthorized callback", async () => {
    const secrets = new MemorySecretStore();
    let hookFired = false;
    const mockFetch: typeof fetch = async (url) => {
      const u = String(url);
      if (u.includes("/v2/plugin/auth/state")) {
        return new Response(
          JSON.stringify({ code: 0, data: { state: "st_cb", authUrl: "https://copilot.tencent.com/login" } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("/v2/plugin/auth/token")) {
        return new Response(
          JSON.stringify({ code: 0, data: { accessToken: "wb-cb-tok", expiresIn: 3600 } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("/v2/plugin/login/account")) {
        return new Response(
          JSON.stringify({ code: 0, data: { uid: "u_cb", nickname: "CBUser" } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("{}", { status: 404 });
    };

    const backend = new WorkBuddyBackend({
      region: "cn",
      secrets,
      cloudOrigin: "http://mock.wb.local",
      fetchImpl: mockFetch,
      onCloudAuthorized: () => {
        hookFired = true;
      },
    });
    const res = await backend.runAction("start_oauth");
    assert.equal(res.ok, true);
    const deadline = Date.now() + 5_000;
    while (!hookFired && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.equal(hookFired, true);
    await backend.runAction("revoke_oauth");
  });

  it("WorkBuddyBackend streams reasoning_delta live BEFORE session/prompt resolves in tool-envelope mode", async () => {
    let releasePrompt!: () => void;
    let promptResolved = false;
    const promptGate = new Promise<void>((resolve) => {
      releasePrompt = resolve;
    });

    const fakeRuntime: CodeBuddyAcpLike = {
      cwd: "/tmp/wb-live-reason",
      version: "2.191.1",
      cliAccountName: null,
      async request(method, params, _signal, onUpdate) {
        if (method === "session/new") {
          return { sessionId: "ses_live_reason", models: { availableModels: [] } };
        }
        if (method === "session/set_config_option") {
          return { configOptions: [{ id: "model", currentValue: params.value }] };
        }
        if (method === "session/prompt") {
          const text = ((params.prompt as Array<{ text?: string }>) ?? []).map((b) => b.text ?? "").join("");
          assert.ok(text.includes("<cortex_tool>"));
          // Push thinking chunk immediately while prompt is still in-flight
          onUpdate?.({
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "live-thought-chunk" },
          });
          await promptGate;
          onUpdate?.({
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: 'ok<tool_call><function=read_file><parameter=path>b.txt</tool_call>',
            },
          });
          promptResolved = true;
          return { stopReason: "end_turn" };
        }
        return {};
      },
      async stop() {},
    };

    const backend = new WorkBuddyBackend({
      region: "cn",
      secrets: new MemorySecretStore(),
      runtimeFactory: async () => fakeRuntime,
    });
    try {
      const iter = backend
        .execute({
          request: {
            protocol: "openai_chat",
            model: "glm-5.3-flash",
            messages: [{ role: "user", content: "read b.txt" }],
            tools: [{ name: "read_file", description: "read", parameters: { type: "object" } }],
            stream: true,
            thinkingDisabled: false,
          },
          actualModel: "glm-5.3-flash",
          resolvedEffortWord: null,
          preset: "enhanced",
          signal: AbortSignal.timeout(5_000),
        })
        [Symbol.asyncIterator]();

      const first = await iter.next();
      assert.equal(first.done, false);
      assert.deepEqual(first.value, { type: "reasoning_delta", text: "live-thought-chunk" });
      assert.equal(promptResolved, false, "reasoning_delta MUST arrive before session/prompt resolves");

      releasePrompt();
      const rest: CanonicalEvent[] = [];
      for (let n = await iter.next(); !n.done; n = await iter.next()) {
        rest.push(n.value);
      }
      assert.equal(promptResolved, true);
      const tc = rest.find((e) => e.type === "tool_call");
      assert.ok(tc && tc.type === "tool_call");
      assert.equal(tc.call.name, "read_file");
      assert.equal(tc.call.arguments, '{"path":"b.txt"}');
    } finally {
      releasePrompt();
      backend.close();
    }
  });

  it("WorkBuddy Intl uses isolated descriptor/SecretStore key/www.workbuddy.ai and retries cold-start session/new timeout", async () => {
    const secrets = new MemorySecretStore();
    let seenUrl = "";
    const mockCloudFetch: typeof fetch = async (url) => {
      seenUrl = String(url);
      return new Response(
        JSON.stringify({ code: 0, data: { Response: { Data: { Accounts: [] } } } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    // Store token ONLY under intl key — CN must stay unauthorized
    await secrets.set(
      "workbuddy-intl:cloud-oauth",
      JSON.stringify({
        version: 1,
        accessToken: "intl-tok",
        userId: "intl_u1",
        nickname: "IntlUser",
        expiresAt: Date.now() + 3_600_000,
        updatedAt: new Date().toISOString(),
      }),
    );

    const cnQuota = await fetchCodeBuddyCloudQuota(secrets, "cn", mockCloudFetch);
    assert.equal(cnQuota.type, "usage_only");
    assert.equal(cnQuota.label, "未授权");
    assert.equal(seenUrl, "");

    const intlQuota = await fetchCodeBuddyCloudQuota(secrets, "intl", mockCloudFetch);
    assert.equal(intlQuota.type, "points");
    assert.ok(seenUrl.startsWith("https://www.workbuddy.ai/"));

    let openCount = 0;
    let firstStopped = false;
    const makeRt = (attempt: number): CodeBuddyAcpLike => ({
      cwd: `/tmp/wb-intl-${attempt}`,
      version: "2.191.1",
      cliAccountName: null,
      async request(method, params, _signal, onUpdate) {
        if (method === "session/new") {
          if (attempt === 1) {
            throw new CortexError("timeout", "WorkBuddy ACP 请求超时", { httpStatus: 504 });
          }
          return {
            sessionId: "ses_intl_warm",
            models: {
              availableModels: [
                {
                  modelId: "gpt-5.6-sol",
                  _meta: { maxInputTokens: 1000000, supportsReasoning: true, effortOptions: [{ value: "low" }, { value: "high" }] },
                },
              ],
            },
          };
        }
        if (method === "session/set_config_option") {
          return { configOptions: [{ id: "model", currentValue: params.value }] };
        }
        if (method === "session/prompt") {
          onUpdate?.({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "INTL_OK" } });
          return { stopReason: "end_turn" };
        }
        return {};
      },
      async stop() {
        if (attempt === 1) firstStopped = true;
      },
    });

    const backend = new WorkBuddyBackend({
      region: "intl",
      secrets,
      runtimeFactory: async () => makeRt(++openCount),
    });
    assert.equal(backend.descriptor.id, "workbuddy-intl");
    assert.equal(backend.descriptor.name, "WorkBuddy 国际版");
    assert.equal(backend.descriptor.nativeHttp, false);

    try {
      const models = await backend.listCatalogModels();
      assert.equal(openCount, 2);
      assert.equal(firstStopped, true);
      assert.equal(models[0].id, "gpt-5.6-sol");
      assert.equal(models[0].effort.mode, "mapped");

      // Simulate another cold-start timeout on execute()
      openCount = 0;
      firstStopped = false;
      backend.close();

      const evs = await collect(
        backend.execute({
          request: {
            protocol: "openai_chat",
            model: "gpt-5.6-sol",
            messages: [{ role: "user", content: "hi" }],
            stream: true,
            thinkingDisabled: false,
          },
          actualModel: "gpt-5.6-sol",
          resolvedEffortWord: null,
          preset: "raw",
          signal: AbortSignal.timeout(5_000),
        }),
      );
      assert.equal(openCount, 2);
      assert.equal(firstStopped, true);
      assert.ok(evs.some((e) => e.type === "text_delta" && e.text === "INTL_OK"));
    } finally {
      backend.close();
    }
  });

  it("isolates concurrent requests and cached sessions on separate codebuddy processes (no singleton hang / Internal error)", async () => {
    let procSeq = 0;
    let sessionSeq = 0;
    const procStates: Array<{
      id: number;
      currentSessionId: string | null;
      inFlight: boolean;
      stopped: boolean;
      stopCount: number;
      sessions: string[];
      prompts: string[];
    }> = [];

    const makeProc = (): CodeBuddyAcpLike => {
      const state = {
        id: ++procSeq,
        currentSessionId: null as string | null,
        inFlight: false,
        stopped: false,
        stopCount: 0,
        sessions: [] as string[],
        prompts: [] as string[],
      };
      procStates.push(state);
      return {
        cwd: `/tmp/wb-proc-${state.id}`,
        version: "2.191.1",
        cliAccountName: "pool-user",
        async request(method, params, _signal, onUpdate) {
          if (state.stopped) {
            throw new CortexError("channel_unavailable", "process stopped", { httpStatus: 503 });
          }
          if (method === "session/new") {
            if (state.inFlight) {
              throw new CortexError("upstream_error", "Concurrent session/new on same process", {
                httpStatus: 502,
              });
            }
            const sid = `ses_p${state.id}_${++sessionSeq}`;
            state.currentSessionId = sid;
            state.sessions.push(sid);
            return { sessionId: sid, models: { availableModels: [] } };
          }
          if (method === "session/set_config_option") {
            return {
              configOptions: [
                { id: "model", currentValue: params.value },
                { id: "thought_level", options: [{ value: "low" }, { value: "high" }] },
              ],
            };
          }
          if (method === "session/prompt") {
            const sid = String(params.sessionId);
            if (sid !== state.currentSessionId) {
              throw new CortexError("upstream_error", "WorkBuddy ACP 错误: Internal error", {
                httpStatus: 502,
              });
            }
            if (state.inFlight) {
              throw new CortexError("upstream_error", "Concurrent prompt on same process", {
                httpStatus: 502,
              });
            }
            state.inFlight = true;
            try {
              const blocks = params.prompt as Array<{ type: string; text?: string }>;
              const text = blocks.map((b) => b.text ?? "").join("");
              state.prompts.push(text);
              const isTitle = text.includes("Generate title");
              onUpdate?.({
                sessionUpdate: "agent_thought_chunk",
                content: { type: "text", text: isTitle ? "title_think" : "main_think" },
              });
              // Force real overlap between the two concurrent child processes
              await new Promise((r) => setTimeout(r, isTitle ? 30 : 60));
              if (text.includes("<cortex_tool>")) {
                onUpdate?.({
                  sessionUpdate: "agent_message_chunk",
                  content: {
                    type: "text",
                    text: "MAIN_REPLY",
                  },
                });
              } else {
                onUpdate?.({
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: isTitle ? "TITLE_REPLY" : "MAIN_TURN2" },
                });
              }
              return { stopReason: "end_turn" };
            } finally {
              state.inFlight = false;
            }
          }
          return {};
        },
        async stop() {
          state.stopped = true;
          state.stopCount += 1;
        },
      };
    };

    const backend = new WorkBuddyBackend({
      region: "cn",
      secrets: new MemorySecretStore(),
      runtimeFactory: async () => makeProc(),
    });

    try {
      const [mainEvents, titleEvents] = await Promise.all([
        collect(
          backend.execute({
            request: {
              protocol: "openai_chat",
              model: "mimo-v2.6-pro",
              callerSessionHint: "conv_main",
              messages: [
                { role: "system", content: "SYS" },
                { role: "user", content: "你好，我现在很烦，怎么办？" },
              ],
              tools: [
                { name: "read_file", description: "read", parameters: { type: "object" } },
              ],
              stream: true,
              thinkingDisabled: false,
            },
            actualModel: "mimo-v2.6-pro",
            resolvedEffortWord: "high",
            preset: "enhanced",
            signal: AbortSignal.timeout(5_000),
          }),
        ),
        collect(
          backend.execute({
            request: {
              protocol: "openai_chat",
              model: "mimo-v2.6-pro",
              messages: [{ role: "user", content: "Generate title" }],
              stream: true,
              thinkingDisabled: false,
            },
            actualModel: "mimo-v2.6-pro",
            resolvedEffortWord: "low",
            preset: "raw",
            signal: AbortSignal.timeout(5_000),
          }),
        ),
      ]);

      assert.equal(procStates.length, 2);
      assert.ok(mainEvents.some((e) => e.type === "reasoning_delta" && e.text === "main_think"));
      assert.ok(mainEvents.some((e) => e.type === "text_delta" && e.text === "MAIN_REPLY"));
      assert.ok(titleEvents.some((e) => e.type === "reasoning_delta" && e.text === "title_think"));
      assert.ok(titleEvents.some((e) => e.type === "text_delta" && e.text === "TITLE_REPLY"));

      const mainProc = procStates.find((c) => c.prompts.some((p) => p.includes("我现在很烦")))!;
      const titleProc = procStates.find((c) => c.prompts.some((p) => p.includes("Generate title")))!;
      assert.notEqual(mainProc.id, titleProc.id);
      assert.equal(titleProc.stopped, true);
      assert.equal(titleProc.stopCount, 1);
      assert.equal(mainProc.stopped, false);

      // Turn 2 on conv_main must reuse mainProc and its existing sessionId
      const turn2Events = await collect(
        backend.execute({
          request: {
            protocol: "openai_chat",
            model: "mimo-v2.6-pro",
            callerSessionHint: "conv_main",
            messages: [
              { role: "system", content: "SYS" },
              { role: "user", content: "你好，我现在很烦，怎么办？" },
              { role: "assistant", content: "MAIN_REPLY" },
              { role: "user", content: "继续说" },
            ],
            tools: [
              { name: "read_file", description: "read", parameters: { type: "object" } },
            ],
            stream: true,
            thinkingDisabled: false,
          },
          actualModel: "mimo-v2.6-pro",
          resolvedEffortWord: "high",
          preset: "enhanced",
          signal: AbortSignal.timeout(5_000),
        }),
      );
      assert.equal(procStates.length, 2);
      assert.equal(mainProc.sessions.length, 1);
      assert.ok(turn2Events.some((e) => e.type === "text_delta"));

      backend.close();
      assert.equal(mainProc.stopped, true);
    } finally {
      backend.close();
    }
  });

  it("readChunkWithAbort immediately interrupts stalled SSE reader.read() with CortexError(timeout)", async () => {
    let cancelCalled = false;
    const stalledStream = new ReadableStream<Uint8Array>({
      pull() {
        return new Promise(() => {
          // Never resolves — simulates hung workbuddy-intl cold-start SSE stream
        });
      },
      cancel() {
        cancelCalled = true;
      },
    });
    const reader = stalledStream.getReader();
    const timeoutController = new AbortController();
    const t0 = Date.now();
    const timer = setTimeout(() => {
      timeoutController.abort(
        new CortexError("timeout", "WorkBuddy ACP 请求超时", { httpStatus: 504 }),
      );
    }, 60);

    try {
      await assert.rejects(
        () => readChunkWithAbort(reader, timeoutController.signal, timeoutController.signal),
        (err: unknown) => err instanceof CortexError && err.code === "timeout",
      );
      const elapsed = Date.now() - t0;
      assert.ok(elapsed < 1_000, `expected immediate timeout abort, got ${elapsed}ms`);
      assert.equal(cancelCalled, true);
    } finally {
      clearTimeout(timer);
    }
  });

  it("ensureCodeBuddyIntlProductConfig writes minimal WorkBuddy domain overlay without static models or agents", () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "wb-intl-overlay-"));
    try {
      const fakeCliDir = path.join(tmp, "pkg", "bin");
      const fakeOutDir = path.join(tmp, "intl");
      // Build fake bundled product.json next to fake cli parent dir
      const fakeCli = path.join(fakeCliDir, "codebuddy");
      const fakePkgRoot = path.join(tmp, "pkg");
      mkdirSync(fakePkgRoot, { recursive: true });
      writeFileSync(
        path.join(fakePkgRoot, "product.json"),
        JSON.stringify({
          productName: "CodeBuddy",
          endpoint: "https://www.codebuddy.ai",
          officialEndpoints: ["https://www.codebuddy.ai"],
          authentication: { externalDomain: ["www.codebuddy.ai"] },
          config: { creditPurchaseActions: { "6005": { url: "https://www.codebuddy.ai/plan" } } },
          links: { docs: "https://www.codebuddy.ai/docs" },
          models: [{ id: "old-static-model" }],
          agents: [{ name: "cli", models: ["old-static-model"] }],
        }),
      );
      const outPath = ensureCodeBuddyIntlProductConfig(fakeCli, fakeOutDir);
      assert.ok(outPath);
      const written = JSON.parse(readFileSync(outPath!, "utf8")) as Record<string, unknown>;
      assert.equal(written.productName, "WorkBuddy");
      assert.equal(written.endpoint, "https://www.workbuddy.ai");
      assert.deepEqual(written.officialEndpoints, ["https://www.workbuddy.ai"]);
      assert.equal("models" in written, false);
      assert.equal("agents" in written, false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("parseCodeBuddyAcpCatalog extracts free/multiplier creditBadge and paid-variant flag", () => {
    const models = parseCodeBuddyAcpCatalog(
      {
        models: {
          availableModels: [
            { modelId: "hy4.1-flash", description: "x0.00 credits", _meta: { credits: "x0.00 credits" } },
            { modelId: "hy4.1-flash-paid", description: "x0.03 credits", _meta: { credits: "x0.03 credits" } },
            { modelId: "gpt-6-astra", description: "x6.67", _meta: { credits: "x6.67" } },
          ],
        },
      },
      "workbuddy-cn",
    );
    const freeM = models.find((m) => m.id === "hy4.1-flash");
    const paidM = models.find((m) => m.id === "hy4.1-flash-paid");
    const highM = models.find((m) => m.id === "gpt-6-astra");
    assert.equal(freeM?.creditBadge, "免费");
    assert.equal(Boolean(freeM?.paidOnly), false);
    assert.equal(paidM?.paidOnly, true);
    assert.equal(paidM?.paidLabel, "付费");
    assert.equal(paidM?.creditBadge, "x0.03");
    assert.equal(highM?.creditBadge, "x6.67");
    assert.equal(Boolean(highM?.paidOnly), false);
  });

  it("ensureCodeBuddyIntlProductConfig falls back to built-in domain-only overlay for Windows .cmd shims and overwrites stale files", () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "wb-intl-cmd-shim-"));
    try {
      const fakeOutDir = path.join(tmp, "intl");
      mkdirSync(fakeOutDir, { recursive: true });
      const existingPath = path.join(fakeOutDir, "product-intl.json");
      writeFileSync(existingPath, JSON.stringify({ productName: "Old", models: [{ id: "stale" }] }));

      const fakeCmd = path.join(tmp, "codebuddy.cmd");
      writeFileSync(fakeCmd, '@echo off\r\nnode "%dp0%\\node_modules\\@tencent-ai\\codebuddy-code\\bin\\codebuddy" %*\r\n');

      const outPath = ensureCodeBuddyIntlProductConfig(fakeCmd, fakeOutDir);
      assert.equal(outPath, existingPath);
      const written = JSON.parse(readFileSync(existingPath, "utf8")) as Record<string, unknown>;
      assert.equal(written.productName, "WorkBuddy");
      assert.equal(written.endpoint, "https://www.workbuddy.ai");
      assert.equal("models" in written, false);
      assert.equal("agents" in written, false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("WorkBuddyBackend recovers DeepSeek DSML <｜｜DSML｜｜ invoke name=\"cortex_tool\"> tool calls cleanly", async () => {
    const mockRuntime: CodeBuddyAcpLike = {
      cwd: "/tmp",
      version: "1.106.1",
      cliAccountName: null,
      isAlive: () => true,
      async stop() {},
      async request(method, _params, _signal, onUpdate) {
        if (method === "session/new") {
          return {
            sessionId: "ses_dsml",
            models: { availableModels: [{ modelId: "deepseek-v3.2" }] },
          };
        }
        if (method === "session/set_config_option") {
          return {
            configOptions: [{ id: "model", currentValue: "deepseek-v3.2" }],
          };
        }
        if (method === "session/prompt") {
          onUpdate?.({
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: [
                "<｜｜DSML｜｜ calls>",
                '<｜｜DSML｜｜ invoke name="cortex_tool">{"name":"read","arguments":{"path":"/tmp/SocialService.java","offset":389,"limit":240}}</｜｜DSML｜｜ parameter>',
                "</｜｜DSML｜｜ invoke>",
                "</｜｜DSML｜｜ calls>",
              ].join("\n"),
            },
          });
          return { stopReason: "end_turn" };
        }
        return {};
      },
    };
    const backend = new WorkBuddyBackend({
      region: "cn",
      runtimeFactory: async () => mockRuntime,
    });
    try {
      const evs = await collect(
        backend.execute({
          request: {
            protocol: "openai_chat",
            model: "deepseek-v3.2",
            messages: [{ role: "user", content: "read SocialService.java" }],
            tools: [
              {
                name: "read",
                description: "Read file",
                parameters: { type: "object", properties: { path: { type: "string" } } },
              },
            ],
            stream: true,
            thinkingDisabled: false,
          },
          actualModel: "deepseek-v3.2",
          resolvedEffortWord: null,
          preset: "enhanced",
          signal: AbortSignal.timeout(5_000),
        }),
      );
      const texts = evs.filter((e) => e.type === "text_delta").map((e) => e.text).join("");
      const calls = evs.filter((e) => e.type === "tool_call").map((e) => e.call);
      const done = evs.find((e) => e.type === "done");
      assert.equal(texts, "");
      assert.equal(calls.length, 1);
      assert.equal(calls[0].name, "read");
      assert.deepEqual(JSON.parse(calls[0].arguments), {
        path: "/tmp/SocialService.java",
        offset: 389,
        limit: 240,
      });
      assert.ok(done && done.type === "done");
      assert.equal(done.finishReason, "tool_calls");
    } finally {
      await backend.close();
    }
  });

  it("WorkBuddyBackend self-heals degraded sessions on drift while preserving KV cache on clean fallback and skipping duplicate Assistant turns", async () => {
    let runtimeSeq = 0;
    const promptsBySession: Array<{ sessionId: string; text: string }> = [];
    const stoppedSessions: string[] = [];

    const makeMockRuntime = () => {
      runtimeSeq += 1;
      const sid = `ses_heal_${runtimeSeq}`;
      let turnInSession = 0;
      const rt: CodeBuddyAcpLike = {
        cwd: "/tmp",
        version: "1.106.1",
        cliAccountName: null,
        isAlive: () => true,
        async stop() {
          stoppedSessions.push(sid);
        },
        async request(method, params, _signal, onUpdate) {
          if (method === "session/new") {
            return { sessionId: sid, models: { availableModels: [{ modelId: "deepseek-v4.1-flash" }] } };
          }
          if (method === "session/set_config_option") {
            return { configOptions: [{ id: "model", currentValue: "deepseek-v4.1-flash" }] };
          }
          if (method === "session/prompt") {
            turnInSession += 1;
            const blocks = (params.prompt as Array<{ text?: string }>) ?? [];
            promptsBySession.push({ sessionId: sid, text: blocks.map((b) => b.text ?? "").join("") });
            let reply: string;
            if (sid === "ses_heal_1") {
              // Degraded DSML with repeated wrappers and malformed param close
              reply = [
                "<｜｜DSML｜｜ calls>",
                '<｜｜DSML｜｜ invoke name="read">',
                '<｜｜DSML｜｜ parameter name="path" string="true">/a.java</｜｜DSML｜｜ parameter>',
                '<｜｜DSML｜｜ parameter name="limit" string="false">60｜｜DSML｜｜ parameter>',
                "</｜｜DSML｜｜ calls>",
                "<｜｜DSML｜｜ calls>",
                "<｜｜DSML｜｜ calls>",
              ].join("\n");
            } else if (sid === "ses_heal_2" && turnInSession === 1) {
              // Clean balanced fallback DSML -> must preserve cached session
              reply = [
                "<｜DSML｜function_calls>",
                '<｜DSML｜invoke name="read">',
                '<｜DSML｜parameter name="path" string="true">/b.java</｜DSML｜parameter>',
                "</｜DSML｜invoke>",
                "</｜DSML｜function_calls>",
              ].join("\n");
            } else {
              reply = "最终分析完成。";
            }
            onUpdate?.({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } });
            return { stopReason: "end_turn" };
          }
          return {};
        },
      };
      return rt;
    };

    const backend = new WorkBuddyBackend({
      region: "cn",
      runtimeFactory: async () => makeMockRuntime(),
    });
    const tools = [
      {
        name: "read",
        description: "Read file",
        parameters: { type: "object", properties: { path: { type: "string" }, limit: { type: "number" } } },
      },
    ];
    try {
      // Turn 1: degraded DSML -> call succeeds cleanly AND ses_heal_1 is evicted (not parked)
      const ev1 = await collect(
        backend.execute({
          request: {
            protocol: "openai_chat",
            model: "deepseek-v4.1-flash",
            callerSessionHint: "conv_self_heal",
            messages: [{ role: "user", content: "inspect a.java" }],
            tools,
            stream: true,
            thinkingDisabled: false,
          },
          actualModel: "deepseek-v4.1-flash",
          resolvedEffortWord: null,
          preset: "enhanced",
          signal: AbortSignal.timeout(5_000),
        }),
      );
      const tc1 = ev1.find((e) => e.type === "tool_call");
      assert.ok(tc1 && tc1.type === "tool_call");
      assert.deepEqual(JSON.parse(tc1.call.arguments), { path: "/a.java", limit: 60 });
      assert.ok(stoppedSessions.includes("ses_heal_1"), "degraded session must be disposed instead of parked");

      // Turn 2: opens fresh ses_heal_2 seeded with canonical <cortex_tool> history (zero DSML)
      // Returns clean balanced fallback DSML -> ses_heal_2 MUST remain parked
      const ev2 = await collect(
        backend.execute({
          request: {
            protocol: "openai_chat",
            model: "deepseek-v4.1-flash",
            callerSessionHint: "conv_self_heal",
            messages: [
              { role: "user", content: "inspect a.java" },
              { role: "assistant", content: "", toolCalls: [tc1.call] },
              { role: "tool", toolCallId: tc1.call.id, content: "content of a.java" },
            ],
            tools,
            stream: true,
            thinkingDisabled: false,
          },
          actualModel: "deepseek-v4.1-flash",
          resolvedEffortWord: null,
          preset: "enhanced",
          signal: AbortSignal.timeout(5_000),
        }),
      );
      assert.equal(promptsBySession[1].sessionId, "ses_heal_2");
      assert.ok(promptsBySession[1].text.includes("<cortex_tool>"));
      assert.ok(!promptsBySession[1].text.includes("｜DSML｜"));
      const tc2 = ev2.find((e) => e.type === "tool_call");
      assert.ok(tc2 && tc2.type === "tool_call");
      assert.ok(!stoppedSessions.includes("ses_heal_2"), "fallback_clean session must stay cached");

      // Turn 3: reuses ses_heal_2 and sends ONLY the new tool result (no duplicate Assistant:)
      const ev3 = await collect(
        backend.execute({
          request: {
            protocol: "openai_chat",
            model: "deepseek-v4.1-flash",
            callerSessionHint: "conv_self_heal",
            messages: [
              { role: "user", content: "inspect a.java" },
              { role: "assistant", content: "", toolCalls: [tc1.call] },
              { role: "tool", toolCallId: tc1.call.id, content: "content of a.java" },
              { role: "assistant", content: "", toolCalls: [tc2.call] },
              { role: "tool", toolCallId: tc2.call.id, content: "content of b.java" },
            ],
            tools,
            stream: true,
            thinkingDisabled: false,
          },
          actualModel: "deepseek-v4.1-flash",
          resolvedEffortWord: null,
          preset: "enhanced",
          signal: AbortSignal.timeout(5_000),
        }),
      );
      assert.equal(promptsBySession[2].sessionId, "ses_heal_2");
      assert.ok(promptsBySession[2].text.includes("content of b.java"));
      assert.ok(!promptsBySession[2].text.includes("Assistant:"), "reused session must not duplicate prior Assistant turn");
      assert.ok(!promptsBySession[2].text.includes("content of a.java"));
      const text3 = ev3.filter((e) => e.type === "text_delta").map((e) => e.text).join("");
      assert.equal(text3, "最终分析完成。");
    } finally {
      await backend.close();
    }
  });
});
