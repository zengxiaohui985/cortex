import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import {
  LobsterAIBackend,
  PhanthyBackend,
  TraeBackend,
} from "@cortex/backends";
import type { CanonicalEvent, CanonicalRequest } from "@cortex/contracts";
import { startCortexGateway } from "../../apps/gateway/src/main.ts";
import { TraeAuthManager } from "../../packages/backends/src/families/trae/auth.ts";
import { parseTraeBridgeModelList } from "../../packages/backends/src/families/trae/catalog.ts";
import { fetchTraeCredits } from "../../packages/backends/src/families/trae/credits-and-checkin.ts";
import {
  LOBSTERAI_OFFICIAL_SYSTEM_PROMPT,
  encodeLobsterAIExternalUserMessage,
  isLobsterAIBackgroundAuxRequest,
  safeLobsterSessionTitle,
} from "../../packages/backends/src/families/lobsterai/index.ts";
import {
  LobsterAIDshRpcClient,
  buildLobsterAIDshBrowserCookie,
  parseLobsterAIDshCookieSecret,
} from "../../packages/backends/src/families/lobsterai/dsh-rpc.ts";
import { readPhanthyAccessTokenReadOnly } from "../../packages/backends/src/families/phanthy/discovery.ts";
import {
  fetchPhanthyModels,
  fetchPhanthyQuota,
  fetchPhanthySidecarAuth,
} from "../../packages/backends/src/families/phanthy/credits-and-catalog.ts";
import { fetchLobsterAIModels } from "../../packages/backends/src/families/lobsterai/catalog.ts";
import { runLobsterAICheckin } from "../../packages/backends/src/families/lobsterai/credits-and-checkin.ts";
import {
  CodeoMirrorStore,
  buildCodeoMirrorTurnsFromCanonical,
  mirrorAssistantStreamResult,
} from "../../packages/backends/src/families/phanthy/codeo-mirror.ts";
import { createFrameCollector } from "../../packages/backends/src/shared/debug-trace.ts";

async function withMockServer(
  handler: http.RequestListener,
  fn: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const srv = http.createServer(handler);
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const addr = srv.address() as { port: number };
  try {
    await fn(`http://127.0.0.1:${addr.port}`);
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
  }
}

async function collect(iter: AsyncIterable<CanonicalEvent>): Promise<CanonicalEvent[]> {
  const out: CanonicalEvent[] = [];
  for await (const ev of iter) out.push(ev);
  return out;
}

