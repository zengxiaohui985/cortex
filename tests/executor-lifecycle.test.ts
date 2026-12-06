import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { getEventListeners, once } from "node:events";
import { existsSync } from "node:fs";
import { CodexAdapter, CodexRpc } from "../packages/backend-adapters/codex.ts";
import { BackendError } from "../packages/backend-adapters/error.ts";

// These fixtures only spawn the current Node executable. No installed model,
// shell, account, network service, or unrelated process is used.
async function ownedSleeper(
  onTerm = "process.exit(0)",
  timeouts = { terminateGraceMs: 40, killWaitMs: 500 },
) {
  const child = spawn(
    process.execPath,
    [
      "-e",
      `process.on("SIGTERM", () => { ${onTerm} });
       setInterval(() => {}, 1000);
       process.stdout.write(JSON.stringify({ method: "fixture/ready" }) + "\\n");`,
    ],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  const ready = once(child.stdout, "data");
  const rpc = new CodexRpc((() => child) as any, timeouts);
  await ready;
  return { child, rpc };
}

function completeFixture(rpc: CodexRpc, onCwd: (cwd: string) => void) {
  rpc.initialize = async () => {};
  rpc.request = async (method: string, params: any) => {
    if (method === "thread/start") {
      onCwd(params.cwd);
      return { thread: { id: "owned" }, model: "fixture" };
    }
    if (method === "turn/start")
      queueMicrotask(() => {
        rpc.onEvent({
          method: "item/agentMessage/delta",
          params: { threadId: "owned", delta: "fixture" },
        });
        rpc.onEvent({
          method: "turn/completed",
          params: { threadId: "owned", turn: { status: "completed" } },
        });
      });
    return {};
  };
}

test("Codex completion waits for its owned child to exit before removing its cwd", async (t) => {
  const { child, rpc } = await ownedSleeper(
    "setTimeout(() => process.exit(0), 70)",
    { terminateGraceMs: 300, killWaitMs: 500 },
  );
  t.after(() => child.kill("SIGKILL"));
  let cwd = "";
  let cwdPresentAtExit = false;
  child.once("exit", () => {
    cwdPresentAtExit = existsSync(cwd);
  });
  completeFixture(rpc, (value) => {
    cwd = value;
  });
  const result = await new CodexAdapter(() => rpc).complete("fixture", [
    { role: "user", content: "owned fixture" },
  ]);
  assert.equal(result.content, "fixture");
  assert.equal(child.exitCode, 0);
  assert.equal(cwdPresentAtExit, true);
  assert.equal(existsSync(cwd), false);
  assert.equal(child.stdout.destroyed, true);
  assert.equal(child.stderr.destroyed, true);
  assert.equal(child.listenerCount("exit"), 0);
  assert.equal(child.stdout.listenerCount("data"), 0);
});

test("repeated close preserves the first cause, cancels pending RPCs and escalates only once", async (t) => {
  const { child, rpc } = await ownedSleeper("");
  t.after(() => child.kill("SIGKILL"));
  const originalKill = child.kill.bind(child);
  const signals: (NodeJS.Signals | number | undefined)[] = [];
  child.kill = (signal) => {
    signals.push(signal);
    return originalKill(signal);
  };
  const reason = new BackendError("cancelled", "Owned cancellation");
  const pending = rpc.request("fixture/pending", {}, 10_000);
  const rejected = assert.rejects(pending, (error: any) => error === reason);
  rpc.close(reason);
  rpc.close(new Error("must not replace the first cause"));
  const shutdown = rpc.shutdown();
  assert.equal(shutdown, rpc.shutdown(new Error("also ignored")));
  await Promise.all([rejected, shutdown]);
  assert.equal(rpc.closeReason, reason);
  assert.equal(rpc.pending.size, 0);
  assert.deepEqual(signals, ["SIGTERM", "SIGKILL"]);
  assert.equal(child.signalCode, "SIGKILL");
  assert.equal(child.listenerCount("exit"), 0);
  assert.equal(child.listenerCount("error"), 0);
});

test("adapter cancellation waits for exit and removes its abort listener", async (t) => {
  const { child, rpc } = await ownedSleeper("");
  t.after(() => child.kill("SIGKILL"));
  const controller = new AbortController();
  const reason = new BackendError("cancelled", "Owned request cancellation");
  let cwd = "";
  let resolveStarted: () => void = () => {};
  const started = new Promise<void>((resolve) => {
    resolveStarted = resolve;
  });
  rpc.initialize = async () => {};
  rpc.request = async (method: string, params: any) => {
    if (method === "thread/start") {
      cwd = params.cwd;
      return { thread: { id: "owned" }, model: "fixture" };
    }
    if (method === "turn/start") resolveStarted();
    return {};
  };
  const result = new CodexAdapter(() => rpc).complete(
    "fixture",
    [{ role: "user", content: "owned fixture" }],
    controller.signal,
  );
  const rejected = assert.rejects(result, (error: any) => error === reason);
  await started;
  assert.equal(existsSync(cwd), true);
  controller.abort(reason);
  await rejected;
  assert.equal(child.signalCode, "SIGKILL");
  assert.equal(existsSync(cwd), false);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  assert.equal(rpc.closeReason, reason);
});

test("an unconfirmed termination fails bounded cleanup and retains a real exit promise", async (t) => {
  const { child, rpc } = await ownedSleeper("", {
    terminateGraceMs: 20,
    killWaitMs: 40,
  });
  const originalKill = child.kill.bind(child);
  t.after(() => originalKill("SIGKILL"));
  const signals: (NodeJS.Signals | number | undefined)[] = [];
  // A signal send result alone is never evidence that the owned child exited.
  child.kill = (signal) => {
    signals.push(signal);
    return false;
  };
  const reason = new BackendError("cancelled", "Owned cancellation");
  let cleanupFailure: BackendError | undefined;
  await assert.rejects(rpc.shutdown(reason), (error: any) => {
    cleanupFailure = error;
    return (
      error.code === "codex_cleanup_failed" &&
      error.reason === "codex_cleanup_timeout" &&
      error.retryable === false &&
      error.cleanupPending instanceof Promise
    );
  });
  assert.equal(rpc.closeReason, reason);
  assert.deepEqual(signals, ["SIGTERM", "SIGKILL"]);
  assert.equal(child.exitCode, null);
  assert.equal(child.signalCode, null);
  let confirmed = false;
  void cleanupFailure!.cleanupPending!.then(() => {
    confirmed = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(confirmed, false);
  originalKill("SIGKILL");
  await cleanupFailure!.cleanupPending;
  assert.equal(confirmed, true);
  assert.equal(child.signalCode, "SIGKILL");
  assert.equal(child.listenerCount("exit"), 0);
  await assert.rejects(
    rpc.shutdown(),
    (error: any) => error === cleanupFailure,
  );
});

test("a failed model turn cannot hide cleanup failure or remove a live child's cwd", async (t) => {
  const { child, rpc } = await ownedSleeper("", {
    terminateGraceMs: 20,
    killWaitMs: 40,
  });
  const originalKill = child.kill.bind(child);
  t.after(() => originalKill("SIGKILL"));
  child.kill = () => false;
  let cwd = "";
  completeFixture(rpc, (value) => {
    cwd = value;
  });
  const originalRequest = rpc.request.bind(rpc);
  rpc.request = async (method: string, params: any) => {
    if (method === "turn/start")
      throw new BackendError("codex_request_rejected", "Owned failed turn");
    return originalRequest(method, params);
  };
  let cleanupFailure: BackendError | undefined;
  await assert.rejects(
    new CodexAdapter(() => rpc).complete("fixture", [
      { role: "user", content: "owned fixture" },
    ]),
    (error: any) => {
      cleanupFailure = error;
      return error.code === "codex_cleanup_failed";
    },
  );
  assert.equal(existsSync(cwd), true);
  originalKill("SIGKILL");
  await cleanupFailure!.cleanupPending;
  // The delayed cwd removal starts after the verified exit promise settles.
  for (let attempt = 0; attempt < 50 && existsSync(cwd); attempt++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(existsSync(cwd), false);
});

test("a failed spawn is already safe to release and does not wait for a nonexistent exit", async () => {
  const rpc = new CodexRpc(
    ((_command: string, _args: string[], options: any) =>
      spawn(process.execPath + ".owned-nonexistent", [], options)) as any,
    { terminateGraceMs: 20, killWaitMs: 40 },
  );
  await assert.rejects(rpc.request("initialize", {}), {
    code: "codex_unavailable",
  });
  await rpc.shutdown();
  assert.equal(rpc.closeReason instanceof BackendError, true);
  assert.equal((rpc.closeReason as BackendError).code, "codex_unavailable");
  assert.equal(rpc.pending.size, 0);
});
