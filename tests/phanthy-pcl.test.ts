import assert from "node:assert/strict";
import { test } from "node:test";
import { ConfigStore } from "../packages/core/config.ts";
import { pclPaths } from "../packages/core/phanthy-codeo.ts";
import { isFailoverEligibleError } from "../packages/core/routing-pool.ts";
import { BackendError } from "../packages/backend-adapters/error.ts";
import { ReadinessService } from "../packages/core/readiness.ts";
import {
  PhanthyAcpAdapter,
  classifyPhanthyRpcError,
  phanthyAcpCatalog,
  phanthySpawnSpec,
} from "../packages/backend-adapters/phanthy-acp.ts";

const wire = "phanthy_launcher_openai/Phano-6.2s";
const model = "phanthy/Phano-6.2s";
const messages = [{ role: "user", content: "OK" }];
function catalog(...ids: string[]) {
  return {
    sessionId: "s",
    configOptions: [
      { id: "model", options: [{ options: ids.map((value) => ({ value })) }] },
    ],
  };
}

test("PCL recognizes user npm shims on Windows and ignores relative PATH entries", () => {
  const dir = "C:\\Users\\test\\AppData\\Roaming";
  const paths = pclPaths(
    { APPDATA: dir, USERPROFILE: "C:\\Users\\test", Path: ".;bin" },
    "win32",
    (p) => String(p).startsWith(dir + "\\npm\\") && String(p).endsWith(".cmd"),
  );
  assert.deepEqual(paths, {
    codexPath: dir + "\\npm\\codex.cmd",
    pclPath: dir + "\\npm\\pcl.cmd",
    openCodePath: dir + "\\npm\\opencode.cmd",
  });
});

test("PCL allows only launcher's models, rejects ambiguous names and preserves alias IDs", () => {
  const rows = phanthyAcpCatalog(
    catalog(
      model,
      "cortex/loop",
      "phanthy_launcher_other/foo",
      "phanthy_launcher_openai/x/y",
      wire,
      "phanthy_launcher_compatible/Phai-A1",
      "phanthy_launcher_anthropic/Phana",
    ),
    "1",
  );
  assert.deepEqual(
    rows.map((r) => r.id),
    [model, "phanthy/Phai-A1", "phanthy/Phana"],
  );
  assert.equal(rows[0].wireId, wire);
  assert.throws(() =>
    phanthyAcpCatalog(
      catalog(wire, "phanthy_launcher_compatible/Phano-6.2s"),
      "1",
    ),
  );
});

test("Only PhanthyWork accepts engine selection", () => {
  const config = (engine: string, id = "phanthy-client") =>
    new ConfigStore({
      port: 18870,
      aliases: {},
      clients: { [id]: { engine } },
    });
  assert.equal(
    config("opencode").value.clients["phanthy-client"].engine,
    "opencode",
  );
  assert.equal(config("codex").value.clients["phanthy-client"].engine, "codex");
  assert.throws(() => config("codeo"));
  assert.throws(() => config("http"));
  assert.throws(() => config("opencode", "codex-client"));
});

test("Plan rejection and HTTP 402 never fail over", () => {
  for (const [message, expected] of [
    [
      "Internal error: 免费用户不支持使用 CLI，请升级到付费套餐后重试。",
      "phanthy_plan_required",
    ],
    ["upstream HTTP 402", "phanthy_payment_required"],
  ]) {
    const info = classifyPhanthyRpcError("session/prompt", { message });
    assert.equal(info.code, expected);
    const error = new BackendError(info.code, info.message, info.reason);
    assert.equal(error.retryable, false);
    assert.equal(isFailoverEligibleError(error).eligible, false);
  }
});