describe("real TRAE, PhanthyWork, LobsterAI adapters & zero fake metrics", () => {
  it("TRAE: credits, checkin verify, offline state.vscdb catalog & bridge RPC/SSE relay", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-trae-"));
    const storageDir = path.join(tmp, "User", "globalStorage");
    fs.mkdirSync(storageDir, { recursive: true });
    // Build offline state.vscdb
    const vscdb = new DatabaseSync(path.join(storageDir, "state.vscdb"));
    vscdb.exec("CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT)");
    vscdb
      .prepare("INSERT INTO ItemTable (key, value) VALUES (?, ?)")
      .run(
        "uid123:AI.agent.model.model_list_map",
        JSON.stringify({
          solo_agent: [
            {
              name: "deepseek-r1",
              display_name: "DeepSeek R1",
              context_window_tokens: { dev: 128000 },
              max_tokens: 16384,
              multimodal: false,
              reasoning_effort_config: { support_thinking: true, options: ["light", "high", "extra_high"] },
            },
          ],
        }),
      );
    vscdb.close();

    let checkedIn = false;
    const bridgeActions: string[] = [];
    let toolsSeen = false;

    await withMockServer(
      async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.from(c));
        const bodyRaw = Buffer.concat(chunks).toString("utf8");
        const url = req.url || "";

        if (url === "/trae/api/v2/pay/ide_user_ent_usage") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              code: 0,
              total_balance: 185.5,
              balance_summary: [],
              user_entitlement_pack_list: [
                {
                  display_desc: "Monthly Pack",
                  expire_time: 1800000000,
                  entitlement_base_info: { quota: { credits_limit: 300 } },
                  usage: { credits_amount: 114.5 },
                },
              ],
            }),
          );
          return;
        }
        if (url === "/trae/api/v2/ug/checkin_credits/status") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ code: 0, data: { enable: true, checked_in: checkedIn, credits: 30 } }));
          return;
        }
        if (url === "/trae/api/v2/ug/checkin_credits/claim") {
          checkedIn = true;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ code: 0, data: { credits: 30 } }));
          return;
        }
        if (url === "/health") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, bridge: { connected: true } }));
          return;
        }
        if (url === "/rpc") {
          const parsed = JSON.parse(bodyRaw) as { params: Array<{ params: { service: string; method: string; data: Record<string, unknown> } }> };
          const p = parsed.params[0].params;
          bridgeActions.push(`${p.service}.${p.method}`);
          let data: Record<string, unknown> = {};
          if (p.method === "get_agents") data = { agents: [] };
          else if (p.method === "create") data = { agent_type: "custom_agent", agent_id: "relay-1" };
          else if (p.method === "create_chat_session") data = { chat_session_id: "sess-1" };
          else if (p.method === "send_message") {
            const txt = JSON.stringify(p.data.content);
            toolsSeen = txt.includes("<cortex_tool>");
            data = { message_id: "reply-1" };
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, result: { params: { code: 0, data: { code: 0, data } } } }));
          return;
        }
        if (url === "/stream") {
          res.writeHead(200, { "content-type": "text/event-stream" });
          const ans = toolsSeen
            ? 'Calling<cortex_tool>{"name":"ls","arguments":{}}</cortex_tool>'
            : "Hello from TRAE";
          // Emit the real nested harness envelope: params.data.data.{event, payload}
          const wrap = (event: string, payload: Record<string, unknown>) =>
            `event: data\ndata: ${JSON.stringify({ params: { code: 0, data: { code: 0, data: { event, payload } } } })}\n\n`;
          res.write(wrap("plan_item", { id: "i1", reply_to_message_id: "reply-1", reasoning_content: "Thinking..." }));
          res.write(wrap("plan_item", { id: "i1", reply_to_message_id: "reply-1", thought: ans }));
          res.write(wrap("token_usage", { prompt_tokens: 12, completion_tokens: 8 }));
          res.write(wrap("done", { status: "completed" }));
          res.end();
          return;
        }
        res.writeHead(404).end();
      },
      async (baseUrl) => {
        const fakeAuth = new TraeAuthManager({ dataDir: tmp });
        fakeAuth.readSession = async () => ({
          uid: "uid123456",
          jwt: "fake-jwt",
          refreshToken: "fake-ref",
          expiresAtMs: Date.now() + 3_600_000,
          deviceId: "dev-123",
          machineId: "mach-123",
          devicePrivateKeyPem: null,
          devicePublicKeyPem: null,
          product: {
            packageType: "TRAE_CN",
            line: "trae",
            solo: false,
            accountHost: baseUrl,
            agentHost: baseUrl,
            clientVersion: "2.0.0",
            ideVersionCode: "20261124",
            resourcesDir: tmp,
          },
          dataDir: tmp,
        });

        const traceFile = path.join(tmp, "trace.jsonl");
        const backend = new TraeBackend({
          dataDir: tmp,
          bridgeRoot: tmp,
          bridgeUrl: baseUrl,
          bridgeToken: "tok",
          authManager: fakeAuth,
          bridgeAuthManager: fakeAuth,
          fetchImpl: fetch,
          autoStartBridge: false,
          traceFile,
        });

        const quota = await backend.getQuota();
        assert.equal(quota.type, "points");
        if (quota.type === "points") {
          assert.equal(quota.remaining, 185.5);
          assert.equal(quota.total, 300);
          assert.equal(quota.used, 114.5);
        }

        const ci = await backend.runCheckin({ day: "2026-12-29", action: "claim" });
        assert.equal(ci.status, "claimed");
        assert.equal(ci.final, true);
        assert.equal(ci.earnedPoints, 30);

        const models = await backend.listCatalogModels();
        assert.equal(models.length, 1);
        assert.equal(models[0].id, "deepseek-r1");
        assert.deepEqual(models[0].effort.nativeWords, ["light", "high", "extra_high"]);

        const req: CanonicalRequest = {
          protocol: "openai_chat",
          model: "deepseek-r1",
          messages: [{ role: "user", content: "list files" }],
          tools: [{ name: "ls", description: "list", parameters: { type: "object" } }],
          stream: true,
          thinkingDisabled: false,
        };
        const events = await collect(
          backend.execute({
            request: req,
            actualModel: "deepseek-r1",
            resolvedEffortWord: "high",
            preset: "enhanced",
            signal: AbortSignal.timeout(5_000),
          }),
        );
        assert.ok(events.some((e) => e.type === "reasoning_delta" && e.text === "Thinking..."));
        assert.ok(events.some((e) => e.type === "tool_call" && e.call.name === "ls"));
        assert.ok(events.some((e) => e.type === "usage" && e.usage.promptTokens === 12 && e.usage.completionTokens === 8));
        assert.ok(bridgeActions.includes("agent.create"));
        await new Promise((r) => setTimeout(r, 40));
        assert.ok(bridgeActions.includes("lite.delete_chat_session"));
        const traceLines = fs.readFileSync(traceFile, "utf8").trim().split("\n");
        const traceRec = JSON.parse(traceLines[traceLines.length - 1]) as {
          channel: string;
          systemPrompt: string;
          rawResponseFrames: string[];
        };
        assert.equal(traceRec.channel, "trae-bridge");
        assert.ok(traceRec.systemPrompt.includes("Response-format control:"));
        assert.ok(traceRec.rawResponseFrames.length >= 4);
      },
    );

    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("PhanthyWork: local sidecar auth/credits/models, SSE id:null quirk & placeholder bearer", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-phanthy-"));

    let chatAttempts = 0;
    let oauthTokenCalls = 0;
    const capturedCalls: Array<{ url: string; headers: http.IncomingHttpHeaders; body: Record<string, unknown> }> = [];
    await withMockServer(
      async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.from(c));
        const bodyStr = Buffer.concat(chunks).toString("utf8");
        const url = req.url || "";
        if (url === "/oauth/token") {
          oauthTokenCalls += 1;
          res.writeHead(500).end();
          return;
        }
        if (url === "/api/cli/auth/status") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ auth: { loggedIn: true, authMethod: "oauth", apiProvider: "phanthy" } }));
          return;
        }
        if (url === "/api/cli/auth/profile") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ profile: { email: "+86 188****7531", displayName: "+86 188****7531" } }));
          return;
        }
        if (url === "/api/credits-usage") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              available: true,
              balance: { availablePoints: 170, reservedPoints: 0, totalPoints: 300, balancePoints: 170 },
              currentPlan: { resetsAt: "2027-01-01T00:00:00Z" },
            }),
          );
          return;
        }
        if (url === "/api/models") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              models: [
                {
                  id: "phanthy/glm-5",
                  contextWindow: 200000,
                  reasoningVariants: ["low", "high", "max"],
                  capabilities: { glmReasoningEffort: true },
                },
                {
                  id: "phanthy/gpt-5.2",
                  contextWindow: 200000,
                  reasoningVariants: ["low", "high"],
                },
                {
                  id: "phanthy/claude-4.5-sonnet",
                  contextWindow: 200000,
                  capabilities: { thinking: true },
                },
              ],
            }),
          );
          return;
        }
        if (url === "/v1/chat/completions") {
          chatAttempts += 1;
          assert.equal(req.headers.authorization, "Bearer phanthy-local-sidecar");
          capturedCalls.push({ url, headers: req.headers, body: JSON.parse(bodyStr) as Record<string, unknown> });
          assert.ok(!String(req.headers["x-phanthy-session"] || "").includes("cortex"));
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(
            `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "tc_1", type: "function", function: { name: "read", arguments: "{\"p\":" } }] } }] })}\n\n`,
          );
          // Phai-A1 quirk: id: null on subsequent argument delta
          res.write(
            `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: null, function: { arguments: "\"x\"}" } }] } }] })}\n\n`,
          );
          res.write(
            `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 10, completion_tokens: 5 } })}\n\n`,
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }
        if (url === "/v1/responses") {
          capturedCalls.push({ url, headers: req.headers, body: JSON.parse(bodyStr) as Record<string, unknown> });
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "resp-ok" })}\n\n`);
          res.write(`data: ${JSON.stringify({ type: "response.completed", response: { usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 } } })}\n\n`);
          res.end();
          return;
        }
        if (url === "/v1/messages") {
          capturedCalls.push({ url, headers: req.headers, body: JSON.parse(bodyStr) as Record<string, unknown> });
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(`data: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 8 } } })}\n\n`);
          res.write(`data: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "msg-ok" } })}\n\n`);
          res.write(`data: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } })}\n\n`);
          res.end();
          return;
        }
        res.writeHead(404).end();
      },
      async (baseUrl) => {
        const traceFile = path.join(tmp, "phanthy-trace.jsonl");
        const backend = new PhanthyBackend({
          configDir: tmp,
          controlUrl: baseUrl,
          gatewayUrl: `${baseUrl}/v1`,
          clientVersion: "0.2.21",
          traceFile,
          sessionIdProvider: async () => "ses_test12345678",
        });

        const quota = await backend.getQuota();
        assert.equal(quota.type, "points");
        if (quota.type === "points") {
          assert.equal(quota.remaining, 170);
          assert.equal(quota.total, 300);
          assert.equal(quota.used, 130);
        }

        // Cortex must NEVER create .credentials.json or call /oauth/token
        assert.equal(fs.existsSync(path.join(tmp, ".credentials.json")), false);
        assert.equal(oauthTokenCalls, 0);

        const models = await backend.listCatalogModels();
        assert.equal(models[0].id, "glm-5");
        assert.deepEqual(models[0].effort.nativeWords, ["low", "high", "max"]);
        assert.equal(models[0].context.contextTokens, 200000);

        // 1. raw mode passthrough (no Codeo contract injection)
        const rawEvents = await collect(
          backend.execute({
            request: {
              protocol: "openai_chat",
              model: "glm-5",
              messages: [{ role: "system", content: "pure-raw" }, { role: "user", content: "hi" }],
              stream: true,
              thinkingDisabled: false,
            },
            actualModel: "glm-5",
            resolvedEffortWord: "high",
            preset: "raw",
            signal: AbortSignal.timeout(5_000),
          }),
        );
        assert.equal(chatAttempts, 1);
        const tc = rawEvents.find((e) => e.type === "tool_call");
        assert.ok(tc && tc.type === "tool_call");
        assert.equal(tc.call.id, "tc_1");
        assert.equal(tc.call.arguments, '{"p":"x"}');
        const rawSys = String((capturedCalls[0].body.messages as Array<{ content: string }>)[0].content);
        assert.equal(rawSys, "pure-raw");

        // 2. enhanced Codeo chat mode
        await collect(
          backend.execute({
            request: {
              protocol: "openai_chat",
              model: "glm-5",
              messages: [{ role: "system", content: "my-role" }, { role: "user", content: "hi" }],
              stream: true,
              thinkingDisabled: false,
            },
            actualModel: "glm-5",
            resolvedEffortWord: "high",
            preset: "enhanced",
            signal: AbortSignal.timeout(5_000),
          }),
        );
        const cChat = capturedCalls[capturedCalls.length - 1];
        assert.equal(cChat.url, "/v1/chat/completions");
        assert.equal(cChat.headers["x-phanthy-client-source"], "cli");
        assert.equal(cChat.headers["x-phanthy-session"], "ses_test12345678");
        const cChatSys = String((cChat.body.messages as Array<{ content: string }>)[0].content);
        assert.ok(cChatSys.includes("<session-agent-contract>"));
        assert.ok(cChatSys.includes("<agent_rules>\nmy-role\n</agent_rules>"));
        assert.ok(!/opencode/i.test(cChatSys.split("<session-agent-contract>")[0]));

        // 3. enhanced Codeo responses mode (gpt-5.2)
        const respEvs = await collect(
          backend.execute({
            request: {
              protocol: "openai_chat",
              model: "gpt-5.2",
              messages: [{ role: "system", content: "gpt-role" }, { role: "user", content: "hi" }],
              stream: true,
              thinkingDisabled: false,
            },
            actualModel: "gpt-5.2",
            resolvedEffortWord: "high",
            preset: "enhanced",
            signal: AbortSignal.timeout(5_000),
          }),
        );
        assert.ok(respEvs.some((e) => e.type === "text_delta" && e.text === "resp-ok"));
        assert.equal(capturedCalls[capturedCalls.length - 1].url, "/v1/responses");

        // 4. enhanced Codeo messages mode (claude-4.5-sonnet)
        const msgEvs = await collect(
          backend.execute({
            request: {
              protocol: "openai_chat",
              model: "claude-4.5-sonnet",
              messages: [{ role: "system", content: "claude-role" }, { role: "user", content: "hi" }],
              stream: true,
              thinkingDisabled: false,
            },
            actualModel: "claude-4.5-sonnet",
            resolvedEffortWord: "high",
            preset: "enhanced",
            signal: AbortSignal.timeout(5_000),
          }),
        );
        assert.ok(msgEvs.some((e) => e.type === "text_delta" && e.text === "msg-ok"));
        const cMsg = capturedCalls[capturedCalls.length - 1];
        assert.equal(cMsg.url, "/v1/messages");
        assert.equal(cMsg.headers["anthropic-version"], "2023-06-01");

        // Debug trace must mask Authorization token and save verbatim frames
        const traceRaw = fs.readFileSync(traceFile, "utf8");
        assert.ok(!traceRaw.includes("fresh-token"), "debug trace must NEVER leak real bearer token");
        assert.ok(traceRaw.includes("phanthy-codeo"));
        assert.ok(traceRaw.includes("msg-ok"));
      },
    );

    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("LobsterAI: SQLite read-only auth, profile-summary, 3-step checkin, lobsterai_options & skills kept", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-lobster-"));
    const db = new DatabaseSync(path.join(tmp, "lobsterai.sqlite"));
    db.exec("CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT)");
    db.exec("CREATE TABLE cowork_sessions (id TEXT, title TEXT, status TEXT, parent_session_id TEXT, updated_at INTEGER)");
    db.exec("CREATE TABLE local_dsh_session_bindings (cowork_session_id TEXT, dsh_session_id TEXT)");
    db.prepare("INSERT INTO kv VALUES (?, ?)").run("auth_tokens", JSON.stringify({ accessToken: "lb-tok" }));
    db.prepare("INSERT INTO cowork_sessions VALUES (?, ?, ?, ?, ?)").run("cw-1", "Cortex", "active", null, 100);
    db.prepare("INSERT INTO local_dsh_session_bindings VALUES (?, ?)").run("cw-1", "dsh-1");
    db.close();

    let claimed = false;
    let capturedBody: Record<string, unknown> = {};
    let capturedExtMsg = "";

    await withMockServer(
      async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.from(c));
        const bodyRaw = Buffer.concat(chunks).toString("utf8");
        const url = req.url || "";

        if (url === "/api/user/profile-summary") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              code: 0,
              data: { totalCreditsRemaining: 420, creditItems: [{ type: "daily", creditsRemaining: 420, expiresAt: "2027-01-01" }] },
            }),
          );
          return;
        }
        if (url.startsWith("/api/client-activities/slot")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              code: 0,
              data: {
                slotState: "available",
                activity: { activityType: "daily_check_in", activityCode: "daily_ci", configRevision: 7 },
              },
            }),
          );
          return;
        }
        if (url.startsWith("/api/client-activities/daily_ci/context")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              code: 0,
              data: { authenticated: true, lifecycleState: "active", state: { claimedToday: claimed, rewardCredits: 25 } },
            }),
          );
          return;
        }
        if (url === "/api/client-activities/daily_ci/actions/check_in") {
          claimed = true;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ code: 0, data: { result: { activityCode: "daily_ci", actionId: "check_in", creditsGranted: 25 } } }));
          return;
        }
        if (url === "/api/models/available") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              code: 0,
              data: [
                {
                  modelId: "deepseek-flash",
                  contextWindow: 128000,
                  maxOutputTokens: 16384,
                  requestCapabilities: ["lobsterai-options-v1"],
                  thinkingConfig: { defaultLevel: "medium", levels: ["low", "medium", "high", "max"] },
                },
              ],
            }),
          );
          return;
        }
        if (url === "/v1/lobsterai-server/chat/completions") {
          capturedBody = JSON.parse(bodyRaw) as Record<string, unknown>;
          capturedExtMsg = String(req.headers["x-lobsterai-external-user-message"] || "");
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "ok!" } }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`);
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }
        res.writeHead(404).end();
      },
      async (baseUrl) => {
        const port = Number(new URL(baseUrl).port);
        fs.mkdirSync(path.join(tmp, "dsh-profile"), { recursive: true });
        fs.writeFileSync(
          path.join(tmp, "dsh-profile", "loopback-state.json"),
          JSON.stringify({
            version: 1,
            appVersion: "1.2.3",
            ports: { tokenProxy: port },
            proxyToken: "lb-proxy-tok",
            mcpBridgeSecret: "must-never-be-read",
          }),
          { mode: 0o600 },
        );

        const traceFile = path.join(tmp, "lobster-trace.jsonl");
        const backend = new LobsterAIBackend({
          dataDir: tmp,
          origin: baseUrl,
          skipPortVerification: true,
          traceFile,
        });

        const quota = await backend.getQuota();
        assert.equal(quota.type, "points");
        if (quota.type === "points") {
          assert.equal(quota.remaining, 420);
          assert.equal(quota.total, null);
        }

        const ci = await backend.runCheckin({ day: "2026-12-29", action: "claim" });
        assert.equal(ci.status, "claimed");
        assert.equal(ci.final, true);
        assert.equal(ci.earnedPoints, 25);

        const models = await backend.listCatalogModels();
        assert.equal(models[0].id, "deepseek-flash");

        const events = await collect(
          backend.execute({
            request: {
              protocol: "openai_chat",
              model: "deepseek-flash",
              messages: [
                { role: "system", content: "<available_skills>my-skill</available_skills>" },
                { role: "user", content: "<system-reminder>ignore</system-reminder>帮我总结" },
              ],
              stream: true,
              thinkingDisabled: false,
            },
            actualModel: "deepseek-flash",
            resolvedEffortWord: "xhigh",
            preset: "enhanced",
            signal: AbortSignal.timeout(5_000),
          }),
        );
        assert.ok(events.some((e) => e.type === "text_delta" && e.text === "ok!"));
        assert.equal("reasoning_effort" in capturedBody, false, "must NEVER send reasoning_effort");
        assert.deepEqual(capturedBody.lobsterai_options, { version: 1, thinking: { level: "max" } });
        const sysMsg = String((capturedBody.messages as Array<{ content: string }>)[0].content);
        assert.ok(sysMsg.startsWith(LOBSTERAI_OFFICIAL_SYSTEM_PROMPT));
        assert.ok(LOBSTERAI_OFFICIAL_SYSTEM_PROMPT.length > 5000, "must use full 5597-char official LobsterAI prompt");
        assert.ok(sysMsg.includes("<session-agent-contract>"));
        assert.ok(sysMsg.includes("<agent_rules>\n<available_skills>my-skill</available_skills>\n</agent_rules>"));
        const traceRaw = fs.readFileSync(traceFile, "utf8");
        assert.ok(!traceRaw.includes("lb-proxy-tok"), "debug trace must mask proxy token");
        assert.ok(traceRaw.includes("ok!"));
        assert.equal(decodeURIComponent(capturedExtMsg), "帮我总结");
        assert.equal(
          decodeURIComponent(
            encodeLobsterAIExternalUserMessage([
              { role: "user", content: "<system-reminder>hidden</system-reminder>hello" },
            ])!,
          ),
          "hello",
        );
      },
    );

    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("TRAE Bridge-only: auto-bootstraps config and refuses execute before Bridge login (no Direct HTTP)", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-trae-bridge-only-"));
    try {
      const calledUrls: string[] = [];
      const fakeAuth = new TraeAuthManager({ dataDir: tmp });
      fakeAuth.readSession = async () => ({
        uid: "uid-desktop-1",
        jwt: "jwt-desktop-1",
        refreshToken: "ref-1",
        expiresAtMs: Date.now() + 3_600_000,
        deviceId: "dev-1",
        machineId: "mach-1",
        devicePrivateKeyPem: null,
        devicePublicKeyPem: null,
        product: {
          packageType: "TRAE_CN",
          line: "trae",
          solo: false,
          accountHost: "https://api.trae.cn",
          agentHost: "https://trae-api-cn.mchost.guru",
          clientVersion: "3.4.38",
          ideVersionCode: "20261124",
          resourcesDir: tmp,
        },
        dataDir: tmp,
      });

      const backend = new TraeBackend({
        dataDir: tmp,
        bridgeRoot: path.join(tmp, "fresh-bridge"),
        authManager: fakeAuth,
        fetchImpl: async (url) => {
          calledUrls.push(String(url));
          throw new Error("unexpected fetch: " + String(url));
        },
        autoStartBridge: false,
      });

      const bootCfg = backend.ensureBridgeConfig();
      assert.ok(fs.existsSync(bootCfg.configPath));
      assert.equal(bootCfg.baseUrl, "http://127.0.0.1:61915");
      assert.ok(bootCfg.token.length >= 32);
      assert.ok(bootCfg.connectSessionId.length >= 10);

      const authStatus = await backend.getAuthStatus();
      assert.equal(authStatus.authenticated, true);
      assert.ok(authStatus.accountLabel.includes("复用桌面登录"));

      calledUrls.length = 0;
      await assert.rejects(
        () =>
          collect(
            backend.execute({
              request: {
                protocol: "openai_chat",
                model: "deepseek-v4.1-flash-1214",
                messages: [{ role: "user", content: "hi" }],
                stream: true,
                thinkingDisabled: false,
              },
              actualModel: "deepseek-v4.1-flash-1214",
              resolvedEffortWord: "high",
              preset: "enhanced",
              signal: AbortSignal.timeout(5_000),
            }),
          ),
        (err: unknown) =>
          Boolean(err && typeof err === "object" && (err as { code?: string }).code === "channel_unavailable"),
      );
      assert.deepEqual(
        calledUrls.filter((u) => !u.startsWith("http://127.0.0.1:61915/health")),
        [],
        "execute() must NEVER call Direct HTTP or any remote URL before Bridge login",
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("TRAE getQuota prefers bridgeAuthMgr when Bridge is logged in (ignores expired desktop JWT)", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-trae-pref-"));
    await withMockServer(
      async (req, res) => {
        if (req.url === "/trae/api/v2/pay/ide_user_ent_usage") {
          if (req.headers.authorization !== "Cloud-IDE-JWT bridge-jwt") {
            res.writeHead(401).end();
            return;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ code: 0, total_balance: 500, balance_summary: [] }));
          return;
        }
        res.writeHead(404).end();
      },
      async (baseUrl) => {
        const makeAuth = (jwt: string) => {
          const mgr = new TraeAuthManager({ dataDir: tmp });
          mgr.readSession = async () => ({
            uid: "u1",
            jwt,
            refreshToken: "r1",
            expiresAtMs: Date.now() + 3_600_000,
            deviceId: "d1",
            machineId: "m1",
            devicePrivateKeyPem: null,
            devicePublicKeyPem: null,
            product: {
              packageType: "TRAE_CN",
              line: "trae",
              solo: false,
              accountHost: baseUrl,
              agentHost: baseUrl,
              clientVersion: "3.4.38",
              ideVersionCode: "20261124",
              resourcesDir: tmp,
            },
            dataDir: tmp,
          });
          return mgr;
        };
        const backend = new TraeBackend({
          dataDir: tmp,
          bridgeRoot: tmp,
          authManager: makeAuth("expired-desktop-jwt"),
          bridgeAuthManager: makeAuth("bridge-jwt"),
          fetchImpl: fetch,
          autoStartBridge: false,
        });
        const q = await backend.getQuota();
        assert.equal(q.type, "points");
        if (q.type === "points") assert.equal(q.remaining, 500);
      },
    );
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("fresh /admin/api/channels hides unimplemented qoder stub and reports null latency/successRate", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-honest-"));
    const gw = await startCortexGateway({ port: 0, dataDir: tmp, useMemorySecrets: true });
    try {
      const headers = {
        "content-type": "application/json",
        "x-cortex-admin-session": gw.adminSession,
      };
      const addQoder = await fetch(`${gw.url}/admin/api/channels`, {
        method: "POST",
        headers,
        body: JSON.stringify({ catalogId: "qoder" }),
      });
      assert.equal(addQoder.status, 404);

      const addOpenAI = await fetch(`${gw.url}/admin/api/channels`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          catalogId: "openai-custom",
          name: "fresh-honest",
          baseUrl: "http://127.0.0.1:9/v1",
        }),
      });
      assert.equal(addOpenAI.status, 201);

      const res = await fetch(`${gw.url}/admin/api/channels`, { headers });
      assert.equal(res.status, 200);
      const json = (await res.json()) as {
        items: Array<{ id: string; latency: number | null; successRate: number | null; authenticated: boolean }>;
        catalog: Array<{ id: string }>;
      };
      assert.ok(!json.catalog.some((c) => c.id === "qoder"));
      const item = json.items.find((x) => x.id === "openai:fresh-honest");
      assert.ok(item);
      assert.equal(item.latency, null);
      assert.equal(item.successRate, null);
    } finally {
      await gw.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("CodeoMirrorStore mirrors user & assistant turns idempotently with task metadata", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-codeo-mirror-"));
    try {
      const dbPath = path.join(tmp, "opencode.db");
      const db = new DatabaseSync(dbPath);
      db.exec(`
        CREATE TABLE session (id TEXT PRIMARY KEY, metadata TEXT, time_updated INTEGER);
        CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
        CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
      `);
      db.prepare("INSERT INTO session (id, metadata, time_updated) VALUES (?, ?, ?)").run(
        "ses_testmirror123456",
        JSON.stringify({ permissionMode: "default" }),
        1000,
      );
      db.close();

      const store = new CodeoMirrorStore({ dbPath, now: () => 2000 });
      const turns = buildCodeoMirrorTurnsFromCanonical([
        { role: "system", content: "sys" },
        { role: "user", content: "<env>cwd</env>你好" },
      ]);
      const r1 = await store.syncTurns({
        sessionId: "ses_testmirror123456",
        workDir: "/tmp/work",
        model: "glm-5.3-flash",
        turns,
      });
      assert.equal(r1.inserted, 1);

      await mirrorAssistantStreamResult(store, {
        sessionId: "ses_testmirror123456",
        workDir: "/tmp/work",
        model: "glm-5.3-flash",
        text: "你好！",
        reasoning: "greeting",
        finishReason: "stop",
        toolCalls: [],
      });

      // Re-sync same conversation omitting reasoning_content must NOT duplicate turns
      const r2 = await store.syncTurns({
        sessionId: "ses_testmirror123456",
        workDir: "/tmp/work",
        model: "glm-5.3-flash",
        turns: buildCodeoMirrorTurnsFromCanonical([
          { role: "user", content: "你好" },
          { role: "assistant", content: "你好！" },
        ]),
      });
      assert.equal(r2.inserted, 0);

      const checkDb = new DatabaseSync(dbPath, { readOnly: true });
      const msgCnt = (checkDb.prepare("SELECT count(*) AS c FROM message WHERE session_id=?").get("ses_testmirror123456") as { c: number }).c;
      const sessRow = checkDb.prepare("SELECT metadata, time_updated FROM session WHERE id=?").get("ses_testmirror123456") as { metadata: string; time_updated: number };
      checkDb.close();
      assert.equal(msgCnt, 2);
      assert.ok(sessRow.time_updated >= 2000);
      assert.equal(JSON.parse(sessRow.metadata).workspaceKind, "task");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("TRAE Plan A reuses session with incremental delta & stable nonce, rebuilds on foreign assistant detour, and deletes on close()", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-trae-plan-a-"));
    let sessionSeq = 0;
    const createdIds: string[] = [];
    const deletedIds: string[] = [];
    const sentPayloads: Array<{ chat_session_id: string; text: string }> = [];

    await withMockServer(
      async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};

        if (req.url === "/health") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, bridge: { connected: true } }));
          return;
        }
        if (req.url === "/rpc") {
          const { service, method, data } = body.params[0].params;
          let out: Record<string, unknown> = {};
          if (service === "agent" && method === "get_agents") out = { agents: [{ unique_name: "pure_relay_agent", agent_type: "custom_agent", agent_id: "ag1", built_in_tool_list: [], mcp_list: [], prompt: "" }] };
          else if (service === "model" && method === "model_list_by_function") out = { solo_agent: [{ model_name: "deepseek-r1", display_name: "DeepSeek", config_name: "deepseek-r1", reasoning_effort_config: { support_thinking: true, options: ["high"] } }] };
          else if (service === "lite" && method === "create_chat_session") {
            sessionSeq += 1;
            const id = `cs_${sessionSeq}`;
            createdIds.push(id);
            out = { chat_session_id: id, local_project_id: `p_${sessionSeq}` };
          } else if (service === "lite" && method === "send_message") {
            const textPart = (data.content as Array<{ type: string; text_content?: string }>).find((p) => p.type === "text")?.text_content ?? "";
            sentPayloads.push({ chat_session_id: String(data.chat_session_id), text: textPart });
            out = { message_id: `u_${sentPayloads.length}` };
          } else if (service === "lite" && method === "delete_chat_session") {
            deletedIds.push(String(data.chat_session_id));
            out = {};
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, result: { params: { code: 0, data: { code: 0, data: out } } } }));
          return;
        }
        if (req.url === "/stream") {
          const sent = sentPayloads[sentPayloads.length - 1]?.text ?? "";
          const reply = `reply_${sentPayloads.length}`;
          res.writeHead(200, { "content-type": "text/event-stream" });
          const pkt = (event: string, payload: Record<string, unknown>) =>
            `event: data\ndata: ${JSON.stringify({ params: { code: 0, data: { code: 0, data: { event, payload } } } })}\n\n`;
          res.write("event: stream_ready\ndata: {}\n\n");
          res.write(pkt("plan_item", { id: "1", thought: reply }));
          res.write(pkt("done", {}));
          res.write("event: end\ndata: {}\n\n");
          res.end();
          return;
        }
        res.writeHead(404).end();
      },
      async (baseUrl) => {
        const fakeAuth = new TraeAuthManager({ dataDir: tmp });
        fakeAuth.readSession = async () => ({
          uid: "uid-a",
          jwt: "jwt-a",
          refreshToken: "ref-a",
          expiresAtMs: Date.now() + 3_600_000,
          deviceId: "d1",
          machineId: "m1",
          devicePrivateKeyPem: null,
          devicePublicKeyPem: null,
          product: { packageType: "TRAE_CN", line: "trae", solo: false, accountHost: baseUrl, agentHost: baseUrl, clientVersion: "3.4.38", ideVersionCode: "20261124", resourcesDir: tmp },
          dataDir: tmp,
        });
        const backend = new TraeBackend({
          dataDir: tmp,
          bridgeRoot: tmp,
          bridgeUrl: baseUrl,
          bridgeToken: "tok",
          authManager: fakeAuth,
          bridgeAuthManager: fakeAuth,
          fetchImpl: fetch,
          autoStartBridge: false,
        });

        const tools = [{ name: "ls", description: "list", parameters: { type: "object" } }];
        const hint = "conv_stable_plan_a";

        // Turn 1: fresh session
        await collect(
          backend.execute({
            request: {
              protocol: "openai_chat",
              model: "deepseek-r1",
              messages: [
                { role: "system", content: "CLIENT_LONG_SYSTEM_PROMPT" },
                { role: "user", content: "first question" },
              ],
              tools,
              stream: true,
              thinkingDisabled: false,
              callerSessionHint: hint,
            },
            actualModel: "deepseek-r1",
            resolvedEffortWord: "high",
            preset: "enhanced",
            signal: AbortSignal.timeout(5_000),
          }),
        );
        assert.deepEqual(createdIds, ["cs_1"]);
        assert.ok(sentPayloads[0].text.includes("<cortex_tool>"));
        const sysIdx = sentPayloads[0].text.indexOf("CLIENT_LONG_SYSTEM_PROMPT");
        const toolsIdx = sentPayloads[0].text.indexOf("Client tools:");
        const userIdx = sentPayloads[0].text.indexOf("first question");
        const tailIdx = sentPayloads[0].text.indexOf("Response-format control:");
        assert.ok(sysIdx !== -1 && toolsIdx !== -1 && userIdx !== -1 && tailIdx !== -1);
        assert.ok(sysIdx < toolsIdx, "Client tools must appear after leading client system prompt");
        assert.ok(toolsIdx < userIdx, "Client tools must appear before conversation messages");
        assert.ok(userIdx < tailIdx, "Tail control must appear after conversation messages");
        assert.ok(sentPayloads[0].text.includes("Active client tools for this turn: [ls]"));
        assert.ok(sentPayloads[0].text.includes("`finish`"));

        // Turn 2: same hint + prefix + assistant reply + follow-up -> REUSES cs_1 & nonce1 with delta only
        await collect(
          backend.execute({
            request: {
              protocol: "openai_chat",
              model: "deepseek-r1",
              messages: [
                { role: "system", content: "CLIENT_LONG_SYSTEM_PROMPT" },
                { role: "user", content: "first question" },
                { role: "assistant", content: "reply_1" },
                { role: "user", content: "second question" },
              ],
              tools,
              stream: true,
              thinkingDisabled: false,
              callerSessionHint: hint,
            },
            actualModel: "deepseek-r1",
            resolvedEffortWord: "high",
            preset: "enhanced",
            signal: AbortSignal.timeout(5_000),
          }),
        );
        assert.deepEqual(createdIds, ["cs_1"]);
        assert.equal(sentPayloads[1].chat_session_id, "cs_1");
        assert.ok(!sentPayloads[1].text.includes("CLIENT_LONG_SYSTEM_PROMPT"), "Turn 2 must send delta only");
        assert.ok(!sentPayloads[1].text.includes("first question"), "Turn 2 must send delta only");
        assert.ok(sentPayloads[1].text.includes("second question"));
        assert.ok(sentPayloads[1].text.includes("Active client tools for this turn: [ls]"));
        assert.ok(sentPayloads[1].text.includes("`finish`"));
        assert.ok(sentPayloads[1].text.includes("<cortex_tool>"));

        // Turn 3: foreign assistant detour in delta -> deletes cs_1 & creates cs_2
        await collect(
          backend.execute({
            request: {
              protocol: "openai_chat",
              model: "deepseek-r1",
              messages: [
                { role: "system", content: "CLIENT_LONG_SYSTEM_PROMPT" },
                { role: "user", content: "first question" },
                { role: "assistant", content: "reply_1" },
                { role: "user", content: "second question" },
                { role: "assistant", content: "reply_2" },
                { role: "user", content: "ask pwork" },
                { role: "assistant", content: "pwork answer" },
                { role: "user", content: "back to trae" },
              ],
              tools,
              stream: true,
              thinkingDisabled: false,
              callerSessionHint: hint,
            },
            actualModel: "deepseek-r1",
            resolvedEffortWord: "high",
            preset: "enhanced",
            signal: AbortSignal.timeout(5_000),
          }),
        );
        await new Promise((r) => setTimeout(r, 30));
        assert.deepEqual(createdIds, ["cs_1", "cs_2"]);
        assert.ok(deletedIds.includes("cs_1"));
        assert.equal(sentPayloads[2].chat_session_id, "cs_2");

        // close() cleans up parked cs_2
        backend.close();
        await new Promise((r) => setTimeout(r, 30));
        assert.ok(deletedIds.includes("cs_2"));
      },
    );
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("createFrameCollector preserves pinned token_usage frames past truncation window", () => {
    const fc = createFrameCollector();
    for (let i = 0; i < 40; i += 1) {
      const isUsage = i === 28;
      fc.push(isUsage ? '{"event":"token_usage","prompt_tokens":123}' : `frame_${i}`, isUsage);
    }
    const frames = fc.getFrames();
    assert.ok(frames.some((f) => f.includes('"token_usage"')));
    assert.ok(frames.some((f) => f.includes("omitted")));
  });

  it("PhanthyBackend extracts real Working directory from OpenCode <env> instead of process.cwd()", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-phanthy-cwd-"));
    let seenWorkDir = "";
    let seenSystem = "";
    await withMockServer(
      async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        if (req.url === "/v1/chat/completions") {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          seenSystem = String(body.messages[0].content);
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] })}\n\n`);
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }
        if (req.url === "/api/models") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ models: [] }));
          return;
        }
        res.writeHead(404).end();
      },
      async (baseUrl) => {
        const backend = new PhanthyBackend({
          configDir: tmp,
          gatewayUrl: `${baseUrl}/v1`,
          controlUrl: baseUrl,
          sessionIdProvider: async ({ workDir }) => {
            seenWorkDir = workDir;
            return "ses_cwdtest1234567";
          },
          fetchImpl: fetch,
        });
        await collect(
          backend.execute({
            request: {
              protocol: "openai_chat",
              model: "glm-5.3-flash",
              messages: [
                { role: "system", content: "<env>\n  Working directory: /Users/demo/my-app\n  Platform: darwin\n</env>" },
                { role: "user", content: "hi" },
              ],
              stream: true,
              thinkingDisabled: false,
            },
            actualModel: "glm-5.3-flash",
            resolvedEffortWord: "high",
            preset: "enhanced",
            signal: AbortSignal.timeout(5_000),
          }),
        );
      },
    );
    fs.rmSync(tmp, { recursive: true, force: true });
    assert.equal(seenWorkDir, "/Users/demo/my-app");
    assert.ok(seenSystem.includes("Working directory: /Users/demo/my-app"));
  });

  it("LobsterAI DSH RPC cookie parser extracts only browser-session secret and ignores mcpBridgeSecret", () => {
    const validSecret = Buffer.alloc(32, 7).toString("base64url");
    const mcpSecret = Buffer.alloc(32, 9).toString("base64url");
    const yaml = [
      "records:",
      "  mcpBridgeSecret:",
      `    secret: "${mcpSecret}"`,
      "  client-connection/browser-session:",
      `    secret: "${validSecret}"`,
      "  other:",
      '    secret: "nope"',
    ].join("\n");
    assert.equal(parseLobsterAIDshCookieSecret(yaml), validSecret);
    const cookie = buildLobsterAIDshBrowserCookie(51234, validSecret, 1_000_000);
    assert.ok(cookie.cookieHeader.startsWith("dsh-auth-"));
    assert.ok(cookie.cookieHeader.includes("=v1."));
    assert.equal(cookie.expiresAt, 1_000_000 + 86_400_000);
  });

  it("LobsterAI autoCreateSession creates 1 session per OpenCode conversation, reuses on Turn 2, and skips title-gen aux calls", async () => {
    assert.equal(
      isLobsterAIBackgroundAuxRequest(
        [{ role: "user", content: "Here is the first message of a conversation:\n你好" }],
        false,
      ),
      true,
    );
    assert.equal(
      isLobsterAIBackgroundAuxRequest(
        [{ role: "system", content: "You name conversations so the user can find them later." }, { role: "user", content: "你好" }],
        false,
      ),
      true,
    );
    assert.equal(
      isLobsterAIBackgroundAuxRequest([{ role: "user", content: "你好，帮我查一下日志" }], false),
      false,
    );
    assert.equal(
      safeLobsterSessionTitle([{ role: "user", content: "<env>x</env>Cortex 重构方案" }]),
      "重构方案",
    );

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-lb-auto-"));
    const profileDir = path.join(tmp, "dsh-profile");
    fs.mkdirSync(profileDir, { recursive: true });
    const dbPath = path.join(tmp, "lobsterai.sqlite");
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE cowork_sessions (id TEXT PRIMARY KEY, title TEXT NOT NULL, status TEXT NOT NULL, parent_session_id TEXT, updated_at INTEGER NOT NULL);
      CREATE TABLE local_dsh_session_bindings (cowork_session_id TEXT PRIMARY KEY, dsh_session_id TEXT NOT NULL UNIQUE);
    `);
    db.prepare("INSERT INTO kv (key, value) VALUES (?, ?)").run(
      "auth_tokens",
      JSON.stringify({ accessToken: "lb-access-tok" }),
    );
    db.prepare("INSERT INTO cowork_sessions (id, title, status, parent_session_id, updated_at) VALUES (?, ?, ?, ?, ?)").run(
      "cowork_fallback_1",
      "Fallback",
      "completed",
      null,
      1000,
    );
    db.close();

    const secret = Buffer.alloc(32, 11).toString("base64url");
    fs.writeFileSync(
      path.join(profileDir, ".credentials.yaml"),
      `client-connection/browser-session:\n  secret: "${secret}"\n`,
      { mode: 0o600 },
    );

    let dshCreatedCount = 0;
    let dshRenamedTitle = "";
    let dshSeedText = "";
    const proxySessions: Array<{ cowork?: string; dsh?: string }> = [];

    await withMockServer(
      async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};

        if (req.url === "/v1/lobsterai-server/chat/completions") {
          proxySessions.push({
            cowork: String(req.headers["x-lobsterai-session"] || ""),
            dsh: String(req.headers["x-lobsterai-dsh-session"] || ""),
          });
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] })}\n\n`);
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }
        if (req.url?.startsWith("/api/")) {
          const method = req.url.slice("/api/".length);
          let value: Record<string, unknown> = {};
          if (method === "session/list") value = { items: [] };
          else if (method === "session/create") {
            dshCreatedCount += 1;
            const dshId = `session-auto-${dshCreatedCount}`;
            value = { sessionId: dshId };
          } else if (method === "session/rename") {
            dshRenamedTitle = String(body.payload?.args?.request?.title || "");
            value = {};
          } else if (method === "session/state") {
            value = { cursor: 0 };
          } else if (method === "session/prompt") {
            // Simulate desktop ExternalSessionSync materializing the cowork session row
            const dshId = String(body.payload?.args?.request?.sessionId || "");
            dshSeedText = String(body.payload?.args?.request?.content?.[0]?.text || "");
            const wdb = new DatabaseSync(dbPath);
            wdb.prepare("INSERT INTO cowork_sessions (id, title, status, parent_session_id, updated_at) VALUES (?, ?, ?, ?, ?)").run(
              `cowork-auto-${dshCreatedCount}`,
              dshRenamedTitle || "新会话",
              "idle",
              null,
              Date.now(),
            );
            wdb.prepare("INSERT INTO local_dsh_session_bindings (cowork_session_id, dsh_session_id) VALUES (?, ?)").run(
              `cowork-auto-${dshCreatedCount}`,
              dshId,
            );
            wdb.close();
            value = { accepted: true };
          } else if (method === "session/events") {
            value = {
              records: [{ event: { seq: 1, type: "turn/end", data: { reason: { kind: "completed" } } } }],
              cursor: 1,
              hasMore: false,
            };
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ result: { ok: true, value } }));
          return;
        }
        res.writeHead(404).end();
      },
      async (baseUrl) => {
        const port = Number(new URL(baseUrl).port);
        fs.writeFileSync(
          path.join(profileDir, "loopback-state.json"),
          JSON.stringify({ version: 1, appVersion: "1.0.0", ports: { tokenProxy: port }, proxyToken: "ptok" }),
          { mode: 0o600 },
        );

        const dshRpc = new LobsterAIDshRpcClient({
          dataDir: tmp,
          fixedPort: port,
          fetchImpl: fetch,
          readSecret: async () => secret,
        });
        const backend = new LobsterAIBackend({
          dataDir: tmp,
          origin: baseUrl,
          fetchImpl: fetch,
          skipPortVerification: true,
          autoCreateSession: true,
          dshRpc,
          sessionBindPollMs: 10,
          sessionBindTimeoutMs: 2_000,
        });

        // Turn 1: creates 1 native session
        await collect(
          backend.execute({
            request: {
              protocol: "openai_chat",
              model: "deepseek-flash",
              messages: [{ role: "user", content: "帮我检查今天日志" }],
              stream: true,
              thinkingDisabled: false,
              callerSessionHint: "conv_lb_1",
            },
            actualModel: "deepseek-flash",
            resolvedEffortWord: null,
            preset: "enhanced",
            signal: AbortSignal.timeout(5_000),
          }),
        );
        // Turn 2: same conversation key -> REUSES exact same session, no second session/create
        await collect(
          backend.execute({
            request: {
              protocol: "openai_chat",
              model: "deepseek-flash",
              messages: [
                { role: "user", content: "帮我检查今天日志" },
                { role: "assistant", content: "ok" },
                { role: "user", content: "再看一下报错" },
              ],
              stream: true,
              thinkingDisabled: false,
              callerSessionHint: "conv_lb_1",
            },
            actualModel: "deepseek-flash",
            resolvedEffortWord: null,
            preset: "enhanced",
            signal: AbortSignal.timeout(5_000),
          }),
        );
        // Aux title-gen request -> skips session/create and uses fallback
        await collect(
          backend.execute({
            request: {
              protocol: "openai_chat",
              model: "deepseek-flash",
              messages: [{ role: "user", content: "Here is the first message of a conversation:\n帮我检查今天日志" }],
              stream: true,
              thinkingDisabled: false,
              callerSessionHint: "conv_title_aux",
            },
            actualModel: "deepseek-flash",
            resolvedEffortWord: null,
            preset: "enhanced",
            signal: AbortSignal.timeout(5_000),
          }),
        );
      },
    );

    fs.rmSync(tmp, { recursive: true, force: true });
    assert.equal(dshCreatedCount, 1);
    assert.equal(dshRenamedTitle, "帮我检查今天日志");
    assert.ok(dshSeedText.includes("帮我检查今天日志"));
    assert.ok(!dshSeedText.includes("请只回复两个字：收到"));
    assert.deepEqual(proxySessions[0], { cowork: "cowork-auto-1", dsh: "session-auto-1" });
    assert.deepEqual(proxySessions[1], { cowork: "cowork-auto-1", dsh: "session-auto-1" });
    assert.ok(proxySessions[2].cowork, "aux title-gen reuses existing desktop session without creating a new one");
  });

  it("extracts real non-secret account profile labels for TRAE, LobsterAI & PhanthyWork", async () => {
    // 1. TRAE username + masked mobile + planTier
    const traeTmp = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-trae-acct-"));
    const fakeAuth = new TraeAuthManager({ dataDir: traeTmp });
    fakeAuth.readSession = async () => ({
      uid: "4135680290596170",
      jwt: "jwt",
      refreshToken: "ref",
      expiresAtMs: Date.now() + 3_600_000,
      deviceId: "d1",
      machineId: "m1",
      devicePrivateKeyPem: null,
      devicePublicKeyPem: null,
      product: { packageType: "TRAE_CN", line: "trae", solo: false, accountHost: "http://127.0.0.1", agentHost: "http://127.0.0.1", clientVersion: "3.4.38", ideVersionCode: "20261124", resourcesDir: traeTmp },
      dataDir: traeTmp,
      username: "曾同学",
      mobile: "158******15",
      planTier: "Free",
    });
    const traeBackend = new TraeBackend({
      dataDir: traeTmp,
      bridgeRoot: traeTmp,
      authManager: fakeAuth,
      bridgeAuthManager: fakeAuth,
      autoStartBridge: false,
      fetchImpl: async () => new Response(JSON.stringify({ ok: false }), { status: 503 }),
    });
    const traeStatus = await traeBackend.getAuthStatus();
    assert.equal(traeStatus.accountLabel, "曾同学 · 158******15 · Free · 已登录（按需后台启动）");
    fs.rmSync(traeTmp, { recursive: true, force: true });

    // 2. LobsterAI kv['auth_user'] nickname + personal mode
    const lbTmp = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-lb-acct-"));
    const lbDb = new DatabaseSync(path.join(lbTmp, "lobsterai.sqlite"));
    lbDb.exec("CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT);");
    lbDb.prepare("INSERT INTO kv (key, value) VALUES (?, ?)").run("auth_tokens", JSON.stringify({ accessToken: "tok" }));
    lbDb.prepare("INSERT INTO kv (key, value) VALUES (?, ?)").run(
      "auth_user",
      JSON.stringify({ nickname: "158****1315", phone: "15870751315", userId: "200902", accountMode: "personal" }),
    );
    lbDb.close();
    const lbBackend = new LobsterAIBackend({ dataDir: lbTmp, skipPortVerification: true });
    const lbStatus = await lbBackend.getAuthStatus();
    assert.equal(lbStatus.accountLabel, "158****1315 · 个人版 · 桌面端未运行");
    fs.rmSync(lbTmp, { recursive: true, force: true });

    // 3. PhanthyWork local sidecar /api/cli/auth/status + /api/cli/auth/profile label
    const phTmp = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-ph-acct-"));
    const phProfile = new PhanthyBackend({
      configDir: phTmp,
      gatewayUrl: "http://127.0.0.1:1/v1",
      controlUrl: "http://127.0.0.1:2",
      sessionIdProvider: async () => "ses_x",
      fetchImpl: async (url) => {
        if (String(url).endsWith("/api/cli/auth/status")) {
          return new Response(JSON.stringify({ auth: { loggedIn: true } }), { status: 200 });
        }
        if (String(url).endsWith("/api/cli/auth/profile")) {
          return new Response(
            JSON.stringify({ profile: { displayName: "+86 188****7531", email: "+86 188****7531" } }),
            { status: 200 },
          );
        }
        return new Response("{}", { status: 404 });
      },
    });
    assert.equal((await phProfile.getAuthStatus()).accountLabel, "+86 188****7531 · Codeo 已连接");

    const phFallback = new PhanthyBackend({
      configDir: phTmp,
      gatewayUrl: "http://127.0.0.1:1/v1",
      controlUrl: "http://127.0.0.1:2",
      sessionIdProvider: async () => "ses_x",
      fetchImpl: async (url) => {
        if (String(url).endsWith("/api/cli/auth/status")) {
          return new Response(JSON.stringify({ auth: { loggedIn: true } }), { status: 200 });
        }
        return new Response("{}", { status: 404 });
      },
    });
    assert.equal((await phFallback.getAuthStatus()).accountLabel, "PhanthyWork · Codeo 已连接");
    fs.rmSync(phTmp, { recursive: true, force: true });
  });

  it("PhanthyWork: zero credential management (empty configDir never writes or calls /oauth/token)", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-ph-zerocred-"));
    try {
      const seenUrls: string[] = [];
      const backend = new PhanthyBackend({
        configDir: tmp,
        controlUrl: "http://127.0.0.1:2",
        gatewayUrl: "http://127.0.0.1:1/v1",
        sessionIdProvider: async () => "ses_zero",
        fetchImpl: async (url, init) => {
          const u = String(url);
          seenUrls.push(u);
          if (u.endsWith("/api/cli/auth/status")) {
            return new Response(JSON.stringify({ auth: { loggedIn: true } }), { status: 200 });
          }
          if (u.endsWith("/api/cli/auth/profile")) {
            return new Response(
              JSON.stringify({ profile: { displayName: "Alice", email: "alice@example.com" } }),
              { status: 200 },
            );
          }
          if (u.endsWith("/api/credits-usage")) {
            return new Response(
              JSON.stringify({
                available: true,
                balance: { availablePoints: 1200, totalPoints: 1500 },
              }),
              { status: 200 },
            );
          }
          if (u.endsWith("/api/models")) {
            return new Response(
              JSON.stringify({
                models: [
                  { id: "phanthy/deepseek-v4.1-flash-1214", contextWindow: 1048576, reasoningVariants: ["none", "low", "high", "max"] },
                ],
              }),
              { status: 200 },
            );
          }
          if (u.endsWith("/v1/chat/completions")) {
            assert.equal(new Headers(init?.headers).get("authorization"), "Bearer phanthy-local-sidecar");
            const sse = [
              `data: ${JSON.stringify({ choices: [{ delta: { content: "OK" }, finish_reason: "stop" }] })}\n\n`,
              "data: [DONE]\n\n",
            ].join("");
            return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
          }
          return new Response("{}", { status: 404 });
        },
      });

      const status = await backend.getAuthStatus();
      assert.equal(status.authenticated, true);
      assert.equal(status.accountLabel, "Alice · alice@example.com · Codeo 已连接");
      const quota = await backend.getQuota();
      assert.equal(quota.type, "points");
      if (quota.type === "points") assert.equal(quota.remaining, 1200);
      const models = await backend.listCatalogModels();
      assert.equal(models[0].id, "deepseek-v4.1-flash-1214");
      assert.equal(models[0].context.contextTokens, 1048576);
      assert.deepEqual(models[0].effort.nativeWords, ["none", "low", "high", "max"]);

      const events = await collect(
        backend.execute({
          request: {
            protocol: "openai_chat",
            model: "deepseek-v4.1-flash-1214",
            messages: [{ role: "user", content: "hi" }],
            stream: true,
            thinkingDisabled: false,
          },
          actualModel: "deepseek-v4.1-flash-1214",
          resolvedEffortWord: "high",
          preset: "raw",
          signal: AbortSignal.timeout(5_000),
        }),
      );
      assert.ok(events.some((e) => e.type === "text_delta" && e.text === "OK"));
      assert.ok(seenUrls.every((u) => !u.includes("/oauth/token")));
      assert.deepEqual(fs.readdirSync(tmp), []);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("PhanthyWork: offline desktop reports honest unstarted status/quota and 503 on execute", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-ph-offline-"));
    try {
      const offlineFetch: typeof fetch = async () => new Response("", { status: 404 });
      const backend = new PhanthyBackend({
        configDir: tmp,
        fetchImpl: offlineFetch,
      });

      const status = await backend.getAuthStatus();
      assert.equal(status.authenticated, false);
      assert.equal(status.accountLabel, "桌面端未启动");

      const quota = await backend.getQuota();
      assert.deepEqual(quota, {
        type: "usage_only",
        label: "桌面端未启动",
        detail: "请先启动 PhanthyWork 桌面端",
      });

      assert.deepEqual(await fetchPhanthyQuota(null, offlineFetch), {
        type: "usage_only",
        label: "桌面端未启动",
        detail: "请先启动 PhanthyWork 桌面端",
      });

      await assert.rejects(
        () =>
          collect(
            backend.execute({
              request: {
                protocol: "openai_chat",
                model: "glm-5",
                messages: [{ role: "user", content: "hi" }],
                stream: true,
                thinkingDisabled: false,
              },
              actualModel: "glm-5",
              resolvedEffortWord: null,
              preset: "raw",
              signal: AbortSignal.timeout(5_000),
            }),
          ),
        (err: unknown) =>
          err instanceof Error &&
          err.message.includes("PhanthyWork 桌面端未启动") &&
          (err as { httpStatus?: number }).httpStatus === 503,
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("PhanthyWork: unauthenticated desktop reports logged-out status and failed probe", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-ph-loggedout-"));
    try {
      const mockFetch: typeof fetch = async (url) => {
        if (String(url).endsWith("/api/cli/auth/status")) {
          return new Response(JSON.stringify({ auth: { loggedIn: false } }), { status: 200 });
        }
        return new Response("{}", { status: 404 });
      };
      const auth = await fetchPhanthySidecarAuth("http://127.0.0.1:2", mockFetch);
      assert.deepEqual(auth, { loggedIn: false, label: null });

      const backend = new PhanthyBackend({
        configDir: tmp,
        controlUrl: "http://127.0.0.1:2",
        gatewayUrl: "http://127.0.0.1:1/v1",
        fetchImpl: mockFetch,
      });

      const status = await backend.getAuthStatus();
      assert.equal(status.authenticated, false);
      assert.equal(status.accountLabel, "桌面端未登录");

      const probe = await backend.probe();
      assert.equal(probe.ok, false);
      assert.ok((probe.message ?? "").includes("未登录"));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("PhanthyWork: readPhanthyAccessTokenReadOnly passes expired JWT for sidecar sub matching without writing or refreshing", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-ph-readonly-jwt-"));
    try {
      const expiredJwt = `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify({ sub: "user_match_123", exp: 1 })).toString("base64url")}.sig`;
      const credPath = path.join(tmp, ".credentials.json");
      const original = JSON.stringify({
        claudeAiOauth: {
          accessToken: expiredJwt,
          refreshToken: "never-used-rt",
          expiresAt: Date.now() - 60 * 60_000,
        },
      });
      fs.writeFileSync(credPath, original, { mode: 0o600 });

      const readTok = await readPhanthyAccessTokenReadOnly(tmp, { skipKeychain: true });
      assert.equal(readTok, expiredJwt);

      let seenAuth = "";
      let oauthCalls = 0;
      const backend = new PhanthyBackend({
        configDir: tmp,
        gatewayUrl: "http://127.0.0.1:1/v1",
        sessionIdProvider: async () => "ses_readonly",
        fetchImpl: async (url, init) => {
          const u = String(url);
          if (u.includes("/oauth/token")) {
            oauthCalls += 1;
            return new Response("{}", { status: 500 });
          }
          if (u.endsWith("/v1/chat/completions")) {
            seenAuth = new Headers(init?.headers).get("authorization") ?? "";
            const sse = [
              `data: ${JSON.stringify({ choices: [{ delta: { content: "OK" }, finish_reason: "stop" }] })}\n\n`,
              "data: [DONE]\n\n",
            ].join("");
            return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
          }
          return new Response("{}", { status: 404 });
        },
      });

      const evs = await collect(
        backend.execute({
          request: {
            protocol: "openai_chat",
            model: "glm-5.3-flash",
            messages: [{ role: "user", content: "hi" }],
            stream: true,
            thinkingDisabled: false,
          },
          actualModel: "glm-5.3-flash",
          resolvedEffortWord: null,
          preset: "raw",
          signal: AbortSignal.timeout(5_000),
        }),
      );
      assert.ok(evs.some((e) => e.type === "text_delta" && e.text === "OK"));
      assert.equal(seenAuth, `Bearer ${expiredJwt}`);
      assert.equal(oauthCalls, 0);
      assert.equal(fs.readFileSync(credPath, "utf8"), original);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("LobsterAI: already-claimed checkin reports daily rewardCredits (100), not cumulative claimedCredits (1700)", async () => {
    const mockAuth = {
      accessToken: "mock-token",
      subjectLabel: "158****1315",
      accountMode: "personal",
      enterpriseId: null,
      coworkSessionId: null,
      dshSessionId: null,
      nickname: "158****1315",
      userId: "200902",
      phoneMasked: "158****1315",
    };
    const mockFetch: typeof fetch = async (url) => {
      const u = String(url);
      if (u.includes("/api/client-activities/slot")) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              slotState: "available",
              activity: {
                activityType: "daily_check_in",
                activityCode: "daily_checkin_dec",
                configRevision: 3,
              },
            },
          }),
          { status: 200 },
        );
      }
      if (u.includes("/api/client-activities/daily_checkin_dec/context")) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              authenticated: true,
              lifecycleState: "active",
              state: {
                claimedToday: true,
                completed: false,
                rewardCredits: 100,
                claimedCredits: 1700,
                claimedDays: 17,
              },
            },
          }),
          { status: 200 },
        );
      }
      return new Response("{}", { status: 404 });
    };

    const st = await runLobsterAICheckin(
      mockAuth,
      "1.0.0",
      { day: "2026-12-29", action: "status" },
      mockFetch,
      "http://mock.lobster.local",
    );
    assert.equal(st.status, "claimed");
    assert.equal(st.final, true);
    assert.equal(st.earnedPoints, 100);

    const cl = await runLobsterAICheckin(
      mockAuth,
      "1.0.0",
      { day: "2026-12-29", action: "claim" },
      mockFetch,
      "http://mock.lobster.local",
    );
    assert.equal(cl.status, "claimed");
    assert.equal(cl.final, true);
    assert.equal(cl.earnedPoints, 100);
  });

  it("TRAE parseTraeBridgeModelList marks paid-only models from features.access.identity_list", () => {
    const parsed = parseTraeBridgeModelList([
      {
        name: "glm-5.4",
        selectable: true,
        status: true,
        features: { access: { enable: true, data: { identity_list: [5, 1, 2, 3, 100] } } },
      },
      {
        name: "deepseek-v4.1-flash-1214",
        selectable: true,
        status: true,
        features: { access: { enable: false, data: { identity_list: [0, 5, 1, 2, 3, 100] } } },
      },
      {
        name: "custom-paid-but-free-allowed",
        selectable: true,
        status: true,
        features: { access: { enable: true, data: { identity_list: [0, 1, 2] } } },
      },
    ]);
    assert.equal(parsed.find((m) => m.descriptor.id === "glm-5.4")?.descriptor.paidOnly, true);
    assert.equal(
      Boolean(parsed.find((m) => m.descriptor.id === "deepseek-v4.1-flash-1214")?.descriptor.paidOnly),
      false,
    );
    assert.equal(
      Boolean(parsed.find((m) => m.descriptor.id === "custom-paid-but-free-allowed")?.descriptor.paidOnly),
      false,
    );
    assert.equal(parsed.find((m) => m.descriptor.id === "glm-5.4")?.descriptor.paidLabel, "付费");
  });

  it("LobsterAI and PhanthyWork mark subscription/tier-restricted models from upstream fields", async () => {
    const lbModels = await fetchLobsterAIModels(
      {
        accessToken: "mock",
        subjectLabel: "u",
        accountMode: "personal",
        enterpriseId: null,
        coworkSessionId: null,
        dshSessionId: null,
        nickname: null,
        userId: null,
        phoneMasked: null,
      },
      "1.0.0",
      async () =>
        new Response(
          JSON.stringify({
            code: 0,
            data: [
              {
                modelId: "glm-5.4",
                accessible: false,
                subscriptionPriority: true,
                restrictionHint: "该模型仅限有效订阅用户使用",
              },
              { modelId: "deepseek-flash", accessible: true, subscriptionPriority: false },
            ],
          }),
          { status: 200 },
        ),
      "http://mock.lobster.local",
    );
    const lbPaid = lbModels.find((m) => m.descriptor.id === "glm-5.4")?.descriptor;
    assert.equal(lbPaid?.paidOnly, true);
    assert.equal(lbPaid?.paidLabel, "订阅");
    assert.equal(lbPaid?.paidHint, "该模型仅限有效订阅用户使用");
    assert.equal(Boolean(lbModels.find((m) => m.descriptor.id === "deepseek-flash")?.descriptor.paidOnly), false);

    const phModels = await fetchPhanthyModels(
      "http://127.0.0.1:2",
      "/nonexistent-dir",
      async () =>
        new Response(
          JSON.stringify({
            models: [
              { id: "Phana-5.6o", tier: "pro", context_window: 200000 },
              { id: "Phano-6.3a", tier: "ultra", context_window: 200000 },
              { id: "glm-5.3-flash", tier: "air", context_window: 200000 },
            ],
          }),
          { status: 200 },
        ),
    );
    assert.equal(phModels.find((m) => m.id === "Phana-5.6o")?.paidOnly, true);
    assert.equal(phModels.find((m) => m.id === "Phana-5.6o")?.paidLabel, "Pro");
    assert.equal(phModels.find((m) => m.id === "Phano-6.3a")?.paidOnly, true);
    assert.equal(phModels.find((m) => m.id === "Phano-6.3a")?.paidLabel, "Ultra");
    assert.equal(Boolean(phModels.find((m) => m.id === "glm-5.3-flash")?.paidOnly), false);
  });

  it("TRAE reuses desktop storage.json read-only, never calls ExchangeToken, and controls /window & /shutdown", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-trae-bg-"));
    const desktopDir = path.join(tmp, "desktop");
    const bridgeRoot = path.join(tmp, "bridge");
    const desktopStorageDir = path.join(desktopDir, "User", "globalStorage");
    fs.mkdirSync(desktopStorageDir, { recursive: true });
    const srcStoragePath = path.join(desktopStorageDir, "storage.json");
    const makePlainStorage = (uid: string, jwt: string) =>
      JSON.stringify({
        "iCubeAuthInfo://icube.cloudide": JSON.stringify({
          userId: uid,
          token: jwt,
          refreshToken: `ref-${uid}`,
          expiredAt: Date.now() + 60_000, // within 5m near-expiry window
        }),
        device_id: "dev-shared",
      });
    fs.writeFileSync(srcStoragePath, makePlainStorage("uid-desk", "jwt-v1"), "utf8");
    const srcBefore = fs.readFileSync(srcStoragePath, "utf8");

    try {
      const calls: Array<{ url: string; method?: string; body?: unknown; auth?: string | null }> = [];
      let bridgeAlive = true;
      let creditsCall = 0;
      const fakeFetch: typeof fetch = async (input, init) => {
        const url = String(input);
        const h = new Headers(init?.headers);
        calls.push({
          url,
          method: init?.method,
          body: init?.body ? JSON.parse(String(init.body)) : undefined,
          auth: h.get("authorization"),
        });
        if (url.includes("/oauth/ExchangeToken")) {
          throw new Error("Node must NEVER call ExchangeToken!");
        }
        if (url.endsWith("/ide_user_ent_usage")) {
          creditsCall += 1;
          if (creditsCall === 1) {
            // Simulate official Electron refreshing storage.json on disk after 401
            fs.writeFileSync(srcStoragePath, makePlainStorage("uid-desk", "jwt-v2"), "utf8");
            return new Response("unauthorized", { status: 401 });
          }
          return new Response(
            JSON.stringify({ code: 0, total_balance: 500, user_entitlement_pack_list: [] }),
            { status: 200 },
          );
        }
        if (url.endsWith("/health")) {
          if (!bridgeAlive) return new Response("down", { status: 503 });
          return new Response(
            JSON.stringify({ ok: true, windowMode: "background", bridge: { connected: true } }),
            { status: 200 },
          );
        }
        if (url.endsWith("/window")) {
          const b = JSON.parse(String(init?.body || "{}")) as { action?: string };
          return new Response(
            JSON.stringify({ ok: true, windowMode: b.action === "show" ? "visible" : "background" }),
            { status: 200 },
          );
        }
        if (url.endsWith("/shutdown")) {
          bridgeAlive = false;
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        return new Response("not found", { status: 404 });
      };

      const makeProduct = () => ({
        packageType: "TRAE_CN" as const,
        line: "trae" as const,
        solo: false,
        accountHost: "https://api.trae.cn",
        agentHost: "https://trae-api-cn.mchost.guru",
        clientVersion: "3.4.38",
        ideVersionCode: "20261124",
        resourcesDir: tmp,
      });

      const deskAuth = new TraeAuthManager({ dataDir: desktopDir, fetchImpl: fakeFetch });
      deskAuth.readSession = async (opts) => {
        const raw = JSON.parse(fs.readFileSync(srcStoragePath, "utf8")) as Record<string, string>;
        const auth = JSON.parse(raw["iCubeAuthInfo://icube.cloudide"]) as {
          userId: string;
          token: string;
          refreshToken: string;
          expiredAt: number;
        };
        if (opts?.bypassCache || auth.token) {
          return {
            uid: auth.userId,
            jwt: auth.token,
            refreshToken: auth.refreshToken,
            expiresAtMs: auth.expiredAt,
            deviceId: "dev-shared",
            machineId: "mach-1",
            devicePrivateKeyPem: null,
            devicePublicKeyPem: null,
            product: makeProduct(),
            dataDir: desktopDir,
          };
        }
        return null;
      };

      // 1. Near-expiry + 401 re-reads disk jwt-v2 without ever calling ExchangeToken
      const quota = await fetchTraeCredits(deskAuth, fakeFetch);
      assert.equal(quota.type, "points");
      if (quota.type === "points") assert.equal(quota.remaining, 500);
      assert.ok(!calls.some((c) => c.url.includes("ExchangeToken")));
      const usageAuths = calls
        .filter((c) => c.url.endsWith("/ide_user_ent_usage"))
        .map((c) => c.auth);
      assert.deepEqual(usageAuths, ["Cloud-IDE-JWT jwt-v1", "Cloud-IDE-JWT jwt-v2"]);

      // Restore original desktop file snapshot
      fs.writeFileSync(srcStoragePath, srcBefore, "utf8");

      // 2. show_bridge_window / bootstrap_bridge_login sends POST /window {action:"show"} when alive
      const backend = new TraeBackend({
        dataDir: tmp,
        bridgeRoot,
        authManager: deskAuth,
        fetchImpl: fakeFetch,
        autoStartBridge: false,
      });
      const cfg = backend.ensureBridgeConfig();
      const showRes = await backend.runAction("bootstrap_bridge_login");
      assert.equal(showRes.windowMode, "visible");
      assert.ok(
        calls.some(
          (c) =>
            c.url === `${cfg.baseUrl}/window` &&
            c.method === "POST" &&
            c.auth === `Bearer ${cfg.token}` &&
            (c.body as { action?: string })?.action === "show",
        ),
      );

      const hideRes = await backend.runAction("hide_bridge_window");
      assert.equal(hideRes.windowMode, "background");
      assert.ok(
        calls.some(
          (c) =>
            c.url === `${cfg.baseUrl}/window` &&
            (c.body as { action?: string })?.action === "hide",
        ),
      );

      // 3. Direct seed copies storage.json atomically with 0600 (read-only on desktop source)
      const bridgeStoragePath = path.join(bridgeRoot, "user-data", "User", "globalStorage", "storage.json");
      const seedRes = await (
        backend as unknown as { seedBridgeStorageFromDesktop(o?: { force?: boolean }): Promise<{ seeded: boolean }> }
      ).seedBridgeStorageFromDesktop();
      assert.equal(seedRes.seeded, true);
      assert.equal(fs.readFileSync(bridgeStoragePath, "utf8"), srcBefore);
      assert.equal(fs.readFileSync(srcStoragePath, "utf8"), srcBefore);
      if (process.platform !== "win32") {
        assert.equal((fs.statSync(bridgeStoragePath).mode & 0o777).toString(8), "600");
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("PhanthyBackend silentAutoClose check-in maps already_running, started, and missing cleanly", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-phanthy-silent-"));
    try {
      let mode: "already_running" | "started_and_scheduled_close" | "missing" = "already_running";
      const calls: Array<{ appName: string; closeAfterMs?: number }> = [];
      const backend = new PhanthyBackend({
        configDir: tmp,
        mirrorDbPath: null,
        silentSessionRunner: async (opts) => {
          calls.push({ appName: opts.appName, closeAfterMs: opts.closeAfterMs });
          return { status: mode, detail: `mock:${mode}` };
        },
      });

      const r1 = await backend.runCheckin({
        day: "2026-12-30",
        action: "claim",
        confirmDesktopLaunch: true,
        silentAutoClose: true,
      });
      assert.equal(r1.status, "already_running_desktop");
      assert.equal(r1.final, false);
      assert.equal(r1.earnedPoints, 0);

      mode = "started_and_scheduled_close";
      const r2 = await backend.runCheckin({
        day: "2026-12-30",
        action: "claim",
        confirmDesktopLaunch: true,
        silentAutoClose: true,
      });
      assert.equal(r2.status, "desktop_started");
      assert.equal(r2.final, false);
      assert.equal(r2.earnedPoints, 0);
      assert.equal(calls[1].closeAfterMs, 60_000);

      mode = "missing";
      const r3 = await backend.runCheckin({
        day: "2026-12-30",
        action: "claim",
        confirmDesktopLaunch: true,
        silentAutoClose: true,
      });
      assert.equal(r3.status, "failed");
      assert.equal(r3.final, false);
      assert.equal(calls.length, 3);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
