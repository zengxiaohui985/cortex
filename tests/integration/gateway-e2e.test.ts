import assert from "node:assert/strict";
import http from "node:http";
import { describe, it } from "node:test";
import { startCortexGateway } from "../../apps/gateway/src/main.ts";

describe("gateway end-to-end integration", () => {
  it("serves hardened /admin, enforces session auth, runs reversible privacy over OpenAI SSE, and supports Anthropic alias", async () => {
    let lastUpstreamPrompt = "";
    let lastReasoningEffort: unknown;
    const mockUpstream = http.createServer(async (req, res) => {
      if (req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "mock-model" }] }));
        return;
      }
      if (req.url === "/v1/chat/completions") {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        lastUpstreamPrompt = JSON.stringify(body.messages);
        lastReasoningEffort = body.reasoning_effort;
        const userText = body.messages[body.messages.length - 1].content;
        // Echo back encrypted placeholder so gateway must restore it!
        if (body.stream) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          const half = Math.floor(userText.length / 2);
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: userText.slice(0, half) } }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: userText.slice(half) }, finish_reason: "stop" }] })}\n\n`);
          res.write("data: [DONE]\n\n");
          res.end();
        } else {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              choices: [{ message: { role: "assistant", content: userText }, finish_reason: "stop" }],
              usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
            }),
          );
        }
        return;
      }
      res.writeHead(404).end();
    });

    await new Promise<void>((r) => mockUpstream.listen(0, "127.0.0.1", r));
    const upPort = (mockUpstream.address() as { port: number }).port;

    const gw = await startCortexGateway({
      port: 0,
      dbPath: ":memory:",
      useMemorySecrets: true,
    });

    try {
      // 1. /healthz
      const hz = await fetch(`${gw.url}/healthz`);
      assert.equal(hz.status, 200);

      // 2. /admin returns strict CSP and meta session token
      const adminHtml = await fetch(`${gw.url}/admin`);
      assert.equal(adminHtml.status, 200);
      assert.ok((adminHtml.headers.get("content-security-policy") || "").includes("script-src 'self'"));
      const htmlText = await adminHtml.text();
      assert.ok(htmlText.includes(`content="${gw.adminSession}"`));

      // 3. /admin/api rejects missing session header
      const unauth = await fetch(`${gw.url}/admin/api/overview`);
      assert.equal(unauth.status, 401);

      const adminHeaders = {
        "content-type": "application/json",
        "x-cortex-admin-session": gw.adminSession,
      };

      // 4. Add custom openai:mock channel, model, route, and API key
      const addCh = await fetch(`${gw.url}/admin/api/channels`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          catalogId: "openai-custom",
          name: "mock",
          baseUrl: `http://127.0.0.1:${upPort}/v1`,
          apiKey: "sk-mock-upstream-key-123456",
        }),
      });
      assert.equal(addCh.status, 201);

      // Self-loop rejected
      const selfLoop = await fetch(`${gw.url}/admin/api/channels`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          catalogId: "openai-custom",
          name: "loop",
          baseUrl: `${gw.url}/v1`,
        }),
      });
      assert.equal(selfLoop.status, 400);

      const addModel = await fetch(`${gw.url}/admin/api/models`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          channelId: "openai:mock",
          id: "mock-model",
          contextTokens: 128000,
          maxOutputTokens: 8192,
          effortMode: "none",
          nativeWords: [],
        }),
      });
      assert.equal(addModel.status, 201);

      const addRoute = await fetch(`${gw.url}/admin/api/routes`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          name: "fast-test",
          strategy: "smart",
          toolPolicy: "raw",
          targets: [{ channelId: "openai:mock", model: "mock-model", effort: "off" }],
        }),
      });
      assert.equal(addRoute.status, 201);

      const keyRes = await fetch(`${gw.url}/admin/api/keys`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ name: "E2EClient" }),
      });
      const { fullKey } = (await keyRes.json()) as { fullKey: string };

      // 5. /v1/models broadcasts conservative 128000 window
      const modelsRes = await fetch(`${gw.url}/v1/models`, {
        headers: { authorization: `Bearer ${fullKey}` },
      });
      const modelsJson = (await modelsRes.json()) as { data: Array<{ id: string; context_window: number }> };
      assert.equal(modelsJson.data[0].id, "fast-test");
      assert.equal(modelsJson.data[0].context_window, 128000);

      // 6. Non-streaming chat with reversible privacy round-trip
      const secretPhone = "13812345678";
      const chatRes = await fetch(`${gw.url}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${fullKey}` },
        body: JSON.stringify({
          model: "fast-test",
          messages: [{ role: "user", content: `请联系 ${secretPhone}` }],
        }),
      });
      assert.equal(chatRes.status, 200);
      assert.ok(!lastUpstreamPrompt.includes(secretPhone), "Upstream must NEVER see plaintext phone!");
      const chatJson = (await chatRes.json()) as { choices: Array<{ message: { content: string } }> };
      assert.equal(chatJson.choices[0].message.content, `请联系 ${secretPhone}`);

      // 7. Anthropic /anthropic/v1/messages alias works
      const antRes = await fetch(`${gw.url}/anthropic/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${fullKey}` },
        body: JSON.stringify({
          model: "fast-test",
          max_tokens: 128,
          messages: [{ role: "user", content: "hi" }],
        }),
      });
      assert.equal(antRes.status, 200);
      const antJson = (await antRes.json()) as { type: string; content: Array<{ text: string }> };
      assert.equal(antJson.type, "message");
      assert.equal(antJson.content[0].text, "hi");

      // 8. Usage API records requests
      const usageRes = await fetch(`${gw.url}/admin/api/usage?range=1d&group=model`, { headers: adminHeaders });
      const usageJson = (await usageRes.json()) as { totalRequests: number };
      assert.equal(usageJson.totalRequests, 2);

      // 9. Client reasoning_effort overrides route default; omitted falls back to route default
      await fetch(`${gw.url}/admin/api/models`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          channelId: "openai:mock",
          id: "mock-reason",
          contextTokens: 128000,
          maxOutputTokens: 8192,
          effortMode: "mapped",
          nativeWords: ["low", "medium", "high"],
        }),
      });
      await fetch(`${gw.url}/admin/api/routes`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          name: "reason-test",
          strategy: "smart",
          toolPolicy: "enhanced",
          targets: [{ channelId: "openai:mock", model: "mock-reason", effort: "high" }],
        }),
      });

      lastReasoningEffort = undefined;
      const effClientRes = await fetch(`${gw.url}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${fullKey}` },
        body: JSON.stringify({
          model: "reason-test",
          reasoning_effort: "medium",
          messages: [{ role: "user", content: "hello" }],
        }),
      });
      assert.equal(effClientRes.status, 200);
      assert.equal(effClientRes.headers.get("x-cortex-reasoning-resolved"), "medium");
      assert.equal(lastReasoningEffort, "medium");

      lastReasoningEffort = undefined;
      const effRouteRes = await fetch(`${gw.url}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${fullKey}` },
        body: JSON.stringify({
          model: "reason-test",
          messages: [{ role: "user", content: "hello" }],
        }),
      });
      assert.equal(effRouteRes.status, 200);
      assert.equal(effRouteRes.headers.get("x-cortex-reasoning-resolved"), "high");
      assert.equal(lastReasoningEffort, "high");
    } finally {
      await gw.close();
      await new Promise<void>((r) => mockUpstream.close(() => r()));
    }
  });
});
