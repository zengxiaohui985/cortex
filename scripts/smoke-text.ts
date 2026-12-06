// Explicit live smoke test: sends one tiny model request to each backend.
// API key and Antigravity CSRF stay in memory. No persistent routes are changed.
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createGateway } from "../apps/gateway/main.ts";
const key = randomBytes(32).toString("hex");
const routes = {
  "deepseek-4.1-flash": {
    enabled: true,
    adapter: "codex-client",
    model: "gpt-6.1-sol",
  },
  "probe-antigravity-flash": {
    enabled: true,
    adapter: "antigravity-client",
    model: "MODEL_PLACEHOLDER_M318",
  },
};
const server = createGateway(
  { port: 18870, experimentalTextOnly: true, aliases: routes },
  key,
);
server.listen(0, "127.0.0.1");
await once(server, "listening");
const address = server.address() as any;
try {
  for (const alias of Object.keys(routes)) {
    const response = await fetch(
      `http://127.0.0.1:${address.port}/v1/chat/completions`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${key}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: alias,
          messages: [
            {
              role: "user",
              content: "Reply with exactly GATEWAY_OK. Do not use tools.",
            },
          ],
        }),
        signal: AbortSignal.timeout(120000),
      },
    );
    const body = await response.json();
    const passed =
      response.status === 200 &&
      body.model === alias &&
      body.choices?.[0]?.message?.content?.trim() === "GATEWAY_OK";
    console.log(
      JSON.stringify({
        alias,
        httpStatus: response.status,
        model: body.model ?? null,
        content: body.choices?.[0]?.message?.content?.slice(0, 200) ?? null,
        errorCode: body.error?.code ?? null,
        passed,
      }),
    );
    if (!passed) process.exitCode = 1;
  }
} finally {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}
