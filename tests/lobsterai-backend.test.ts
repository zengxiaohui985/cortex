import test from "node:test";
import assert from "node:assert/strict";
import {
  LobsterAIClient,
  discoverLobsterAI,
  findLobsterAIExecutable,
  resolveLobsterAIThinkingOptions,
} from "../packages/backend-adapters/lobsterai-client.ts";
import { LobsterAIAdapter } from "../packages/backend-adapters/lobsterai.ts";
// @ts-ignore - pure ESM helper module
import { runLobsterAIInspect } from "../packages/backend-adapters/lobsterai-inspect-helper.mjs";
// @ts-ignore - pure ESM helper module
import { deriveLobsterAIAccountHash, runLobsterAICheckin } from "../packages/backend-adapters/lobsterai-checkin-helper.mjs";
import { checkinDrivers } from "../packages/backend-adapters/checkin.ts";
import { lobsterAICreditQuota } from "../packages/core/quota.ts";
import { resolveExcludedAdapters } from "../packages/core/loop-guard.ts";
import { locateClients } from "../packages/core/locator.ts";
import { VALID_ADAPTERS } from "../packages/core/config.ts";

function makeJwt(payload: Record<string, any>): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.signature`;
}

function sseResponse(events: string[], status = 200): Response {
  const text = events.map((e) => `data: ${e}\n\n`).join("") + "data: [DONE]\n\n";
  return new Response(text, {
    status,
    headers: { "content-type": "text/event-stream; charset=utf-8" },
  });
}

test("macOS and Windows discovery locates LobsterAI executable and verifies PID/port without exposing proxyToken", async () => {
  // macOS discovery
  const macExe = "/Applications/LobsterAI.app/Contents/MacOS/LobsterAI";
  assert.equal(
    findLobsterAIExecutable({
      platform: "darwin",
      env: { HOME: "/Users/alice" },
      exists: (p) => p === macExe,
    }),
    macExe,
  );

  // Windows discovery
  const winExe = "C:\\Users\\alice\\AppData\\Local\\Programs\\LobsterAI\\LobsterAI.exe";
  assert.equal(
    findLobsterAIExecutable({
      platform: "win32",
      env: {
        LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local",
        APPDATA: "C:\\Users\\alice\\AppData\\Roaming",
      },
      exists: (p) => p === winExe,
    }),
    winExe,
  );

  // Verified discovery returns ONLY public DTO (never proxyToken or mcpBridgeSecret)
  const dto = await discoverLobsterAI({
    platform: "win32",
    env: {
      LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local",
      APPDATA: "C:\\Users\\alice\\AppData\\Roaming",
    },
    exists: (p) => p === winExe,
    readPrivateFile: async () =>
      JSON.stringify({
        version: 1,
        appVersion: "1.4.2",
        ports: { tokenProxy: 43123 },
        proxyToken: "secret-proxy-token-never-expose",
        mcpBridgeSecret: "secret-mcp-never-read",
      }),
    listProcesses: async () => [
      {
        pid: 9876,
        parentPid: 1,
        name: "LobsterAI.exe",
        executablePath: winExe,
        commandLine: `"${winExe}"`,
      },
    ],
    listListeningPorts: async (pid) => (pid === 9876 ? [43123] : []),
  });

  assert.deepEqual(dto, {
    executable: winExe,
    appVersion: "1.4.2",
    tokenProxyPort: 43123,
  });
  assert.equal("proxyToken" in dto, false);
  assert.equal("mcpBridgeSecret" in dto, false);

  // Rejects if port is NOT owned by verified LobsterAI PID
  await assert.rejects(
    () =>
      discoverLobsterAI({
        platform: "darwin",
        env: { HOME: "/Users/alice" },
        exists: (p) => p === macExe,
        readPrivateFile: async () =>
          JSON.stringify({
            version: 1,
            appVersion: "1.4.2",
            ports: { tokenProxy: 43123 },
            proxyToken: "tok",
          }),
        listProcesses: async () => [
          {
            pid: 555,
            parentPid: 1,
            name: "LobsterAI",
            executablePath: macExe,
            commandLine: macExe,
          },
        ],
        listListeningPorts: async () => [9999],
      }),
    (err: any) => err?.code === "lobsterai_unavailable",
  );
});

test("LobsterAIAdapter parses SSE, native tool_calls, upstream usage, thinking options, and retries 401 once", async () => {
  const macExe = "/Applications/LobsterAI.app/Contents/MacOS/LobsterAI";
  let tokenVersion = 0;
  const requests: { url: string; headers: Record<string, string>; body: any }[] = [];

  const client = new LobsterAIClient({
    platform: "darwin",
    env: { HOME: "/Users/alice" },
    exists: (p) => p === macExe,
    readPrivateFile: async () => {
      tokenVersion++;
      return JSON.stringify({
        version: 1,
        appVersion: "1.5.0",
        ports: { tokenProxy: 45123 },
        proxyToken: `token-v${tokenVersion}`,
      });
    },
    listProcesses: async () => [
      {
        pid: 1001,
        parentPid: 1,
        name: "LobsterAI",
        executablePath: macExe,
        commandLine: macExe,
      },
    ],
    listListeningPorts: async () => [45123],
    inspectHelper: async () => ({
      ok: true,
      loginRequired: false,
      checkedAt: "2026-12-12T00:00:00.000Z",
      models: [
        {
          id: "kimi-k3",
          name: "Kimi K3",
          contextWindow: 256000,
          maxOutputTokens: 32768,
          supportsImage: true,
          supportsToolCalling: true,
          requestCapabilities: ["lobsterai-options-v1"],
          thinkingConfig: { defaultLevel: "medium", levels: ["low", "medium", "high", "max"] },
          virtual: false,
        },
        {
          id: "plain-model",
          name: "Plain Model",
          contextWindow: 128000,
          maxOutputTokens: 8192,
          supportsImage: false,
          supportsToolCalling: null,
          requestCapabilities: [],
          thinkingConfig: null,
          virtual: false,
        },
      ],
      credits: null,
    }),
    fetch: async (url: any, init: any) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const body = JSON.parse(String(init?.body ?? "{}"));
      requests.push({ url: String(url), headers, body });

      // Simulate stale token on first call -> 401 -> single re-read & retry succeeds
      if (requests.length === 1) {
        return new Response("unauthorized", { status: 401 });
      }
      return sseResponse([
        JSON.stringify({
          choices: [
            {
              index: 0,
              delta: { reasoning_content: "Thinking...", content: "Hello " },
            },
          ],
        }),
        JSON.stringify({
          choices: [
            {
              index: 0,
              delta: {
                content: "world",
                tool_calls: [
                  {
                    index: 0,
                    id: "call_1",
                    type: "function",
                    function: { name: "get_weather", arguments: '{"city":"SF"}' },
                  },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
        }),
        JSON.stringify({
          choices: [],
          usage: {
            prompt_tokens: 100,
            completion_tokens: 50,
            total_tokens: 150,
            prompt_tokens_details: { cached_tokens: 40 },
            completion_tokens_details: { reasoning_tokens: 20 },
          },
        }),
      ]);
    },
  });

  await client.inspect(true);
  const adapter = new LobsterAIAdapter(client);
  assert.equal(adapter.toolCallMode, "native");
  assert.equal(adapter.supportsImages, true);
  assert.equal(adapter.supportsReasoningSummary, true);
  assert.deepEqual(adapter.modelLimits("kimi-k3"), {
    context: 256000,
    output: 32768,
  });

  const result = await adapter.complete("kimi-k3", [], undefined, {
    effort: "xhigh",
    sessionKey: "user-session-1",
    nativeChat: {
      messages: [{ role: "user", content: "Weather in SF?" }],
      tools: [
        {
          type: "function",
          function: { name: "get_weather", parameters: { type: "object" } },
        },
      ],
    },
  });

  // Retried once after 401 with refreshed token (v1 was read during inspect)
  assert.equal(requests.length, 2);
  assert.equal(requests[0].url, "http://127.0.0.1:45123/v1/chat/completions");
  assert.equal(requests[0].headers.Authorization, "Bearer token-v2");
  assert.equal(requests[1].headers.Authorization, "Bearer token-v3");
  assert.ok(requests[1].headers["x-lobsterai-session"].startsWith("cortex-"));

  // reasoning_effort stripped; lobsterai_options attached with xhigh -> max
  assert.equal("reasoning_effort" in requests[1].body, false);
  assert.deepEqual(requests[1].body.lobsterai_options, {
    version: 1,
    thinking: { level: "max" },
  });

  // Output, reasoning, native tool_calls, and upstream usage verified
  assert.equal(result.content, "Hello world");
  assert.equal(result.reasoning, "Thinking...");
  assert.equal(result.nativeToolCalls?.length, 1);
  assert.equal(result.nativeToolCalls?.[0].function.name, "get_weather");
  assert.deepEqual(result.usage, {
    inputTokens: 100,
    outputTokens: 50,
    totalTokens: 150,
    cachedInputTokens: 40,
    reasoningOutputTokens: 20,
    source: "upstream",
  });

  // Model without lobsterai-options-v1 does NOT get lobsterai_options
  assert.equal(
    resolveLobsterAIThinkingOptions(client.modelEntry("plain-model"), "high"),
    null,
  );
});

test("runLobsterAIInspect and lobsterAICreditQuota preserve modelId/null tools and never double-sum credits or alter raw expiresAt", async () => {
  const inspected = await runLobsterAIInspect(
    { mode: "all", appVersion: "1.5.0" },
    {
      readToken: async () => ({ ok: true, accessToken: "tok-123" }),
      fetch: async (url: any) => {
        const u = String(url);
        if (u.endsWith("/api/models/available")) {
          return new Response(
            JSON.stringify({
              code: 0,
              data: [
                {
                  modelId: "yd-fast",
                  modelName: "Youdao Fast Preset",
                  supportsToolCalling: null,
                  supportsImage: false,
                  contextWindow: 128000,
                },
                {
                  modelId: "deepseek-r1",
                  modelName: "DeepSeek R1",
                  supportsToolCalling: true,
                  supportsImage: false,
                  contextWindow: 128000,
                  maxOutputTokens: 16384,
                  requestCapabilities: ["lobsterai-options-v1"],
                  thinkingConfig: { defaultLevel: "medium", levels: ["low", "medium", "high"] },
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (u.endsWith("/api/user/profile-summary")) {
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                totalCreditsRemaining: 1200,
                creditItems: [
                  {
                    type: "daily_check_in",
                    label: "每日签到积分",
                    creditsRemaining: 200,
                    expiresAt: "2026-12-31 23:59:59",
                  },
                  {
                    type: "purchased",
                    label: "充值积分",
                    creditsRemaining: 1000,
                    expiresAt: null,
                  },
                ],
                secretFieldShouldBeIgnored: "nope",
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        throw new Error(`Unexpected URL: ${u}`);
      },
    },
  );

  assert.equal(inspected.ok, true);
  assert.equal(inspected.loginRequired, false);
  assert.equal(inspected.models.length, 2);
  assert.equal(inspected.models[0].id, "yd-fast");
  assert.equal(inspected.models[0].name, "Youdao Fast Preset");
  assert.equal(inspected.models[0].supportsToolCalling, null);
  assert.equal(inspected.models[0].virtual, true);
  assert.equal(inspected.models[1].id, "deepseek-r1");
  assert.equal(inspected.models[1].virtual, false);

  const quota = lobsterAICreditQuota(inspected);
  assert.equal(quota.groups.length, 1);
  const credits = quota.groups[0].credits!;
  assert.equal(credits.source, "lobsterai");
  // Must NOT sum total (1200) + items (1200) = 2400
  assert.equal(credits.availablePoints, 1200);
  assert.equal(credits.breakdown?.length, 2);
  // Raw expiresAt preserved verbatim without forcing UTC conversion
  assert.equal(credits.breakdown?.[0].expiresAt, "2026-12-31 23:59:59");
});

test("LobsterAI check-in enforces opt-in, stable JWT sub HMAC, and handles claimedToday, 51104, 51106, 51102, and pending", async () => {
  // Opt-in gate when CORTEX_LOBSTERAI_CHECKIN !== "1"
  const prevEnv = process.env.CORTEX_LOBSTERAI_CHECKIN;
  delete process.env.CORTEX_LOBSTERAI_CHECKIN;
  try {
    const snap = await checkinDrivers["lobsterai-client"].inspect({
      salt: "test-salt",
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(snap.status, "authorization_required");
  } finally {
    if (prevEnv !== undefined) process.env.CORTEX_LOBSTERAI_CHECKIN = prevEnv;
  }

  // Stable JWT sub HMAC across rotating tokens
  const jwt1 = makeJwt({ sub: "user_999", exp: 1700000001 });
  const jwt2 = makeJwt({ sub: "user_999", exp: 1700009999 });
  assert.equal(
    deriveLobsterAIAccountHash(jwt1, "salt-1"),
    deriveLobsterAIAccountHash(jwt2, "salt-1"),
  );

  const slotPayload = {
    code: 0,
    data: {
      slotState: "available",
      activity: {
        activityCode: "daily_check_in_2026",
        activityType: "daily_check_in",
        placement: "desktop_sidebar",
        templateKey: "native_daily_check_in_v1",
        configRevision: 3,
      },
    },
  };

  // 1. claimedToday === true -> no POST issued
  let postCount = 0;
  const alreadyClaimed = await runLobsterAICheckin(
    { action: "claim", salt: "s1", platform: "darwin", appVersion: "1.5.0" },
    {
      readToken: async () => ({ ok: true, accessToken: jwt1 }),
      fetch: async (url: any, init: any) => {
        if (init?.method === "POST") postCount++;
        const u = String(url);
        if (u.includes("/slot?")) {
          return new Response(JSON.stringify(slotPayload), { status: 200 });
        }
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              activityCode: "daily_check_in_2026",
              configRevision: 3,
              lifecycleState: "active",
              authenticated: true,
              state: { claimedToday: true, rewardCredits: 50, claimedCreditsToday: 50 },
            },
          }),
          { status: 200 },
        );
      },
    },
  );
  assert.equal(postCount, 0);
  assert.equal(alreadyClaimed.snapshot.status, "claimed");

  // 2. 51104 AlreadyClaimed -> re-queries context and returns claimed without fabricating points
  let ctxReads = 0;
  const code51104 = await runLobsterAICheckin(
    { action: "claim", salt: "s1", platform: "win32", appVersion: "1.5.0" },
    {
      readToken: async () => ({ ok: true, accessToken: jwt1 }),
      fetch: async (url: any, init: any) => {
        const u = String(url);
        if (u.includes("/slot?")) {
          return new Response(JSON.stringify(slotPayload), { status: 200 });
        }
        if (init?.method === "POST") {
          return new Response(JSON.stringify({ code: 51104, message: "AlreadyClaimed" }), {
            status: 200,
          });
        }
        ctxReads++;
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              activityCode: "daily_check_in_2026",
              configRevision: 3,
              lifecycleState: "active",
              authenticated: true,
              state: { claimedToday: ctxReads > 1, rewardCredits: 50 },
            },
          }),
          { status: 200 },
        );
      },
    },
  );
  assert.equal(code51104.snapshot.status, "claimed");
  assert.equal(code51104.snapshot.earnedPoints, null);

  // 3. 51106 RevisionMismatch -> re-fetches slot + context, does NOT blindly POST again
  let postsOn51106 = 0;
  const code51106 = await runLobsterAICheckin(
    { action: "claim", salt: "s1", platform: "darwin", appVersion: "1.5.0" },
    {
      readToken: async () => ({ ok: true, accessToken: jwt1 }),
      fetch: async (url: any, init: any) => {
        const u = String(url);
        if (u.includes("/slot?")) {
          return new Response(JSON.stringify(slotPayload), { status: 200 });
        }
        if (init?.method === "POST") {
          postsOn51106++;
          return new Response(JSON.stringify({ code: 51106, message: "RevisionMismatch" }), {
            status: 200,
          });
        }
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              activityCode: "daily_check_in_2026",
              configRevision: 3,
              lifecycleState: "active",
              authenticated: true,
              state: { claimedToday: false, rewardCredits: 50 },
            },
          }),
          { status: 200 },
        );
      },
    },
  );
  assert.equal(postsOn51106, 1);
  assert.equal(code51106.snapshot.status, "available");

  // 4. 51102 LoginRequired -> login_required
  const code51102 = await runLobsterAICheckin(
    { action: "status", salt: "s1" },
    {
      readToken: async () => ({ ok: true, accessToken: jwt1 }),
      fetch: async () =>
        new Response(JSON.stringify({ code: 51102, message: "LoginRequired" }), {
          status: 200,
        }),
    },
  );
  assert.equal(code51102.snapshot.status, "login_required");

  // 5. Network error after POST -> pending (never blind retry)
  let postsOnErr = 0;
  const pendingRes = await runLobsterAICheckin(
    { action: "claim", salt: "s1" },
    {
      readToken: async () => ({ ok: true, accessToken: jwt1 }),
      fetch: async (url: any, init: any) => {
        const u = String(url);
        if (u.includes("/slot?")) {
          return new Response(JSON.stringify(slotPayload), { status: 200 });
        }
        if (init?.method === "POST") {
          postsOnErr++;
          throw new Error("socket hang up");
        }
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              activityCode: "daily_check_in_2026",
              configRevision: 3,
              lifecycleState: "active",
              authenticated: true,
              state: { claimedToday: false, rewardCredits: 50 },
            },
          }),
          { status: 200 },
        );
      },
    },
  );
  assert.equal(postsOnErr, 1);
  assert.equal(pendingRes.snapshot.status, "pending");
});

test("loop-guard and locator support lobsterai-client on macOS and Windows", () => {
  assert.ok((VALID_ADAPTERS as readonly string[]).includes("lobsterai-client"));

  const byClientId = resolveExcludedAdapters({
    clientId: "lobsterai",
    registeredAdapters: VALID_ADAPTERS,
  });
  assert.ok(byClientId.has("lobsterai-client"));

  const byUA = resolveExcludedAdapters({
    userAgent: "LobsterAI/1.5.0 (Darwin)",
    registeredAdapters: VALID_ADAPTERS,
  });
  assert.ok(byUA.has("lobsterai-client"));

  const macLoc = locateClients({}, {
    platform: "darwin",
    env: { HOME: "/Users/alice" },
    exists: (p) => p === "/Applications/LobsterAI.app",
  }).find((c) => c.id === "lobsterai-client");
  assert.equal(macLoc?.found, true);
  assert.equal(macLoc?.path, "/Applications/LobsterAI.app");

  const winLoc = locateClients({}, {
    platform: "win32",
    env: { LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local" },
    exists: (p) =>
      p.replace(/\\/g, "/").endsWith("/Programs/LobsterAI/LobsterAI.exe"),
  }).find((c) => c.id === "lobsterai-client");
  assert.equal(winLoc?.found, true);
});

test("LobsterAIClient falls back to read-only direct cloud API when desktop app is closed (Strategy A)", async () => {
  const macExe = "/Applications/LobsterAI.app/Contents/MacOS/LobsterAI";
  const requests: { url: string; headers: Record<string, string>; body: any }[] = [];

  const client = new LobsterAIClient({
    platform: "darwin",
    env: { HOME: "/Users/alice" },
    exists: (p) => p === macExe,
    readPrivateFile: async () =>
      JSON.stringify({
        version: 1,
        appVersion: "2026.12.11",
        ports: { tokenProxy: 45123 },
        proxyToken: "stale-proxy-token",
      }),
    listProcesses: async () => [],
    readAccessToken: async () => ({
      ok: true,
      loginRequired: false,
      accessToken: "direct-jwt-token",
      accountContextHeaders: {
        "X-LobsterAI-Account-Mode": "enterprise",
        "X-LobsterAI-Enterprise-Id": "42",
      },
    }),
    inspectHelper: async ({ appVersion }) => ({
      ok: true,
      loginRequired: false,
      checkedAt: "2026-12-14T00:00:00.000Z",
      models: [
        {
          id: "deepseek-r1",
          name: `DeepSeek R1 (${appVersion})`,
          contextWindow: 128000,
          maxOutputTokens: 16384,
          supportsImage: false,
          supportsToolCalling: true,
          requestCapabilities: [],
          thinkingConfig: null,
          virtual: false,
        },
      ],
      credits: { totalCreditsRemaining: 500, creditItems: [] },
    }),
    fetch: async (url: any, init: any) => {
      requests.push({
        url: String(url),
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: JSON.parse(String(init?.body ?? "{}")),
      });
      return sseResponse([
        JSON.stringify({
          choices: [{ index: 0, delta: { content: "offline-ok" }, finish_reason: "stop" }],
        }),
      ]);
    },
  });

  // inspect() works even when desktop app is closed
  const inspected = await client.inspect(true);
  assert.equal(inspected.loginRequired, false);
  assert.equal(inspected.models.length, 1);
  assert.equal(inspected.models[0].name, "DeepSeek R1 (2026.12.11)");

  // chat() falls back directly to lobsterai-server.youdao.com/api/proxy/v1/chat/completions
  const adapter = new LobsterAIAdapter(client);
  const res = await adapter.complete("deepseek-r1", [], undefined, {
    sessionKey: "offline-session",
    nativeChat: {
      messages: [{ role: "user", content: "ping" }],
    },
  });
  assert.equal(res.content, "offline-ok");
  assert.equal(requests.length, 1);
  assert.equal(
    requests[0].url,
    "https://lobsterai-server.youdao.com/api/proxy/v1/chat/completions",
  );
  assert.equal(requests[0].headers.Authorization, "Bearer direct-jwt-token");
  assert.equal(requests[0].headers["X-LobsterAI-Client-Version"], "2026.12.11");
  assert.ok(requests[0].headers["X-LobsterAI-Client-Capabilities"].includes("virtual-models-v1"));
  assert.equal(requests[0].headers["X-LobsterAI-Account-Mode"], "enterprise");
  assert.equal(requests[0].headers["X-LobsterAI-Enterprise-Id"], "42");
  assert.ok(requests[0].headers["x-lobsterai-session"].startsWith("cortex-"));

  // Missing local token surfaces lobsterai_login_required
  const unloggedClient = new LobsterAIClient({
    platform: "darwin",
    env: { HOME: "/Users/alice" },
    exists: (p) => p === macExe,
    listProcesses: async () => [],
    readAccessToken: async () => ({ ok: false, loginRequired: true }),
  });
  await assert.rejects(
    () => unloggedClient.chat({ model: "deepseek-r1", messages: [] }, AbortSignal.timeout(5000)),
    (err: any) => err?.code === "lobsterai_login_required",
  );

  // HTTP 401 in direct mode does NOT retry or mutate sqlite; surfaces lobsterai_login_required
  let directAttempts = 0;
  const expiredClient = new LobsterAIClient({
    platform: "darwin",
    env: { HOME: "/Users/alice" },
    exists: (p) => p === macExe,
    listProcesses: async () => [],
    readAccessToken: async () => ({ ok: true, accessToken: "expired-jwt" }),
    fetch: async () => {
      directAttempts++;
      return new Response("unauthorized", { status: 401 });
    },
  });
  await assert.rejects(
    () =>
      new LobsterAIAdapter(expiredClient).complete("deepseek-r1", [], undefined, {
        nativeChat: { messages: [{ role: "user", content: "hi" }] },
      }),
    (err: any) => err?.code === "lobsterai_login_required",
  );
  assert.equal(directAttempts, 1);

  // Missing installation still fails with lobsterai_not_installed
  const uninstalled = new LobsterAIClient({
    platform: "darwin",
    env: { HOME: "/Users/alice" },
    exists: () => false,
    listProcesses: async () => [],
    readAccessToken: async () => ({ ok: true, accessToken: "should-not-be-used" }),
  });
  await assert.rejects(
    () => uninstalled.chat({ model: "deepseek-r1", messages: [] }, AbortSignal.timeout(5000)),
    (err: any) => err?.reason === "lobsterai_not_installed",
  );
});
