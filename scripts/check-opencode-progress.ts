import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { randomBytes } from "node:crypto";
import assert from "node:assert/strict";
import { createGateway } from "../apps/gateway/main.ts";
const root = await realpath(
  await mkdtemp(join(tmpdir(), "opencode-progress-check-")),
);
const key = randomBytes(32).toString("hex");
let backendCalls = 0;
const gateway = createGateway(
  {
    port: 18870,
    experimentalToolProtocol: true,
    parameterPolicy: "compatible",
    aliases: {
      fixture: {
        enabled: true,
        adapter: "codex-client",
        model: "fixture",
        capabilities: { tools: true, reasoning: true },
      },
    },
  },
  key,
  {
    adapters: {
      "codex-client": {
        async complete(
          _model: any,
          messages: any[],
          _signal: any,
          options: any,
        ) {
          backendCalls++;
          options.onStage("client_ready_ms");
          options.onStage("model_ready_ms");
          await new Promise((r) => setTimeout(r, 900));
          const open = messages
            .at(-1)
            ?.content.match(/<gateway_text_[a-f0-9]+>/)?.[0];
          const content = open
            ? open + "READY" + open.replace("<", "</")
            : "READY";
          options.onStage("first_body_ms");
          options.onDelta?.(content);
          return { content, reasoning: "" };
        },
      },
    },
  },
);
gateway.listen(0, "127.0.0.1");
await once(gateway, "listening");
const config = {
  provider: {
    "local-gateway": {
      npm: "@ai-sdk/openai-compatible",
      options: {
        baseURL: `http://127.0.0.1:${(gateway.address() as any).port}/v1`,
        apiKey: key,
      },
      models: {
        fixture: {
          name: "Progress fixture",
          reasoning: true,
          interleaved: { field: "reasoning_content" },
          limit: { context: 32768, output: 2048 },
        },
      },
    },
  },
  model: "local-gateway/fixture",
  small_model: "local-gateway/fixture",
  plugin: [
    new URL(
      "../integrations/opencode-v1/local-gateway-progress.mjs",
      import.meta.url,
    ).href,
  ],
  permission: { "*": "deny" },
};
const child = spawn(
  "opencode",
  ["serve", "--hostname", "127.0.0.1", "--port", "0"],
  {
    cwd: root,
    env: {
      PATH: process.env.PATH ?? "",
      TMPDIR: tmpdir(),
      LANG: "en_US.UTF-8",
      XDG_DATA_HOME: join(root, "data"),
      XDG_CONFIG_HOME: join(root, "config"),
      XDG_CACHE_HOME: join(root, "cache"),
      XDG_STATE_HOME: join(root, "state"),
      OPENCODE_TEST_HOME: join(root, "home"),
      OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
      OPENCODE_DISABLE_AUTOUPDATE: "true",
    },
    stdio: ["ignore", "pipe", "pipe"],
  },
);
let logs = "";
let resolveReady: (v: string) => void = () => {},
  rejectReady: (v: Error) => void = () => {};
const ready = new Promise<string>((resolve, reject) => {
  resolveReady = resolve;
  rejectReady = reject;
});
const capture = (bytes: Buffer) => {
  logs = (logs + bytes.toString()).slice(-8000);
  const match = logs.match(/http:\/\/127\.0\.0\.1:(\d+)/);
  if (match && Number(match[1])) resolveReady(match[0]);
};
child.stdout.on("data", capture);
child.stderr.on("data", capture);
child.once("error", rejectReady);
const timer = setTimeout(
  () => rejectReady(new Error("OpenCode serve startup timed out")),
  20000,
);
const eventsAbort = new AbortController();
const toasts: any[] = [];
let reader: Promise<void> | undefined;
let answerFinished = false;
try {
  const base = await ready;
  clearTimeout(timer);
  const query = "?directory=" + encodeURIComponent(root);
  const post = (path: string, body: any) =>
    fetch(base + path + query, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20000),
    });
  const events = await fetch(base + "/event" + query, {
    signal: eventsAbort.signal,
  });
  const started = Date.now();
  reader = (async () => {
    let buffer = "";
    for await (const chunk of events.body!) {
      buffer += new TextDecoder().decode(chunk);
      let end: number;
      while ((end = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        if (!line.startsWith("data:")) continue;
        try {
          const value = JSON.parse(line.slice(5));
          const event = value.payload ?? value;
          if (event.type === "tui.toast.show")
            toasts.push({
              title: event.properties?.title,
              message: event.properties?.message,
              elapsedMs: Date.now() - started,
              beforeAnswer: !answerFinished,
            });
        } catch {}
      }
    }
  })();
  reader.catch(() => {});
  const sessionResponse = await post("/session", {
    title: "System progress fixture",
  });
  assert.equal(sessionResponse.status, 200);
  const session = await sessionResponse.json();
  const response = await post("/session/" + session.id + "/message", {
    model: { providerID: "local-gateway", modelID: "fixture" },
    parts: [{ type: "text", text: "Reply READY without tools." }],
  });
  const body = await response.json();
  answerFinished = true;
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(response.status, 200);
  const text = body.parts
    ?.filter((p: any) => p.type === "text")
    .map((p: any) => p.text)
    .join("");
  assert.equal(text, "READY");
  assert.ok(
    toasts.some((t) => t.beforeAnswer && t.title === "系统进度（非模型思考）"),
    "Actual OpenCode did not publish a system progress toast",
  );
  assert.ok(
    toasts.some((t) => t.message?.includes("等待模型首段输出")),
    "Waiting status was not published",
  );
  assert.ok(
    !body.parts?.some((p: any) => p.type === "reasoning"),
    "Progress was incorrectly inserted into model reasoning",
  );
  const report = {
    scope:
      "installed OpenCode server, actual plugin and native tui.toast.show events, isolated synthetic model",
    passed: true,
    backendCalls,
    toasts,
    modelTextUnchanged: true,
    noFakeReasoning: true,
  };
  console.log(JSON.stringify(report));
  if (process.env.GATEWAY_CHECK_REPORT)
    await writeFile(
      process.env.GATEWAY_CHECK_REPORT,
      JSON.stringify(report, null, 2) + "\n",
    );
} finally {
  clearTimeout(timer);
  eventsAbort.abort();
  await reader?.catch(() => {});
  child.kill("SIGKILL");
  await new Promise<void>((r) => gateway.close(() => r()));
  await rm(root, { recursive: true, force: true });
}
