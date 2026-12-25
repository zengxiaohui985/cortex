import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PhanthyClient,
  selectGateway,
  discoverDesktopGateway,
  type TokenProvider,
} from "../packages/backend-adapters/phanthy-http-client.ts";
import { PhanthyAdapter } from "../packages/backend-adapters/phanthy.ts";

const gateway = {
  baseURL: "http://127.0.0.1:5555/v1",
  source: "test",
};

function fixedTokens(token = "test-token"): TokenProvider {
  return async () => token;
}

function makeClient(
  fetchImpl: typeof fetch,
  options: Record<string, unknown> = {},
) {
  return new PhanthyClient({
    env: {},
    platform: "darwin",
    fetchImpl,
    discover: async () => gateway,
    clientVersion: "0.2.21",
    tokenProvider: fixedTokens(),
    deviceHeaderBuilder: async (cliVersion) =>
      Buffer.from(JSON.stringify({ version: 1, cliVersion })).toString(
        "base64url",
      ),
    cachePath: join(tmpdir(), "phanthy-http-test-" + process.pid + ".json"),
    ...options,
  });
}

test("chat headers match the official phanthy-codeo client and never contain cortex", async () => {
  let seen: any;
  const client = makeClient((async (input: any, init: any) => {
    seen = { url: String(input), init };
    return new Response("", { status: 200 });
  }) as any);

  await client.chat(
    { model: "Phano-6.2s", messages: [] },
    new AbortController().signal,
    { execution: { sessionId: "conv_abc123" } },
  );

  assert.equal(seen.url, "http://127.0.0.1:5555/v1/chat/completions");
  assert.equal(seen.init.method, "POST");
  assert.equal(seen.init.redirect, "error");
  const headers = new Headers(seen.init.headers);
  assert.equal(headers.get("authorization"), "Bearer test-token");
  assert.equal(headers.get("user-agent"), "phanthy-codeo/0.2.21");
  assert.equal(headers.get("x-phanthy-product"), "phanthy_code");
  assert.equal(headers.get("x-phanthy-client-source"), "desktop");
  assert.equal(headers.get("x-phanthy-client"), null);
  assert.equal(headers.get("x-phanthy-session"), "conv_abc123");
  assert.match(headers.get("x-phanthy-request") || "", /^[0-9a-f-]{36}$/);
  assert.equal(
    headers.get("x-phanthy-cli-device"),
    Buffer.from(JSON.stringify({ version: 1, cliVersion: "0.2.21" })).toString(
      "base64url",
    ),
  );
  assert.equal(headers.get("content-type"), "application/json");
  assert.equal(headers.get("accept"), "text/event-stream");
  assert.equal(headers.get("x-client-request-id"), null);
  // No header name or value may leak the local gateway's brand.
  for (const [name, value] of headers.entries()) {
    assert.equal(name.includes("cortex"), false);
    assert.equal(value.includes("cortex"), false);
  }

  // A missing or branded session id is replaced with a clean conversation id.
  await client.chat({ model: "m", messages: [] }, new AbortController().signal, {
    execution: { sessionId: "cortex_legacy" },
  });
  const fallback = new Headers(seen.init.headers);
  assert.match(fallback.get("x-phanthy-session") || "", /^conv_[0-9a-f-]{36}$/);
  assert.equal(fallback.get("x-phanthy-session")?.includes("cortex"), false);
});

test("chat refreshes an expired token once on 401 and replays the request", async () => {
  let tokenCalls: any[] = [];
  const tokens: TokenProvider = async (options = {}) => {
    tokenCalls.push(options);
    return options.forceRefresh ? "fresh-token" : "stale-token";
  };
  const seen: string[] = [];
  const client = makeClient(
    (async (_input: any, init: any) => {
      const auth = new Headers(init.headers).get("authorization") || "";
      seen.push(auth);
      return seen.length === 1
        ? new Response("", { status: 401 })
        : new Response("", { status: 200 });
    }) as any,
    { tokenProvider: tokens },
  );
  const response = await client.chat(
    { model: "m", messages: [] },
    new AbortController().signal,
    { execution: { sessionId: "conv_1" } },
  );
  assert.equal(response.status, 200);
  assert.deepEqual(seen, ["Bearer stale-token", "Bearer fresh-token"]);
  assert.equal(tokenCalls.length, 2);
  assert.equal(tokenCalls[1].forceRefresh, true);
  assert.equal(tokenCalls[1].rejectedToken, "stale-token");
});

