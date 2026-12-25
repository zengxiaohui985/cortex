import test from "node:test";
import assert from "node:assert/strict";
import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BackendError } from "../packages/backend-adapters/error.ts";
import {
  buildTraeDirectPayload,
  classifyTraeDirectHttpError,
  classifyTraeDirectSseError,
  mapTraeDirectEffort,
  mergeSoloUsage,
  normalizeTraeDirectMessages,
  parseSoloEvent,
  parseSoloUsage,
  aggregateV3Usage,
  ReasoningGate,
  SoloParser,
  stableConversationUuid,
  toCortexUsage,
  type SoloEvent,
} from "../packages/backend-adapters/trae-direct-protocol.ts";
import {
  TRAE_V3_PATH,
  V3ToSoloTranslator,
  buildTraeDirectV3Body,
  buildV3Headers,
  flattenV3Messages,
  sealV3,
  unsealV3,
} from "../packages/backend-adapters/trae-direct-agent-v3.ts";
import {
  parseTraeModelList,
  readTraeModelListFromDb,
  type TraeDirectModelEntry,
} from "../packages/backend-adapters/trae-direct-catalog.ts";
import {
  TRAE_DIRECT_ENV,
  TraeDirectAuthManager,
  buildDeviceProof,
  decodeTraeDirectStorage,
  exchangeTraeDirectToken,
  parseJwtExpiry,
  traeDirectAuthorized,
  type TraeDirectAppInfo,
  type TraeDirectAuth,
} from "../packages/backend-adapters/trae-direct-auth.ts";
import {
  TraeDirectAdapter,
  TraeDirectClient,
} from "../packages/backend-adapters/trae-direct-client.ts";

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function base64url(value: unknown): string {
  return Buffer.from(JSON.stringify(value))
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function makeJwt(payload: Record<string, unknown>): string {
  return `${base64url({ alg: "RS256", typ: "JWT" })}.${base64url(payload)}.sig`;
}

function fakeApp(overrides: Partial<TraeDirectAppInfo> = {}): TraeDirectAppInfo {
  return {
    appPath: "/tmp/Trae CN.app",
    dataDir: "/tmp/trae-data",
    storagePath: "/tmp/trae-data/User/globalStorage/storage.json",
    packageType: "TRAE_CN",
    line: "trae",
    appVersion: "3.4.36",
    accountBase: "https://api.trae.cn",
    agentHost: "https://trae-api-cn.mchost.guru",
    ideVersion: "0.1.50",
    ideVersionCode: "20260811",
    ...overrides,
  };
}

function fakeKeys() {
  const { privateKey, publicKey } = generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  return { privateKeyPem: privateKey, publicKeyPem: publicKey };
}

function fakeAuth(overrides: Partial<TraeDirectAuth> = {}): TraeDirectAuth {
  const keys = fakeKeys();
  const nowSec = Math.floor(Date.now() / 1000);
  const jwt = makeJwt({ exp: nowSec + 3600, data: { id: "uid-1" } });
  return {
    app: fakeApp(),
    jwt,
    refreshToken: "refresh-1",
    uid: "uid-1",
    deviceId: "device-1",
    devicePrivateKeyPem: keys.privateKeyPem,
    devicePublicKeyPem: keys.publicKeyPem,
    machineId: "machine-1",
    expiresAtMs: (nowSec + 3600) * 1000,
    ...overrides,
  };
}

function sse(events: [string, unknown][]): string {
  return events
    .map(
      ([name, data], index) =>
        `id:${index + 1}\nevent: ${name}\ndata: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`,
    )
    .join("");
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function sseResponse(text: string, status = 200): Response {
  return new Response(text, {
    status,
    headers: { "content-type": "text/event-stream" },
  });
}

type FetchCall = { url: string; init: RequestInit };

function fakeFetch(
  handler: (url: string, init: RequestInit, call: number) => Response | Promise<Response>,
): { fetchImpl: typeof fetch; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const fetchImpl = (async (input: any, init: any = {}) => {
    const url = String(input);
    calls.push({ url, init });
    return handler(url, init, calls.length);
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

function catalogModel(overrides: Record<string, unknown> = {}) {
  return {
    name: "deepseek-v4.1-flash",
    display_name: "DeepSeek V4.1 Flash",
    status: true,
    usage: "chat_completion",
    context_window_tokens: { dev: 128_000, max: 256_000 },
    max_tokens: 8192,
    prompt_max_tokens: 64_000,
    reasoning_effort_config: {
      support_thinking: true,
      options: ["low", "high"],
      default_level: "high",
    },
    ...overrides,
  };
}

function withCatalogDb<T>(
  models: unknown[],
  run: (dataDir: string, auth: TraeDirectAuth) => Promise<T>,
): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "cortex-trae-direct-"));
  const globalStorage = join(dir, "User", "globalStorage");
  mkdirSync(globalStorage, { recursive: true });
  const db = new DatabaseSync(join(globalStorage, "state.vscdb"));
  try {
    db.exec("CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT)");
    db.prepare("INSERT INTO ItemTable (key, value) VALUES (?, ?)").run(
      "uid-1_AI.agent.model.model_list_map",
      JSON.stringify({ chat_v3: models }),
    );
  } finally {
    db.close();
  }
  const auth = fakeAuth({
    app: fakeApp({
      dataDir: dir,
      storagePath: join(globalStorage, "storage.json"),
    }),
  });
  return run(dir, auth).finally(() => rmSync(dir, { recursive: true, force: true }));
}

const isBackendError =
  (code: string, reason?: string) =>
  (error: unknown): boolean =>
    error instanceof BackendError &&
    error.code === code &&
    (reason === undefined || error.reason === reason);

// ---------------------------------------------------------------------------
// auth: proof / exchange / storage / manager
// ---------------------------------------------------------------------------

test("buildDeviceProof signs the documented POST proof string in P1363 form", () => {
  const keys = fakeKeys();
  const proof = buildDeviceProof({
    privateKeyPem: keys.privateKeyPem,
    signPath: "/trae/api/v3/oauth/ExchangeToken",
    clientId: "ono9krqynydwx5",
    refreshToken: "refresh-1",
    nowMs: 1_700_000_000_000,
    nonce: "abc123",
  });
  assert.equal(proof.Timestamp, 1_700_000_000);
  assert.equal(proof.Nonce, "abc123");
  const signature = Buffer.from(proof.Signature, "base64");
  assert.equal(signature.length, 64, "P1363 signature is raw r||s (64 bytes)");
  const message = [
    "POST",
    "/trae/api/v3/oauth/ExchangeToken",
    "ono9krqynydwx5",
    "refresh-1",
    "1700000000",
    "abc123",
  ].join("\n");
  assert.equal(
    verify(
      "sha256",
      Buffer.from(message, "utf8"),
      { key: createPublicKey(keys.publicKeyPem), dsaEncoding: "ieee-p1363" },
      signature,
    ),
    true,
  );
});

test("decodeTraeDirectStorage extracts login, device key and machine id", async () => {
  const keys = fakeKeys();
  const nowSec = Math.floor(Date.now() / 1000);
  const jwt = makeJwt({ exp: nowSec + 600, data: { id: "uid-9" } });
  const codec = {
    decode: async (value: string) => Buffer.from(value, "base64").toString("utf8"),
    encode: async (value: string) => Buffer.from(value, "utf8").toString("base64"),
  };
  const storage = JSON.stringify({
    "iCubeAuthInfo://icube.cloudide": await codec.encode(
      JSON.stringify({
        account: { scope: "marscode" },
        token: `Cloud-IDE-JWT ${jwt}`,
        refreshToken: "refresh-9",
        userId: "uid-9",
      }),
    ),
    "iCubeAuthInfo://icube-dc:device-9": await codec.encode(
      JSON.stringify({
        privateKeyPEM: keys.privateKeyPem,
        publicKeyPEM: keys.publicKeyPem,
      }),
    ),
    "telemetry.machineId": "machine-9",
  });
  const auth = await decodeTraeDirectStorage(storage, codec, fakeApp());
  assert.equal(auth.jwt, jwt);
  assert.equal(auth.refreshToken, "refresh-9");
  assert.equal(auth.uid, "uid-9");
  assert.equal(auth.deviceId, "device-9");
  assert.equal(auth.machineId, "machine-9");
  assert.equal(auth.expiresAtMs, (nowSec + 600) * 1000);

  await assert.rejects(
    decodeTraeDirectStorage(
      JSON.stringify({
        "iCubeAuthInfo://icube.cloudide": await codec.encode(
          JSON.stringify({
            account: { scope: "enterprise" },
            token: jwt,
            userId: "uid-9",
          }),
        ),
      }),
      codec,
      fakeApp(),
    ),
    isBackendError("trae_unavailable", "trae_direct_login_required"),
  );
  await assert.rejects(
    decodeTraeDirectStorage("{}", codec, fakeApp()),
    isBackendError("trae_unavailable", "trae_direct_login_required"),
  );
});

test("traeDirectAuthorized only accepts CORTEX_TRAE_DIRECT=1", () => {
  assert.equal(traeDirectAuthorized({}), false);
  assert.equal(traeDirectAuthorized({ [TRAE_DIRECT_ENV]: "0" }), false);
  assert.equal(traeDirectAuthorized({ [TRAE_DIRECT_ENV]: "true" }), false);
  assert.equal(traeDirectAuthorized({ [TRAE_DIRECT_ENV]: "1" }), true);
});

test("exchangeTraeDirectToken sends the documented envelope and rotates refresh tokens", async () => {
  const keys = fakeKeys();
  const { fetchImpl, calls } = fakeFetch(() =>
    jsonResponse({
      ResponseMetadata: { Error: { Code: "0" } },
      Result: {
        AccessToken: `Cloud-IDE-JWT ${makeJwt({ exp: 2_000_000_000 })}`,
        RefreshToken: "refresh-new",
      },
    }),
  );
  const result = await exchangeTraeDirectToken({
    app: fakeApp(),
    refreshToken: "refresh-1",
    deviceId: "device-1",
    machineId: "machine-1",
    devicePrivateKeyPem: keys.privateKeyPem,
    devicePublicKeyPem: keys.publicKeyPem,
    platform: "darwin",
    fetchImpl,
    nowMs: 1_700_000_000_000,
  });
  assert.equal(result.refreshToken, "refresh-new");
  assert.equal(result.jwt.startsWith("Cloud-IDE-JWT"), false);
  assert.equal(calls.length, 1);
  assert.equal(
    calls[0].url,
    "https://api.trae.cn/trae/api/v3/oauth/ExchangeToken",
  );
  const headers = calls[0].init.headers as Record<string, string>;
  assert.equal(headers["x-cloudide-token"], "");
  assert.equal(headers["x-platform-code"], "IDE_PC");
  assert.equal(headers["x-device-id"], "device-1");
  const body = JSON.parse(String(calls[0].init.body));
  assert.equal(body.ClientID, "ono9krqynydwx5");
  assert.equal(body.ClientSecret, "");
  assert.equal(body.RefreshToken, "refresh-1");
  assert.equal(body.DeviceInfo.PlatformCode, "IDE_PC");
  assert.equal(body.DeviceInfo.DeviceID, "device-1");
  assert.equal(body.DeviceInfo.DevicePublicKey, keys.publicKeyPem);
  assert.equal(body.DeviceInfo.OSInfo, "mac");
  assert.ok(body.DeviceProof?.Signature);
});

test("exchangeTraeDirectToken falls back to no-proof then other product line, and stops on terminal 20101", async () => {
  const keys = fakeKeys();
  const freshJwt = makeJwt({ exp: 2_000_000_000 });

  // 1st variant (proof) rejected non-terminally, 2nd variant (no proof) succeeds.
  const fallback = fakeFetch((_url, init, call) => {
    const body = JSON.parse(String(init.body));
    if (call === 1) {
      assert.ok(body.DeviceProof);
      return jsonResponse({
        ResponseMetadata: { Error: { Code: "5000", Message: "bad proof" } },
      });
    }
    assert.equal(body.DeviceProof, undefined);
    return jsonResponse({ code: 0, data: { access_token: freshJwt } });
  });
  const ok = await exchangeTraeDirectToken({
    app: fakeApp(),
    refreshToken: "refresh-1",
    deviceId: "device-1",
    machineId: "machine-1",
    devicePrivateKeyPem: keys.privateKeyPem,
    devicePublicKeyPem: keys.publicKeyPem,
    fetchImpl: fallback.fetchImpl,
  });
  assert.equal(ok.jwt, freshJwt);
  assert.equal(fallback.calls.length, 2);

  // Terminal 20101 on the first variant: stop immediately, no retries.
  const terminal = fakeFetch(() =>
    jsonResponse({
      ResponseMetadata: { Error: { Code: "20101", StandardCode: "040012" } },
    }),
  );
  await assert.rejects(
    exchangeTraeDirectToken({
      app: fakeApp(),
      refreshToken: "refresh-1",
      deviceId: "device-1",
      machineId: "machine-1",
      devicePrivateKeyPem: keys.privateKeyPem,
      devicePublicKeyPem: keys.publicKeyPem,
      fetchImpl: terminal.fetchImpl,
    }),
    isBackendError("trae_unavailable", "trae_direct_login_required"),
  );
  assert.equal(terminal.calls.length, 1);
});

test("TraeDirectAuthManager caches valid tokens, refreshes near expiry once for concurrent callers, and tracks storage changes", async () => {
  const keys = fakeKeys();
  let now = 1_800_000_000_000;
  const freshJwt = makeJwt({ exp: Math.floor(now / 1000) + 7200 });
  const initial = fakeAuth({
    expiresAtMs: now + 3600_000,
    devicePrivateKeyPem: keys.privateKeyPem,
    devicePublicKeyPem: keys.publicKeyPem,
  });
  let current = initial;
  const exchange = fakeFetch(() =>
    jsonResponse({
      ResponseMetadata: { Error: { Code: "0" } },
      AccessToken: freshJwt,
    }),
  );
  const manager = new TraeDirectAuthManager({
    readAuth: async () => current,
    fetchImpl: exchange.fetchImpl,
    now: () => now,
  });

  const first = await manager.getToken();
  assert.equal(first.jwt, initial.jwt);
  assert.equal(exchange.calls.length, 0);

  // Near expiry (within 5 min skew): refresh once even for concurrent callers.
  now += 3600_000 - 60_000;
  const [a, b] = await Promise.all([
    manager.getToken(),
    manager.getToken({ force: true }),
  ]);
  assert.equal(a.jwt, freshJwt);
  assert.equal(b.jwt, freshJwt);
  assert.equal(exchange.calls.length, 1);

  // Client refreshed storage itself (new JWT): manager follows storage.
  const nextJwt = makeJwt({ exp: Math.floor(now / 1000) + 9000 });
  current = { ...initial, jwt: nextJwt, expiresAtMs: now + 9000_000 };
  const afterStorageChange = await manager.getToken();
  assert.equal(afterStorageChange.jwt, nextJwt);
  assert.equal(exchange.calls.length, 1);
});

// ---------------------------------------------------------------------------
// protocol: usage / parser / reasoning gate / payload / errors
// ---------------------------------------------------------------------------

test("parseSoloUsage handles flat and nested shapes and treats zero cache as unknown", () => {
  const flat = parseSoloUsage({
    prompt_tokens: 100,
    completion_tokens: 20,
    total_tokens: 120,
    reasoning_tokens: 5,
    prompt_cache_hit_tokens: 0,
    cache_creation_input_tokens: 30,
    credit: 1.5,
  });
  assert.deepEqual(flat, {
    prompt: 100,
    completion: 20,
    total: 120,
    reasoning: 5,
    cached: null,
    cacheCreation: 30,
    credit: 1.5,
  });
  const nested = parseSoloUsage({
    usage: {
      input_tokens: 50,
      output_tokens: 10,
      cache_read_input_tokens: 20,
      reasoning_output_tokens: 4,
    },
  });
  assert.equal(nested.prompt, 50);
  assert.equal(nested.completion, 10);
  assert.equal(nested.total, 60);
  assert.equal(nested.cached, 20);
  assert.equal(nested.reasoning, 4);
  assert.equal(nested.cacheCreation, null);
  assert.deepEqual(toCortexUsage(nested), {
    inputTokens: 50,
    outputTokens: 10,
    totalTokens: 60,
    cachedInputTokens: 20,
    reasoningOutputTokens: 4,
  });
});

test("mergeSoloUsage keeps earlier positive cache values when later frames report zero", () => {
  const first = parseSoloUsage({ prompt_tokens: 10, cached_tokens: 8 });
  const second = parseSoloUsage({ prompt_tokens: 10, cached_tokens: 0 });
  const merged = mergeSoloUsage(first, second);
  assert.equal(merged.cached, 8);
  const third = parseSoloUsage({ prompt_tokens: 10, cached_tokens: 6 });
  assert.equal(mergeSoloUsage(merged, third).cached, 6);
});

test("aggregateV3Usage dedupes repeated frames and sums multi-call output", () => {
  const repeated = [
    parseSoloUsage({ prompt_tokens: 10, completion_tokens: 5, cached_tokens: 4 }),
    parseSoloUsage({ prompt_tokens: 10, completion_tokens: 5, cached_tokens: 4 }),
  ];
  const single = aggregateV3Usage(repeated);
  assert.equal(single?.prompt, 10);
  assert.equal(single?.completion, 5);
  assert.equal(single?.cached, 4);

  const multi = aggregateV3Usage([
    parseSoloUsage({ prompt_tokens: 10, completion_tokens: 5, reasoning_tokens: 2 }),
    parseSoloUsage({ prompt_tokens: 20, completion_tokens: 7, reasoning_tokens: 3 }),
  ]);
  assert.equal(multi?.prompt, 10);
  assert.equal(multi?.completion, 12);
  assert.equal(multi?.total, 22);
  assert.equal(multi?.reasoning, 5);
  assert.equal(aggregateV3Usage([]), null);
});

test("SoloParser splits events across chunks and ignores id/retry lines", () => {
  const text = sse([
    ["output", { response: "Hel" }],
    ["output", { response: "lo" }],
    ["token_usage", { prompt_tokens: 3, completion_tokens: 2 }],
    ["done", { finish_reason: "stop" }],
  ]);
  const parser = new SoloParser();
  const events: SoloEvent[] = [];
  for (let i = 0; i < text.length; i += 7) events.push(...parser.feed(text.slice(i, i + 7)));
  events.push(...parser.finish());
  assert.equal(
    events
      .filter((e) => e.response)
      .map((e) => e.response)
      .join(""),
    "Hello",
  );
  assert.equal(events.find((e) => e.usage)?.usage?.prompt, 3);
  assert.equal(events.find((e) => e.finishReason)?.finishReason, "stop");
});

test("parseSoloEvent extracts inline reasoning JSON and error plan", () => {
  const inline = parseSoloEvent(
    "output",
    JSON.stringify({
      response: JSON.stringify({ reasoning_content: "think", content: "answer" }),
    }),
  );
  assert.equal(inline.response, "answer");
  assert.equal(inline.reasoning, "think");
  const truncated = parseSoloEvent(
    "output",
    JSON.stringify({ response: '{"reasoning_content": "partial' }),
  );
  assert.equal(truncated.response, '{"reasoning_content": "partial');
  const error = parseSoloEvent(
    "error",
    JSON.stringify({
      code: 1005,
      message: "quota",
      extra: { plan: { name: "Pro" } },
    }),
  );
  assert.deepEqual(error.error, { code: 1005, message: "quota", plan: "Pro" });
  const bare = parseSoloEvent("", "[DONE]");
  assert.equal(bare.bareDone, true);
});

test("ReasoningGate emits only the new suffix for cumulative frames and dedupes repeats", () => {
  const gate = new ReasoningGate();
  assert.equal(gate.take("abc"), "abc");
  assert.equal(gate.take("abcdef"), "def");
  assert.equal(gate.take("abcdef"), "");
  const incremental = new ReasoningGate();
  assert.equal(incremental.take("ab"), "ab");
  assert.equal(incremental.take("cd"), "cd");
  assert.equal(incremental.take("cd"), "");
});

test("normalizeTraeDirectMessages flattens tool calls/results and merges same-role turns", () => {
  const messages = normalizeTraeDirectMessages([
    { role: "developer", content: "sys" },
    { role: "user", content: "hi" },
    { role: "user", content: [{ type: "text", text: "again" }] },
    {
      role: "assistant",
      content: "calling",
      tool_calls: [
        { id: "c1", function: { name: "read", arguments: '{"p":1}' } },
      ],
    },
    { role: "tool", tool_call_id: "c1", content: "done" },
  ]);
  assert.deepEqual(
    messages.map((m) => m.role),
    ["system", "user", "assistant", "user"],
  );
  assert.equal(messages[1].content.length, 2);
  assert.match(messages[2].content[1].text, /\[tool_call\] read\(\{"p":1\}\)/);
  assert.equal(messages[3].content[0].text, "[tool_result] done");
});

test("buildTraeDirectPayload derives stable ids per uid and maps effort/max mode", () => {
  const input = {
    model: "deepseek-v4.1-flash",
    functionName: "chat_v3",
    messages: [{ role: "user", content: "hello" }],
    uid: "uid-1",
    deviceId: "device-1",
    machineId: "machine-1",
    effort: "high",
    declaredEfforts: ["low", "high"],
    promptMaxTokens: 64_000,
    isMaxMode: true,
    ideVersion: "0.1.50",
    ideVersionCode: "20260811",
  };
  const a = buildTraeDirectPayload(input);
  const b = buildTraeDirectPayload(input);
  assert.equal(a.model_name, "deepseek-v4.1-flash__dev");
  assert.equal(a.function, "chat_v3");
  assert.equal(a.prompt_max_tokens, 64_000);
  assert.equal(a.is_max_mode, true);
  assert.equal(a.reasoning_effort, "high");
  assert.deepEqual(a.model_info, { reasoning_effort_level: "high" });
  assert.equal(a.conversation_id, b.conversation_id);
  assert.equal(a.session_id, b.session_id);
  assert.equal(a.project_id, b.project_id);
  assert.match(a.conversation_id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  const other = buildTraeDirectPayload({ ...input, uid: "uid-2" });
  assert.notEqual(other.conversation_id, a.conversation_id);
  assert.equal(
    buildTraeDirectPayload({ ...input, promptMaxTokens: null }).prompt_max_tokens,
    168_000,
  );
  assert.equal(stableConversationUuid("x", "conv"), stableConversationUuid("x", "conv"));
  assert.notEqual(stableConversationUuid("x", "conv"), stableConversationUuid("x", "sess"));
});

test("mapTraeDirectEffort picks exact or nearest declared level", () => {
  assert.equal(mapTraeDirectEffort("HIGH", ["low", "high"]), "high");
  assert.equal(mapTraeDirectEffort("medium", ["low", "high"]), "low");
  assert.equal(mapTraeDirectEffort("max", ["light", "high", "extra_high"]), "extra_high");
  assert.equal(mapTraeDirectEffort(undefined, ["high"]), undefined);
  assert.equal(mapTraeDirectEffort("high", []), undefined);
});

test("classifyTraeDirectHttpError and SSE errors map to stable Cortex codes", () => {
  const rejected = classifyTraeDirectHttpError(
    403,
    JSON.stringify({ code: 4011, message: "access_rejected [U002]" }),
  );
  assert.equal(rejected.reason, "trae_direct_access_rejected");
  assert.equal(
    classifyTraeDirectHttpError(401, "{}").reason,
    "trae_direct_login_required",
  );
  assert.equal(
    classifyTraeDirectHttpError(400, JSON.stringify({ code: 1001 })).reason,
    "trae_direct_login_required",
  );
  assert.equal(
    classifyTraeDirectHttpError(200, JSON.stringify({ code: 1005 })).code,
    "quota_exhausted",
  );
  assert.equal(
    classifyTraeDirectHttpError(400, JSON.stringify({ code: 4023 })).reason,
    "trae_param_invalid",
  );
  assert.equal(classifyTraeDirectHttpError(402, "{}").code, "quota_exhausted");
  assert.equal(classifyTraeDirectHttpError(429, "{}").code, "rate_limited");
  const unavailable = classifyTraeDirectHttpError(503, "oops");
  assert.equal(unavailable.code, "upstream_unavailable");
  assert.equal(unavailable.retryable, true);

  assert.equal(
    classifyTraeDirectSseError({ code: 20101, message: "expired" }).reason,
    "trae_direct_login_required",
  );
  assert.equal(
    classifyTraeDirectSseError({ code: 4011, message: "access_rejected" }).reason,
    "trae_direct_access_rejected",
  );
  assert.equal(
    classifyTraeDirectSseError({ code: 4027, message: "bad" }).reason,
    "trae_bad_request",
  );
  assert.equal(
    classifyTraeDirectSseError({ code: null, message: "Too Many Requests" }).code,
    "rate_limited",
  );
});

// ---------------------------------------------------------------------------
// agent v3: sealing / flattening / body / translator
// ---------------------------------------------------------------------------

test("sealV3 round-trips and unsealV3 rejects tampered pin or AAD", () => {
  const at = 1_700_000_000;
  const sealed = sealV3('{"hello":"world"}', at, Buffer.alloc(8, 7), Buffer.alloc(12, 9));
  assert.equal(sealed.at, String(at));
  assert.equal(sealed.pin, "0707070707070707");
  assert.equal(unsealV3(sealed.body, sealed.pin, sealed.at), '{"hello":"world"}');
  assert.equal(unsealV3(sealed.body, "0000000000000000", sealed.at), null);
  assert.equal(unsealV3(sealed.body, sealed.pin, String(at + 1)), null);

  const headers = buildV3Headers({
    jwt: "jwt-1",
    uid: "uid-1",
    deviceId: "device-1",
    machineId: "machine-1",
    sealed,
    nowMs: at * 1000,
  });
  assert.equal(headers["x-request-pin"], sealed.pin);
  assert.equal(headers["x-requested-at"], sealed.at);
  assert.equal(headers["x-requested-at-ms"], String(at * 1000));
  assert.equal(headers.authorization, "Cloud-IDE-JWT jwt-1");
  assert.equal(headers["x-user-region"], "CN");
});

test("flattenV3Messages and buildTraeDirectV3Body produce the agent task envelope", () => {
  const messages = [
    { role: "system", content: "be brief" },
    { role: "user", content: "hello" },
    {
      role: "assistant",
      content: "checking",
      tool_calls: [{ id: "c1", function: { name: "read", arguments: "{}" } }],
    },
    { role: "tool", tool_call_id: "c1", content: "file body" },
  ];
  const flat = flattenV3Messages(messages);
  assert.equal(flat?.system, "be brief");
  assert.match(flat?.prompt ?? "", /User: hello/);
  assert.match(flat?.prompt ?? "", /Assistant: checking/);
  assert.match(flat?.prompt ?? "", /\[Assistant called tool read \(call_id=c1\)/);
  assert.match(flat?.prompt ?? "", /Tool result \(call_id=c1, name=read\):\nfile body/);
  assert.equal(flattenV3Messages([{ role: "system", content: "only sys" }]), null);

  const body = buildTraeDirectV3Body({
    messages,
    model: "deepseek-v4.1-flash",
    functionName: "chat_v3",
    conversationId: "conv-1",
    effort: "high",
    uid: "uid-1",
    deviceId: "device-1",
    jwt: "jwt-1",
    nowMs: Date.UTC(2026, 0, 1, 16, 0, 0), // 2026-01-02 00:00 in Shanghai
  });
  assert.ok(body);
  assert.equal(body.agent_type, "solo_agent");
  assert.equal(body.function, "solo_agent");
  assert.equal(body.mode_type, 2);
  assert.equal(body.config_name, "deepseek-v4.1-flash");
  assert.equal(body.model_name, "deepseek-v4.1-flash");
  assert.equal(body.conversation_id, "conv-1");
  assert.equal(body.extra.auth_token, "jwt-1");
  assert.equal(body.reasoning_effort_level, "high");
  assert.equal(body.raw_rules.length, 1);
  assert.equal(body.raw_rules[0].content, "be brief");
  const vars = JSON.parse(body.render_context.variables);
  assert.equal(vars.custom_agent_prompt, "be brief");
  assert.equal(vars.date, "2026-01-02");
  assert.equal(vars.current_time, "20260102 00:00:00, Friday");
  assert.match(body.query, /Tool result/);
  assert.match(body.query, /Do NOT call the same tool/);
  assert.equal(
    buildTraeDirectV3Body({
      messages,
      model: "m",
      functionName: "multimodal",
      conversationId: "c",
      uid: "u",
      deviceId: "d",
      jwt: "j",
    }),
    null,
  );
});

test("V3ToSoloTranslator maps v3 events and fails when turn_completion is missing", () => {
  const translator = new V3ToSoloTranslator();
  const events = translator.feed(
    sse([
      ["thought", { thought: "", reasoning_content: "thinking" }],
      ["thought", { thought: "OK" }],
      ["token_usage", { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 }],
      ["turn_completion", { finish_reason: "stop" }],
    ]),
  );
  assert.equal(events.find((e) => e.reasoning)?.reasoning, "thinking");
  assert.equal(events.find((e) => e.response)?.response, "OK");
  assert.equal(events.find((e) => e.usage)?.usage?.prompt, 5);
  assert.ok(events.some((e) => e.finishReason === "stop"));

  const truncated = new V3ToSoloTranslator();
  const partial = truncated.feed(sse([["output", { response: "half" }]]));
  const tail = truncated.finish();
  const all = [...partial, ...tail];
  assert.equal(all.find((e) => e.response)?.response, "half");
  const failure = all.find((e) => e.error);
  assert.equal(failure?.error?.code, 502);
  assert.equal(
    classifyTraeDirectSseError(failure!.error!).code,
    "upstream_rejected",
  );
});

// ---------------------------------------------------------------------------
// catalog
// ---------------------------------------------------------------------------

test("parseTraeModelList filters unservable entries, dedupes by function priority, and maps limits/efforts", () => {
  const raw = JSON.stringify({
    chat_v3: [
      catalogModel(),
      catalogModel({ name: "hidden", is_invisible_to_user: true }),
      catalogModel({ name: "off", status: false }),
      catalogModel({ name: "switch", config_switch: "off" }),
      catalogModel({ name: "custom", is_custom_model: true }),
      catalogModel({ name: "provider", provider: "openai" }),
      catalogModel({ name: "source3", config_source: 3 }),
      catalogModel({ name: "embed", usage: "embedding" }),
      catalogModel({
        name: "glm-5.4",
        display_name: "GLM 5.4",
        multimodal: true,
        reasoning_effort_config: undefined,
        context_window_tokens: undefined,
      }),
    ],
    solo_work_lite: [
      catalogModel({ name: "deepseek-v4.1-flash", display_name: "Duplicate" }),
      catalogModel({ name: "solo-only" }),
    ],
  });
  const merged = parseTraeModelList(raw, "trae", new Date("2026-01-02T00:00:00Z"));
  assert.deepEqual(
    merged.map((m) => m.id),
    ["deepseek-v4.1-flash", "glm-5.4", "solo-only"],
  );
  const flash = merged[0];
  assert.equal(flash.name, "DeepSeek V4.1 Flash");
  assert.equal(flash.traeDirect.function, "chat_v3");
  assert.equal(flash.traeDirect.promptMaxTokens, 64_000);
  assert.deepEqual(flash.traeDirect.declaredEfforts, ["low", "high"]);
  assert.equal(flash.traeDirect.defaultEffort, "high");
  assert.equal(flash.limits?.limit.context, 128_000);
  assert.equal(flash.limits?.limit.output, 8192);
  assert.equal(flash.limits?.publishedContext, 256_000);
  assert.equal(flash.limits?.verifiedAt, "2026-01-02");
  const glm = merged[1];
  assert.deepEqual(glm.inputModalities, ["text", "image"]);
  assert.equal(glm.limits, undefined);
  assert.deepEqual(glm.reasoningEfforts, []);
  const solo = parseTraeModelList(raw, "solo");
  assert.equal(solo[0].id, "deepseek-v4.1-flash");
  assert.equal(solo[0].traeDirect.function, "solo_work_lite");
  assert.deepEqual(parseTraeModelList("not-json"), []);
});

test("readTraeModelListFromDb reads state.vscdb read-only and tolerates missing files", () => {
  const dir = mkdtempSync(join(tmpdir(), "cortex-trae-catalog-"));
  try {
    const dbPath = join(dir, "state.vscdb");
    const db = new DatabaseSync(dbPath);
    db.exec("CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT)");
    db.prepare("INSERT INTO ItemTable (key, value) VALUES (?, ?)").run(
      "x_AI.agent.model.model_list_map",
      JSON.stringify({ chat_v3: [catalogModel()] }),
    );
    db.close();
    const entries = readTraeModelListFromDb(dbPath, "trae");
    assert.equal(entries.length, 1);
    assert.equal(entries[0].id, "deepseek-v4.1-flash");
    assert.deepEqual(readTraeModelListFromDb(join(dir, "missing.vscdb"), "trae"), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// client end-to-end with fake fetch (no network)
// ---------------------------------------------------------------------------

function makeClient(
  handler: (url: string, init: RequestInit, call: number) => Response | Promise<Response>,
  authOverrides: Partial<TraeDirectAuth> = {},
) {
  const auth = fakeAuth(authOverrides);
  const exchange = fakeFetch(() =>
    jsonResponse({ ResponseMetadata: { Error: { Code: "0" } }, AccessToken: auth.jwt }),
  );
  const manager = new TraeDirectAuthManager({
    readAuth: async () => auth,
    fetchImpl: exchange.fetchImpl,
  });
  const chat = fakeFetch(handler);
  const client = new TraeDirectClient({
    auth: manager,
    fetchImpl: chat.fetchImpl,
    authorized: () => true,
  });
  return { client, auth, calls: chat.calls, exchangeCalls: exchange.calls };
}

const okModel = catalogModel();

test("TraeDirectClient rejects unauthorized, media and unknown models before any fetch", async () => {
  const unauthorized = new TraeDirectClient({ authorized: () => false });
  await assert.rejects(
    unauthorized.complete("deepseek-v4.1-flash", [{ role: "user", content: "hi" }]),
    isBackendError("trae_unavailable", "trae_direct_unauthorized"),
  );

  await withCatalogDb([okModel], async (_dir, auth) => {
    const { client, calls } = makeClient(() => sseResponse(""), auth);
    await assert.rejects(
      client.complete(
        "deepseek-v4.1-flash",
        [{ role: "user", content: "hi" }],
        undefined,
        { images: ["data:image/png;base64,AAA"] },
      ),
      isBackendError("unsupported_image", "trae_direct_image_unverified"),
    );
    await assert.rejects(
      client.complete(
        "deepseek-v4.1-flash",
        [{ role: "user", content: "hi" }],
        undefined,
        { media: [{ type: "audio" }] },
      ),
      isBackendError("unsupported_media", "trae_direct_media_unsupported"),
    );
    await assert.rejects(
      client.complete("not-a-model", [{ role: "user", content: "hi" }]),
      isBackendError("model_unavailable", "trae_direct_model_missing"),
    );
    assert.equal(calls.length, 0);
  });
});

test("TraeDirectClient streams llm_utils_chat output, reasoning and usage", async () => {
  await withCatalogDb([okModel], async (_dir, auth) => {
    const { client, calls } = makeClient(
      () =>
        sseResponse(
          sse([
            ["thought", { reasoning_content: "think" }],
            ["output", { response: "O" }],
            ["output", { response: "K" }],
            ["token_usage", { prompt_tokens: 12, completion_tokens: 2, cached_tokens: 4 }],
            ["done", { finish_reason: "stop" }],
          ]),
        ),
      auth,
    );
    const deltas: string[] = [];
    const thoughts: string[] = [];
    const usages: unknown[] = [];
    const result = await client.complete(
      "deepseek-v4.1-flash",
      [
        { role: "system", content: "sys" },
        { role: "user", content: "hello" },
      ],
      undefined,
      {
        effort: "high",
        onDelta: (d: string) => deltas.push(d),
        onReasoning: (d: string) => thoughts.push(d),
        onUsage: (u: unknown) => usages.push(u),
      },
    );
    assert.equal(result.content, "OK");
    assert.equal(result.reasoning, "think");
    assert.deepEqual(result.usage, {
      inputTokens: 12,
      outputTokens: 2,
      totalTokens: 14,
      cachedInputTokens: 4,
    });
    assert.deepEqual(deltas, ["O", "K"]);
    assert.deepEqual(thoughts, ["think"]);
    assert.equal(usages.length, 1);

    assert.equal(calls.length, 1);
    assert.equal(
      calls[0].url,
      "https://trae-api-cn.mchost.guru/api/agent/v3/llm_utils_chat",
    );
    const headers = calls[0].init.headers as Record<string, string>;
    assert.equal(headers.authorization, `Cloud-IDE-JWT ${auth.jwt}`);
    assert.equal(headers["x-uid"], "uid-1");
    const body = JSON.parse(String(calls[0].init.body));
    assert.equal(body.model_name, "deepseek-v4.1-flash__dev");
    assert.equal(body.function, "chat_v3");
    assert.equal(body.reasoning_effort, "high");
    assert.equal(body.ide_version, "0.1.50");
  });
});

test("TraeDirectClient falls back to agent v3 on 4011 and remembers v3 preference", async () => {
  await withCatalogDb([okModel], async (_dir, auth) => {
    const v3Stream = sse([
      ["thought", { thought: "", reasoning_content: "plan" }],
      ["output", { response: "OK" }],
      ["token_usage", { prompt_tokens: 20, completion_tokens: 2, total_tokens: 22 }],
      ["turn_completion", { finish_reason: "stop" }],
    ]);
    const { client, calls } = makeClient((url) => {
      if (url.endsWith("/llm_utils_chat")) {
        return jsonResponse(
          { code: 4011, message: "access_rejected [U002]" },
          403,
        );
      }
      return sseResponse(v3Stream);
    }, auth);

    const first = await client.complete(
      "deepseek-v4.1-flash",
      [
        { role: "system", content: "be brief" },
        { role: "user", content: "hello" },
      ],
      undefined,
      { effort: "low" },
    );
    assert.equal(first.content, "OK");
    assert.equal(first.reasoning, "plan");
    assert.equal(first.usage?.inputTokens, 20);
    assert.equal(first.usage?.outputTokens, 2);
    assert.equal(calls.length, 2);
    assert.ok(calls[0].url.endsWith("/llm_utils_chat"));
    assert.ok(calls[1].url.endsWith(TRAE_V3_PATH));

    // The v3 body is sealed; unsealing with the request headers yields the task JSON.
    const headers = calls[1].init.headers as Record<string, string>;
    const plain = unsealV3(
      String(calls[1].init.body),
      headers["x-request-pin"],
      headers["x-requested-at"],
    );
    assert.ok(plain);
    const body = JSON.parse(plain);
    assert.equal(body.function, "solo_agent");
    assert.equal(body.config_name, "deepseek-v4.1-flash");
    assert.equal(body.extra.auth_token, auth.jwt);
    assert.equal(body.render_context.variables.includes("be brief"), true);
    assert.match(body.query, /User: hello/);
    assert.equal(body.reasoning_effort_level, "low");

    // Second call skips llm_utils_chat entirely within the preference window.
    const second = await client.complete("deepseek-v4.1-flash", [
      { role: "user", content: "again" },
    ]);
    assert.equal(second.content, "OK");
    assert.equal(calls.length, 3);
    assert.ok(calls[2].url.endsWith(TRAE_V3_PATH));
  });
});

test("TraeDirectClient force-refreshes once on 401 and retries with the new JWT", async () => {
  await withCatalogDb([okModel], async (_dir, auth) => {
    const freshJwt = makeJwt({ exp: Math.floor(Date.now() / 1000) + 7200 });
    const { client, calls, exchangeCalls } = makeClient(
      (_url, init, call) => {
        const headers = init.headers as Record<string, string>;
        if (call === 1) {
          assert.equal(headers.authorization, `Cloud-IDE-JWT ${auth.jwt}`);
          return jsonResponse({ message: "unauthorized" }, 401);
        }
        assert.equal(headers.authorization, `Cloud-IDE-JWT ${freshJwt}`);
        return sseResponse(
          sse([
            ["output", { response: "OK" }],
            ["done", { finish_reason: "stop" }],
          ]),
        );
      },
      auth,
    );
    // Make the exchange endpoint return the fresh token.
    const originalExchange = exchangeCalls;
    const manager = (client as any).auth as TraeDirectAuthManager;
    const realFetch = (manager as any).fetchImpl as typeof fetch;
    (manager as any).fetchImpl = (async (input: any, init: any) => {
      if (String(input).includes("ExchangeToken"))
        return jsonResponse({
          ResponseMetadata: { Error: { Code: "0" } },
          AccessToken: freshJwt,
        });
      return realFetch(input, init);
    }) as typeof fetch;

    const result = await client.complete("deepseek-v4.1-flash", [
      { role: "user", content: "hi" },
    ]);
    assert.equal(result.content, "OK");
    assert.equal(calls.length, 2);
    assert.equal(originalExchange.length, 0);
  });
});

test("TraeDirectAdapter exposes metadata and delegates to the client", async () => {
  const adapter = new TraeDirectAdapter({ authorized: () => false });
  assert.equal(adapter.id, "trae-direct-client");
  assert.equal(adapter.supportsImages, false);
  assert.equal(adapter.supportsReasoningSummary, true);
  assert.equal(adapter.modelLimits("x"), null);
  await assert.rejects(
    adapter.complete("deepseek-v4.1-flash", [{ role: "user", content: "hi" }]),
    isBackendError("trae_unavailable", "trae_direct_unauthorized"),
  );
});
