import assert from "node:assert/strict";
import http from "node:http";
import { describe, it } from "node:test";
import { startCortexGateway } from "../../apps/gateway/src/main.ts";

function httpRequest(opts: {
  port: number;
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: opts.port,
        method: opts.method,
        path: opts.path,
        headers: opts.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

describe("gateway security, hardening, and SSE protocol integration", () => {
  it("blocks DNS rebinding Host headers, validates API params, streams Anthropic/Responses SSE, and detects midstream EOF", async () => {
    let truncateNextStream = false;
    let lastSystemPrompt = "";

    const mockUpstream = http.createServer(async (req, res) => {
      if (req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "m1" }] }));
        return;
      }
      if (req.url === "/v1/chat/completions") {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          stream?: boolean;
          messages: Array<{ role: string; content: string }>;
        };
        const sysMsg = body.messages.find((m) => m.role === "system");
        lastSystemPrompt = sysMsg ? sysMsg.content : "";

        if (body.stream) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "前半句" } }] })}\n\n`);
          if (truncateNextStream) {
            truncateNextStream = false;
            res.end(); // Clean FIN without finish_reason or [DONE]
            return;
          }
          res.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    tool_calls: [{ index: 0, id: "tc_1", function: { name: "ping", arguments: '{"ok":true}' } }],
                  },
                  finish_reason: "tool_calls",
                },
              ],
            })}\n\n`,
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          }),
        );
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
      // 1. DNS Rebinding blocked on both /admin HTML and /admin/api/*
      const evilHtml = await httpRequest({
        port: gw.port,
        method: "GET",
        path: "/admin",
        headers: { Host: `evil.attacker.example:${gw.port}` },
      });
      assert.equal(evilHtml.status, 403);
      assert.ok(!evilHtml.body.includes(gw.adminSession));

      const evilApi = await httpRequest({
        port: gw.port,
        method: "POST",
        path: "/admin/api/keys",
        headers: {
          Host: `evil.attacker.example:${gw.port}`,
          Origin: `http://evil.attacker.example:${gw.port}`,
          "x-cortex-admin-session": gw.adminSession,
          "content-type": "application/json",
        },
        body: JSON.stringify({ name: "stolen" }),
      });
      assert.equal(evilApi.status, 403);

      const adminHeaders = {
        "content-type": "application/json",
        "x-cortex-admin-session": gw.adminSession,
      };

      // 2. Routes reject pinModel and missing effort
      const pinRes = await fetch(`${gw.url}/admin/api/routes`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          name: "bad-pin",
          pinModel: true,
          targets: [{ channelId: "openai:x", model: "m1", effort: "high" }],
        }),
      });
      assert.equal(pinRes.status, 400);

      const noEffRes = await fetch(`${gw.url}/admin/api/routes`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          name: "bad-eff",
          targets: [{ channelId: "openai:x", model: "m1" }],
        }),
      });
      assert.equal(noEffRes.status, 400);

      // 3. /admin/api/requests rejects invalid limit/page params with 400 (not 500)
      const badLimit = await fetch(`${gw.url}/admin/api/requests?limit=abc`, { headers: adminHeaders });
      assert.equal(badLimit.status, 400);
      const badPageZero = await fetch(`${gw.url}/admin/api/requests?page=0`, { headers: adminHeaders });
      assert.equal(badPageZero.status, 400);
      const badPageStr = await fetch(`${gw.url}/admin/api/requests?page=abc`, { headers: adminHeaders });
      assert.equal(badPageStr.status, 400);
      const mixedPageCursor = await fetch(
        `${gw.url}/admin/api/requests?page=1&cursorTs=1700000000000&cursorId=req_1`,
        { headers: adminHeaders },
      );
      assert.equal(mixedPageCursor.status, 400);

      // 4. Add channel (name preserved), model (clearing null persists), route, key
      const chRes = await fetch(`${gw.url}/admin/api/channels`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          catalogId: "openai-custom",
          name: "myup",
          baseUrl: `http://127.0.0.1:${upPort}/v1`,
          apiKey: "sk-up-123",
        }),
      });
      assert.equal(chRes.status, 201);
      const chJson = (await chRes.json()) as { id: string; name: string };
      assert.equal(chJson.id, "openai:myup");
      assert.equal(chJson.name, "myup");

      await fetch(`${gw.url}/admin/api/models`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          channelId: "openai:myup",
          id: "m1",
          contextTokens: 128000,
          maxOutputTokens: 8192,
          effortMode: "none",
          nativeWords: [],
        }),
      });

      // Clear contextTokens to null and verify it stays null
      await fetch(`${gw.url}/admin/api/models/openai%3Amyup/m1`, {
        method: "PUT",
        headers: adminHeaders,
        body: JSON.stringify({ contextTokens: null, maxOutputTokens: null }),
      });
      const modelsList = (await (await fetch(`${gw.url}/admin/api/models`, { headers: adminHeaders })).json()) as {
        items: Array<{ id: string; contextTokens: number | null; maxOutputTokens: number | null }>;
      };
      assert.equal(modelsList.items[0].contextTokens, null);
      assert.equal(modelsList.items[0].maxOutputTokens, null);

      const rtRes = await fetch(`${gw.url}/admin/api/routes`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          name: "proto-route",
          strategy: "smart",
          toolPolicy: "enhanced",
          targets: [{ channelId: "openai:myup", model: "m1", effort: "off" }],
        }),
      });
      assert.equal(rtRes.status, 201);

      const keyRes = await fetch(`${gw.url}/admin/api/keys`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ name: "tester" }),
      });
      const { fullKey } = (await keyRes.json()) as { fullKey: string };

      // 5. Anthropic /v1/messages SSE streaming + tool_use + privacy on system prompt
      const antSse = await fetch(`${gw.url}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${fullKey}` },
        body: JSON.stringify({
          model: "proto-route",
          max_tokens: 256,
          stream: true,
          system: "Contact secret.audit@example.com",
          messages: [{ role: "user", content: "hi" }],
        }),
      });
      assert.equal(antSse.status, 200);
      assert.ok((antSse.headers.get("content-type") || "").includes("text/event-stream"));
      assert.ok((antSse.headers.get("x-cortex-request-id") || "").startsWith("req_"));
      const antBody = await antSse.text();
      assert.ok(antBody.includes("event: message_start"));
      assert.ok(antBody.includes('"type":"tool_use"'));
      assert.ok(antBody.includes("event: message_stop"));
      assert.ok(!antBody.includes("[DONE]"));
      assert.ok(!lastSystemPrompt.includes("secret.audit@example.com"));

      // 6. OpenAI /v1/responses SSE streaming + previous_response_id rejected with 400
      const prevBad = await fetch(`${gw.url}/v1/responses`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${fullKey}` },
        body: JSON.stringify({
          model: "proto-route",
          previous_response_id: "resp_old",
          input: "hi",
        }),
      });
      assert.equal(prevBad.status, 400);

      const respSse = await fetch(`${gw.url}/v1/responses`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${fullKey}` },
        body: JSON.stringify({
          model: "proto-route",
          stream: true,
          input: "hi",
        }),
      });
      assert.equal(respSse.status, 200);
      assert.ok((respSse.headers.get("content-type") || "").includes("text/event-stream"));
      assert.ok((respSse.headers.get("x-cortex-request-id") || "").startsWith("req_"));
      const respBody = await respSse.text();
      assert.ok(respBody.includes("event: response.created"));
      assert.ok(respBody.includes("event: response.function_call_arguments.delta"));
      assert.ok(respBody.includes("event: response.completed"));
      assert.ok(!respBody.includes("[DONE]"));

      // 7. Premature EOF on OpenAI Chat SSE returns error frame without [DONE] and logs midstream_error
      truncateNextStream = true;
      const eofRes = await fetch(`${gw.url}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${fullKey}` },
        body: JSON.stringify({
          model: "proto-route",
          stream: true,
          messages: [{ role: "user", content: "hi" }],
        }),
      });
      assert.equal(eofRes.status, 200);
      const eofBody = await eofRes.text();
      assert.ok(eofBody.includes("前半句"));
      assert.ok(eofBody.includes('"error"'));
      assert.ok(!eofBody.includes('"finish_reason":"stop"'));
      assert.ok(!eofBody.includes("[DONE]"));

      // 8. Cursor pagination & page-based server pagination both work on /admin/api/requests
      const page1 = (await (
        await fetch(`${gw.url}/admin/api/requests?limit=2`, { headers: adminHeaders })
      ).json()) as {
        total: number;
        page: number;
        limit: number;
        totalPages: number;
        items: Array<{ id: string; cancelReason?: string | null }>;
        nextCursor?: { ts: number; id: string };
      };
      assert.equal(page1.total, 3);
      assert.equal(page1.page, 1);
      assert.equal(page1.limit, 2);
      assert.equal(page1.totalPages, 2);
      assert.equal(page1.items.length, 2);
      assert.ok(page1.nextCursor);
      const page2 = (await (
        await fetch(
          `${gw.url}/admin/api/requests?limit=2&cursorTs=${page1.nextCursor!.ts}&cursorId=${encodeURIComponent(page1.nextCursor!.id)}`,
          { headers: adminHeaders },
        )
      ).json()) as { items: Array<{ id: string }> };
      assert.equal(page2.items.length, 1);
      assert.ok(!page1.items.some((x) => x.id === page2.items[0].id));

      const offsetPage2 = (await (
        await fetch(`${gw.url}/admin/api/requests?limit=2&page=2`, { headers: adminHeaders })
      ).json()) as {
        total: number;
        page: number;
        totalPages: number;
        items: Array<{ id: string }>;
      };
      assert.equal(offsetPage2.total, 3);
      assert.equal(offsetPage2.page, 2);
      assert.equal(offsetPage2.totalPages, 2);
      assert.equal(offsetPage2.items.length, 1);
      assert.equal(offsetPage2.items[0].id, page2.items[0].id);

      // Confirm midstream EOF was recorded with cancelReason = midstream_error:...
      assert.ok(
        page1.items.some((x) => typeof x.cancelReason === "string" && x.cancelReason.startsWith("midstream_error:")),
      );

      // 9. Remove channel -> routing refuses to hit it
      await fetch(`${gw.url}/admin/api/channels/openai%3Amyup`, {
        method: "DELETE",
        headers: adminHeaders,
      });
      const afterRemove = await fetch(`${gw.url}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${fullKey}` },
        body: JSON.stringify({
          model: "proto-route",
          messages: [{ role: "user", content: "hi" }],
        }),
      });
      assert.ok(afterRemove.status >= 400);
    } finally {
      await gw.close();
      await new Promise<void>((r) => mockUpstream.close(() => r()));
    }
  });
});