test("PCL requires a matching confirmed selection before prompt", async () => {
  for (const value of [undefined, "cortex/loop", wire]) {
    let prompts = 0;
    const adapter = new PhanthyAcpAdapter(
      async () =>
        ({
          engine: "opencode",
          cwd: "/tmp",
          stop: async () => {},
          request: async (
            method: string,
            params: any,
            _: unknown,
            update: any,
          ) => {
            if (method === "session/new") return catalog(wire, model);
            if (method === "session/set_config_option") {
              assert.equal(params.value, wire);
              return { configOptions: [{ id: "model", currentValue: value }] };
            }
            prompts++;
            update({
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "OK" },
            });
            return { stopReason: "end_turn" };
          },
        }) as any,
    );
    const result = adapter.complete(model, messages);
    if (value === wire) assert.equal((await result).content, "OK");
    else await assert.rejects(result, { code: "model_mismatch" });
    assert.equal(prompts, value === wire ? 1 : 0);
  }
});

test("Stale catalog probe cannot overwrite selected engine", async () => {
  let finish!: (v: any) => void;
  let count = 0;
  const readiness = new ReadinessService({
    phanthyProbe: async () => {
      if (++count === 1)
        return new Promise<any>((r) => {
          finish = r;
        });
      return { models: [{ id: model }] };
    },
  });
  const route = { adapter: "phanthy-client", model };
  const old = readiness.assertRoute({ ...route, model: "old" });
  await Promise.resolve();
  readiness.invalidate(route.adapter);
  await readiness.assertRoute(route);
  finish({ models: [{ id: "old" }] });
  await old;
  await readiness.assertRoute(route);
  assert.equal(count, 2);
});

test("Retiring an engine lets the active turn complete and stops its process", async () => {
  let stopped = 0;
  let resume!: () => void;
  let ready!: () => void;
  const waiting = new Promise<void>((r) => {
    ready = r;
  });
  const adapter = new PhanthyAcpAdapter(
    async () =>
      ({
        engine: "opencode",
        cwd: "/tmp",
        stop: async () => {
          stopped++;
        },
        request: async (
          method: string,
          params: any,
          _: unknown,
          update: any,
        ) => {
          if (method === "session/new") return catalog(wire);
          if (method === "session/set_config_option")
            return {
              configOptions: [{ id: "model", currentValue: params.value }],
            };
          await new Promise<void>((r) => {
            resume = r;
            ready();
          });
          update({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "OK" },
          });
          return { stopReason: "end_turn" };
        },
      }) as any,
    { reuseSessions: true },
  );
  const active = adapter.complete(model, messages);
  await waiting;
  adapter.retire();
  assert.equal(stopped, 0);
  await assert.rejects(adapter.complete(model, messages), {
    code: "phanthy_unavailable",
  });
  resume();
  assert.equal((await active).content, "OK");
  assert.equal(stopped, 1);
});

test("Windows npm PCL runs through Node even with spaces in the profile path", () => {
  const root = "C:\\Users\\Test User\\AppData\\Roaming\\npm";
  const entry = root + "\\node_modules\\phanthy-code-launcher\\dist\\cli.js";
  const spec = phanthySpawnSpec(
    root + "\\pcl.cmd",
    "opencode",
    "win32",
    (file) => file === entry,
  );
  assert.deepEqual(spec, {
    exe: process.execPath,
    raw: false,
    args: [entry, "opencode", "acp", "--pure"],
  });
});

test("Windows standalone PCL and non-npm shims use fixed ACP arguments", () => {
  const exe = "C:\\Program Files\\PCL\\pcl.exe";
  const cmd = "C:\\Program Files\\PCL\\pcl.cmd";
  assert.deepEqual(phanthySpawnSpec(exe, "opencode", "win32"), {
    exe,
    raw: false,
    args: ["opencode", "acp", "--pure"],
  });
  const shim = phanthySpawnSpec(cmd, "opencode", "win32", () => false);
  assert.equal(shim.raw, true);
  assert.deepEqual(shim.args, [
    "/d",
    "/s",
    "/c",
    '""' + cmd + '" opencode acp --pure"',
  ]);
  for (const invalid of [
    "pcl.cmd",
    "C:\\evil&dir\\pcl.cmd",
    "C:\\tools\\other.cmd",
  ])
    assert.throws(() =>
      phanthySpawnSpec(invalid, "opencode", "win32", () => false),
    );
});