test("models use reasoning_efforts and limits from the official catalog, and keep the last good catalog on failure", async () => {
  const dir = await mkdtemp(join(tmpdir(), "phanthy-catalog-"));
  const cachePath = join(dir, "models.json");
  const catalog = {
    schema_version: 1,
    default_model: "deepseek-v4.1-flash-1017",
    models: [
      {
        id: "deepseek-v4.1-flash-1017",
        label: "DeepSeek",
        context_window: 1048576,
        capabilities: {
          glm_reasoning_effort: true,
          reasoning_efforts: ["none", "low", "high", "max"],
        },
        limits: { max_output_tokens: 128000 },
      },
      {
        id: "plain-model",
        label: "Plain",
        context_window: 100000,
        capabilities: {},
      },
    ],
  };
  let fail = false;
  const client = makeClient(
    (async (input: any) => {
      if (String(input).includes("/api/phanthy_code/models")) {
        if (fail) throw new Error("network down");
        return new Response(JSON.stringify(catalog), { status: 200 });
      }
      return new Response("", { status: 404 });
    }) as any,
    { cachePath },
  );
  try {
    const models = await client.models(true);
    const deepseek = models.find((m: any) => m.id === "deepseek-v4.1-flash-1017");
    assert.deepEqual(
      deepseek.reasoningEfforts.map((e: any) => e.reasoningEffort),
      ["none", "low", "high", "max"],
    );
    assert.equal(deepseek.reasoning, true);
    assert.equal(deepseek.limits.limit.context, 1048576);
    assert.equal(deepseek.limits.limit.output, 128000);
    assert.deepEqual(deepseek.inputModalities, ["text", "image"]);
    assert.equal(deepseek.source, "client_catalog");

    const plain = models.find((m: any) => m.id === "plain-model");
    assert.equal(plain.limits.limit.output, 16384);
    assert.equal(plain.reasoning, false);

    // Remove the disk cache and force a remote failure: the in-memory catalog
    // must survive so model limits remain available for routing.
    await rm(cachePath, { force: true });
    fail = true;
    await assert.rejects(client.models(true), (error: any) => {
      assert.equal(error.code, "phanthy_unavailable");
      assert.equal(error.reason, "phanthy_catalog_unavailable");
      return true;
    });
    assert.equal(
      client.modelLimits("deepseek-v4.1-flash-1017")?.limit?.context,
      1048576,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("catalog 403 is reported as auth rejection instead of silently serving stale cache", async () => {
  const client = makeClient((async () =>
    new Response(
      JSON.stringify({ error: { code: "request_not_authorized" } }),
      {
        status: 403,
        headers: { "x-phanthy-lease-reason": "lease_expired" },
      },
    )) as any);
  await assert.rejects(client.models(true), (error: any) => {
    assert.equal(error.code, "phanthy_unavailable");
    assert.equal(error.reason, "phanthy_auth_rejected");
    return true;
  });
});

test("adapter maps 403 details safely and honours Retry-After", async () => {
  const adapter = new PhanthyAdapter({
    chat: async () =>
      new Response(JSON.stringify({ error: { code: "request_not_authorized", message: "PRIVATE" } }), {
        status: 403,
      }),
    modelLimits: () => null,
  });
  await assert.rejects(
    adapter.complete("m", [], undefined, { nativeChat: { messages: [] } }),
    (error: any) => {
      assert.equal(error.code, "phanthy_rejected");
      assert.equal(error.reason, "phanthy_http_403");
      assert.match(error.message, /request_not_authorized/);
      assert.equal(JSON.stringify(error).includes("PRIVATE"), false);
      return true;
    },
  );
  const limited = new PhanthyAdapter({
    chat: async () =>
      new Response("PRIVATE", { status: 429, headers: { "Retry-After": "25" } }),
    modelLimits: () => null,
  });
  await assert.rejects(
    limited.complete("m", [], undefined, { nativeChat: { messages: [] } }),
    (error: any) =>
      error.code === "rate_limited" && error.retryAfterMs === 25000,
  );
});

test("gateway discovery distinguishes a closed desktop from an unstarted gateway", async () => {
  assert.throws(
    () => selectGateway([], "darwin"),
    (error: any) => error.reason === "phanthy_gateway_not_started",
  );
  await assert.rejects(
    discoverDesktopGateway({
      platform: "darwin",
      env: {},
      run: async () => {
        throw Object.assign(new Error("lsof"), { code: 1, stdout: "" });
      },
    }),
    (error: any) => error.reason === "phanthy_desktop_not_running",
  );
});
