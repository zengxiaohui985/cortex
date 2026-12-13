import { BackendError } from "../packages/backend-adapters/error.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ReadinessService,
  verifiedClients,
} from "../packages/core/readiness.ts";
import { createGateway } from "../apps/gateway/main.ts";
import {
  codeFingerprint,
  releaseVerification,
} from "../packages/core/release.ts";
const route = {
  enabled: true,
  adapter: "codex-client",
  model: "fixture",
  capabilities: { images: true, tools: true, reasoning: true },
};
const catalog = [
  {
    id: "fixture",
    inputModalities: ["text", "image"],
    reasoningEfforts: [{ reasoningEffort: "low" }],
  },
];
const versions = async () => ({ ...verifiedClients });

test("concurrent preflights share one read-only inspection and refresh after expiry", async () => {
  let now = 0,
    calls = 0,
    models = catalog;
  const readiness = new ReadinessService({
    now: () => now,
    versions,
    probes: {
      "codex-client": async () => {
        calls++;
        await new Promise((r) => setTimeout(r, 1));
        return { models };
      },
    },
  });
  await Promise.all(
    Array.from({ length: 12 }, () =>
      readiness.assertRoute(route, { images: true, effort: "low" }),
    ),
  );
  assert.equal(calls, 1);
  models = [];
  await readiness.assertRoute(route);
  assert.equal(calls, 1);
  // Within stale-while-revalidate window (60s..300s), cached ready state returns
  // immediately while triggering a single background refresh.
  now = 60_001;
  await readiness.assertRoute(route);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(calls, 2);
  // Background refresh recorded empty catalog, so subsequent request fails immediately.
  await assert.rejects(
    readiness.assertRoute(route),
    (e: any) => e.code === "backend_not_ready",
  );
  assert.equal(calls, 2);
  // After hard stale expiry (>300s), synchronous probe runs.
  models = catalog;
  now = 365_000;
  await readiness.assertRoute(route);
  assert.equal(calls, 3);
  // Manual invalidation forces immediate re-probe on next request.
  models = [];
  readiness.invalidate("codex-client");
  await assert.rejects(
    readiness.assertRoute(route),
    (e: any) => e.code === "backend_not_ready",
  );
  assert.equal(calls, 4);
});
test("failed connection or login checks recover promptly without leaking probe errors", async () => {
  let now = 0,
    calls = 0,
    mode = "login";
  const readiness = new ReadinessService({
    now: () => now,
    versions,
    probes: {
      "codex-client": async () => {
        calls++;
        if (mode === "error") throw new Error("PRIVATE_PROVIDER_ERROR");
        return { loginRequired: mode === "login", models: catalog };
      },
    },
  });
  await assert.rejects(
    readiness.assertRoute(route),
    (e: any) => e.reason === "login_required",
  );
  mode = "ready";
  await assert.rejects(readiness.assertRoute(route));
  assert.equal(calls, 1);
  now = 2001;
  await readiness.assertRoute(route);
  assert.equal(calls, 2);
  mode = "error";
  now += 300_001;
  const report = await readiness.report({ public: route });
  assert.equal(report.ready, false);
  assert.ok(!JSON.stringify(report).includes("PRIVATE"));
});
test("catalog checks reject absent models, unsupported media and invalid effort before inference", async () => {
  const readiness = new ReadinessService({
    versions,
    probes: {
      "codex-client": async () => ({
        models: [
          {
            id: "text",
            inputModalities: ["text"],
            reasoningEfforts: [null, { reasoningEffort: "low" }],
          },
        ],
      }),
    },
  });
  await assert.rejects(
    readiness.assertRoute(route),
    (e: any) => e.reason === "model_missing_from_catalog",
  );
  await assert.rejects(
    readiness.assertRoute({ ...route, model: "text" }, { images: true }),
    (e: any) => e.reason === "catalog_image_unsupported",
  );
  await assert.rejects(
    readiness.assertRoute({ ...route, model: "text" }, { effort: "ultra" }),
    (e: any) => e.reason === "catalog_effort_unsupported",
  );
  await readiness.assertRoute({ ...route, model: "text" }, { effort: "low" });
});
test("client version drift is visible without treating a version number as a broken connection", async () => {
  const readiness = new ReadinessService({
    versions: async () => ({ ...verifiedClients, codex: "new-version" }),
    probes: { "codex-client": async () => ({ models: catalog }) },
  });
  const report = await readiness.report({ public: route });
  assert.equal(report.ready, true);
  assert.deepEqual(report.warnings, []);
  assert.equal(report.versions.codex, "new-version");
  assert.equal(report.inferencePerformed, false);
  await readiness.assertRoute(route);
});
test("preflight failure leaves tool results pending and provides a traceable recovery action", async () => {
  let now = 0,
    calls = 0,
    loggedIn = true;
  const readiness = new ReadinessService({
    now: () => now,
    versions,
    probes: {
      "codex-client": async () => ({
        models: catalog,
        loginRequired: !loggedIn,
      }),
    },
  });
  const key = "owned-readiness-key-".repeat(2),
    admin = "owned-readiness-admin-".repeat(2);
  const tool = {
    type: "function",
    function: {
      name: "lookup",
      parameters: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
    },
  };
  const server = createGateway(
    { port: 18870, experimentalToolProtocol: true, aliases: { public: route } },
    key,
    {
      readiness,
      adminKey: admin,
      verification: Promise.resolve({ status: "verified" }),
      adapters: {
        "codex-client": {
          async complete(_m: any, m: any[]) {
            calls++;
            const control = m.at(-1).content;
            const tag = control.match(
              calls === 1
                ? /<gateway_result_[a-f0-9]+>/
                : /<gateway_text_[a-f0-9]+>/,
            )[0];
            return {
              content:
                tag +
                (calls === 1
                  ? JSON.stringify({
                      calls: [{ name: "lookup", arguments: {} }],
                    })
                  : "DONE") +
                tag.replace("<", "</"),
            };
          },
        },
      },
    },
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  try {
    const send = async (messages: any[]) =>
      fetch(base + "/v1/chat/completions", {
        method: "POST",
        headers: {
          authorization: "Bearer " + key,
          "content-type": "application/json",
        },
        body: JSON.stringify({ model: "public", messages, tools: [tool] }),
      });
    const messages: any[] = [{ role: "user", content: "owned" }];
    const first = await (await send(messages)).json();
    const assistant = first.choices[0].message;
    messages.push(assistant, {
      role: "tool",
      tool_call_id: assistant.tool_calls[0].id,
      content: "owned-result",
    });
    loggedIn = false;
    now = 300_001;
    const failed = await send(messages);
    const error = await failed.json();
    assert.equal(failed.status, 422);
    assert.equal(error.error.recovery.action, "sign_in");
    assert.equal(failed.headers.get("x-cortex-request-id"), error.request_id);
    assert.equal(calls, 1);
    loggedIn = true;
    now += 2001;
    assert.equal((await send(messages)).status, 200);
    assert.equal(calls, 2);
    assert.equal((await send(messages)).status, 409);
    assert.equal(calls, 2);
    assert.equal((await fetch(base + "/admin/api/readiness")).status, 401);
    const inspected = await (
      await fetch(base + "/admin/api/readiness", {
        headers: { authorization: "Bearer " + admin },
      })
    ).json();
    assert.equal(inspected.inferencePerformed, false);
    assert.equal(inspected.ready, true);
    assert.equal(calls, 2);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
test("release verification detects changed code and excludes secrets and mutable routes", async () => {
  const root = await mkdtemp(join(tmpdir(), "aether-release-"));
  try {
    for (const dir of [
      "apps",
      "packages",
      "scripts",
      "tests",
      "integrations",
      "docs",
    ])
      await mkdir(join(root, dir));
    for (const file of ["package.json", "package-lock.json", "tsconfig.json"])
      await writeFile(join(root, file), "{}");
    await writeFile(join(root, "apps/main.ts"), "export const version=1;");
    await writeFile(join(root, ".env"), "PRIVATE_KEY");
    await writeFile(join(root, "config.local.json"), "PRIVATE_ROUTES");
    const current = await codeFingerprint(root);
    assert.ok(!JSON.stringify(current).includes("PRIVATE"));
    assert.ok(!Object.hasOwn(current.files, ".env"));
    assert.ok(!Object.hasOwn(current.files, "config.local.json"));
    const path = join(root, "release.json");
    await writeFile(
      path,
      JSON.stringify({ ...current, passed: true, profile: "full", checks: [] }),
    );
    assert.equal((await releaseVerification(root, path)).status, "verified");
    await writeFile(join(root, "docs/notes.md"), "changed docs");
    assert.equal((await releaseVerification(root, path)).status, "verified");
    await writeFile(join(root, "apps/main.ts"), "export const version=2;");
    assert.equal(
      (await releaseVerification(root, path)).status,
      "changed_or_incomplete",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("recovery advice never recommends replay after exposed or uncertain output", async () => {
  const { failureAdvice } = await import("../packages/core/failure-advice.ts");
  assert.equal(
    failureAdvice("invalid_tool_response", undefined, {
      backendCompleted: true,
      clientContentExposed: false,
    }).action,
    "retry_same_results",
  );
  for (const context of [
    undefined,
    { backendCompleted: false, clientContentExposed: false },
    { backendCompleted: true, clientContentExposed: true },
  ])
    assert.equal(
      failureAdvice("invalid_tool_response", undefined, context).action,
      "new_message",
    );
  assert.equal(failureAdvice("upstream_timeout").action, "new_message");
});

test("unsupported Google image detail is rejected before consuming continuation results", async () => {
  let calls = 0;
  const key = "owned-image-detail-key-".repeat(2);
  const tool = {
    type: "function",
    function: {
      name: "lookup",
      parameters: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
    },
  };
  const server = createGateway(
    {
      port: 18870,
      experimentalToolProtocol: true,
      aliases: { public: { ...route, adapter: "antigravity-client" } },
    },
    key,
    {
      adapters: {
        "antigravity-client": {
          async complete(_m: any, m: any[]) {
            calls++;
            const control = m.at(-1).content;
            const tag = control.match(
              calls === 1
                ? /<gateway_result_[a-f0-9]+>/
                : /<gateway_text_[a-f0-9]+>/,
            )[0];
            return {
              content:
                tag +
                (calls === 1
                  ? JSON.stringify({
                      calls: [{ name: "lookup", arguments: {} }],
                    })
                  : "IMAGE_RESULT_ACCEPTED") +
                tag.replace("<", "</"),
            };
          },
        },
      },
    },
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const send = async (messages: any[]) =>
    fetch(
      `http://127.0.0.1:${(server.address() as any).port}/v1/chat/completions`,
      {
        method: "POST",
        headers: {
          authorization: "Bearer " + key,
          "content-type": "application/json",
        },
        body: JSON.stringify({ model: "public", messages, tools: [tool] }),
      },
    );
  try {
    const user = { role: "user", content: "owned" };
    const first = await (await send([user])).json();
    const assistant = first.choices[0].message;
    const image = {
      type: "image_url",
      image_url: {
        url:
          "data:image/png;base64," +
          Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString("base64"),
        detail: "original",
      },
    };
    const messages = [
      user,
      assistant,
      {
        role: "tool",
        tool_call_id: assistant.tool_calls[0].id,
        content: [{ type: "text", text: "owned-result" }, image],
      },
    ];
    const rejected = await send(messages);
    assert.equal(rejected.status, 400);
    assert.equal(
      (await rejected.json()).error.reason,
      "image_detail_unsupported",
    );
    assert.equal(calls, 1);
    image.image_url.detail = "auto";
    assert.equal((await send(messages)).status, 200);
    assert.equal(calls, 2);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("changed catalog pagination cannot trap a compatibility probe in a loop", async () => {
  const { readCodexModels } =
    await import("../packages/backend-adapters/codex.ts");
  let requests = 0;
  const rpc: any = {
    request: async () => {
      requests++;
      return { data: [], nextCursor: "repeated" };
    },
  };
  await assert.rejects(
    readCodexModels(rpc),
    (e: any) => e.reason === "catalog_pagination_loop",
  );
  assert.equal(requests, 2);
  await assert.rejects(
    readCodexModels({ request: async () => ({ data: "changed" }) } as any),
    (e: any) => e.reason === "catalog_shape_changed",
  );
});

test("WorkBuddy dormant runtime stays blocked before inference, gives actionable advice, and recovers after activation", async () => {
  const { BackendError } =
    await import("../packages/backend-adapters/error.ts");
  const { failureAdvice } = await import("../packages/core/failure-advice.ts");
  let now = 0,
    active = false,
    probes = 0;
  const wb = { ...route, adapter: "workbuddy-client" };
  const readiness = new ReadinessService({
    now: () => now,
    versions,
    probes: {
      "workbuddy-client": async () => {
        probes++;
        if (!active)
          throw new BackendError(
            "workbuddy_runtime_dormant",
            "PRIVATE",
            "workbuddy_runtime_dormant",
          );
        return { models: catalog };
      },
    },
  });
  await assert.rejects(
    readiness.assertRoute(wb),
    (e: any) =>
      e.code === "backend_not_ready" &&
      e.reason === "workbuddy_runtime_dormant" &&
      e.message.includes("尚未就绪") &&
      !e.message.includes("PRIVATE"),
  );
  const report = await readiness.report({ wb });
  assert.equal(report.backends[0].ready, false);
  assert.equal(report.backends[0].code, "workbuddy_runtime_dormant");
  assert.equal(
    failureAdvice("backend_not_ready", "workbuddy_runtime_dormant")?.action,
    "check_workbuddy_initialization",
  );
  active = true;
  now = 2001;
  await readiness.assertRoute(wb);
  assert.equal(probes, 2);
});

test("release fingerprint supports absent legacy integrations and detects newly restored code", async () => {
  const root = await mkdtemp(join(tmpdir(), "cortex-release-optional-"));
  try {
    for (const d of ["apps", "packages", "scripts", "tests"])
      await mkdir(join(root, d));
    for (const f of ["package.json", "package-lock.json", "tsconfig.json"])
      await writeFile(join(root, f), "{}");
    const absent = await codeFingerprint(root);
    await mkdir(join(root, "integrations"));
    const restored = await codeFingerprint(root);
    assert.notEqual(absent.fingerprint, restored.fingerprint);
    await writeFile(
      join(root, "integrations/plugin.js"),
      "export const value=1",
    );
    const added = await codeFingerprint(root);
    assert.notEqual(added.fingerprint, restored.fingerprint);
    await rm(join(root, "apps"), { recursive: true });
    await assert.rejects(codeFingerprint(root), /ENOENT/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("WorkBuddy startup reports carry a diagnostic stage instead of the process output", async () => {
  const service = new ReadinessService({
    versions,
    probes: {
      "workbuddy-client": async () => {
        throw new BackendError(
          "workbuddy_initialization_failed",
          "PRIVATE",
          "workbuddy_init_wait_ready",
        );
      },
    },
  });
  const report = await service.report({
    wb: { ...route, adapter: "workbuddy-client" },
  });
  assert.equal(report.mappings[0].code, "workbuddy_init_wait_ready");
  assert.equal(report.ready, false);
  assert.ok(!JSON.stringify(report).includes("PRIVATE"));
});
