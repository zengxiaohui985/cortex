import { spawn, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join, delimiter, dirname, isAbsolute } from "node:path";
import { createInterface } from "node:readline";
import { randomBytes } from "node:crypto";

const win = process.platform === "win32",
  log = (o) => console.log(JSON.stringify(o));
const dirs = [
  ...(process.env.PATH ?? "")
    .split(delimiter)
    .map((d) => d.replace(/^"|"$/g, "")),
  ...(win && process.env.APPDATA ? [join(process.env.APPDATA, "npm")] : []),
  join(homedir(), ".bun", "bin"),
].filter(isAbsolute);
const find = (name) =>
  dirs
    .flatMap((dir) =>
      (win ? [".exe", ".cmd"] : [""]).map((ext) => join(dir, name + ext)),
    )
    .find((p) => existsSync(p));
const pcl = find("pcl"),
  codex = find("codex");
const target = process.argv[2] || "--catalog",
  reuse = process.argv.includes("--reuse");
const provider = "phanthy_launcher";
let stage = "discovery",
  child,
  cwd,
  closed = false,
  seq = 0,
  threadId,
  current,
  failure;
const pending = new Map();
function fail(code) {
  const error = new Error(code);
  error.safeCode = code;
  return error;
}
function classify(err) {
  const s = JSON.stringify(err) || "";
  if (/402|免费用户不支持使用|付费套餐/i.test(s))
    return "plan_or_payment_required";
  if (/403|forbidden/i.test(s)) return "access_denied";
  if (/401|unauthorized/i.test(s)) return "login_required";
  if (/429|rate.limit/i.test(s)) return "rate_limited";
  return "rpc_error";
}
function stop(error) {
  failure ??= error;
  for (const r of pending.values()) r.reject(error);
  pending.clear();
  current?.reject(error);
}
function send(msg) {
  child.stdin.write(JSON.stringify(msg) + "\n");
}
function rpc(method, params) {
  if (failure) throw failure;
  const id = ++seq;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(fail("rpc_timeout"));
    }, 30000);
    pending.set(id, {
      resolve: (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      reject: (e) => {
        clearTimeout(timer);
        reject(e);
      },
    });
    send({ id, method, params });
  });
}
function handle(line) {
  let m;
  try {
    m = JSON.parse(line);
  } catch {
    return;
  }
  if (!m || closed) return;
  if (m.id != null) {
    if (m.method) {
      send({ id: m.id, error: { code: -32601, message: "Unsupported" } });
      stop(fail("agent_request_blocked"));
      return;
    }
    const r = pending.get(m.id);
    if (!r) return;
    pending.delete(m.id);
    if (m.error) r.reject(fail(classify(m.error)));
    else r.resolve(m.result);
    return;
  }
  const p = m.params || {},
    t = current;
  if (!t || p.threadId !== threadId) return;
  if (m.method === "model/rerouted") return stop(fail("model_rerouted"));
  if (
    m.method === "error" &&
    (!p.willRetry || classify(p.error) !== "rpc_error")
  )
    return stop(fail(classify(p.error)));
  if (
    m.method === "item/started" &&
    /commandExecution|fileChange|ToolCall|webSearch|imageGeneration/i.test(
      p.item?.type || "",
    )
  )
    return stop(fail("tool_blocked"));
  if (m.method === "item/agentMessage/delta" && p.delta) {
    t.first ??= Date.now();
    t.chunks++;
    t.text += p.delta;
  }
  if (m.method === "item/completed" && p.item?.type === "agentMessage")
    t.final = p.item.text;
  if (m.method === "thread/tokenUsage/updated") {
    const u = p.tokenUsage?.last;
    if (u)
      t.usage = {
        input: u.inputTokens ?? null,
        output: u.outputTokens ?? null,
        cached: u.cachedInputTokens ?? null,
      };
  }
  if (m.method === "turn/completed") {
    if (p.turn?.status !== "completed") t.reject(fail(classify(p.turn?.error)));
    else t.resolve(p.turn.id);
  }
}
async function turn(prompt, expected, n) {
  stage = "turn_" + n;
  const started = Date.now();
  let timer;
  const done = new Promise((resolve, reject) => {
    current = { resolve, reject, text: "", chunks: 0 };
    timer = setTimeout(() => reject(fail("turn_timeout")), 90000);
  });
  try {
    const [ack, id] = await Promise.all([
      rpc("turn/start", {
        threadId,
        input: [{ type: "text", text: prompt, text_elements: [] }],
      }),
      done,
    ]);
    if (!id || ack?.turn?.id !== id) throw fail("turn_mismatch");
    const t = current,
      ok = (t.final ?? t.text).trim() === expected;
    log({
      stage: "reply",
      turn: n,
      model: target,
      ok,
      chunks: t.chunks,
      firstMs: t.first ? t.first - started : null,
      totalMs: Date.now() - started,
      usage: t.usage ?? null,
    });
    if (!ok) throw fail("unexpected_reply");
  } finally {
    clearTimeout(timer);
    current = undefined;
  }
}
process.once("SIGINT", () => stop(fail("cancelled")));
try {
  log({
    platform: process.platform,
    node: process.version,
    pcl: !!pcl,
    codex: !!codex,
  });
  if (!pcl || !codex) throw fail("missing_cli");
  if (target !== "--catalog" && !/^[a-zA-Z0-9_.-]{1,100}$/.test(target))
    throw fail("invalid_model");
  const args = [
    "codex",
    "app-server",
    "--stdio",
    ...[
      "features.shell_tool=false",
      "features.multi_agent=false",
      "features.apps=false",
      "features.browser_use=false",
      "features.image_generation=false",
      "mcp_servers={}",
      "plugins={}",
    ].flatMap((c) => ["-c", c]),
  ];
  let exe = pcl;
  if (win && /\.cmd$/i.test(pcl)) {
    const entry = join(
      dirname(pcl),
      "node_modules",
      "phanthy-code-launcher",
      "dist",
      "cli.js",
    );
    if (!existsSync(entry)) throw fail("npm_entry_missing");
    exe = process.execPath;
    args.unshift(entry);
  }
  cwd = mkdtempSync(join(tmpdir(), "cortex-pcl-codex-"));
  stage = "initialize";
  child = spawn(exe, args, {
    cwd,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    detached: !win,
  });
  child.stderr.resume();
  child.on("error", () => stop(fail("spawn_failed")));
  child.stdin.on("error", () => stop(fail("pipe_closed")));
  child.on("exit", () => {
    if (!closed) stop(fail("launcher_exited"));
  });
  createInterface({ input: child.stdout }).on("line", handle);
  await rpc("initialize", {
    clientInfo: { name: "cortex", version: "0.5.44" },
    capabilities: { experimentalApi: true },
  });
  send({ method: "initialized" });
  stage = "catalog";
  const ids = new Set();
  let cursor;
  for (let i = 0; i < 10; i++) {
    const page = await rpc("model/list", {
      limit: 100,
      includeHidden: false,
      cursor,
    });
    for (const item of page.data || [])
      if (typeof item.model === "string") ids.add(item.model);
    cursor = page.nextCursor;
    if (!cursor) break;
  }
  log({
    stage,
    count: ids.size,
    models: [...ids].filter((id) => /^[\w.-]{1,100}$/.test(id)),
  });
  const model =
    target === "--catalog" ? (ids.has("Phai-A1") ? "Phai-A1" : null) : target;
  if (!model || !ids.has(model)) throw fail("model_missing");
  stage = "thread";
  const info = await rpc("thread/start", {
    model,
    cwd,
    ephemeral: true,
    approvalPolicy: "never",
    sandbox: "read-only",
    allowProviderModelFallback: false,
    dynamicTools: [],
    environments: [],
    baseInstructions:
      "Answer only the prompt. Never use tools, files or commands.",
  });
  threadId = info.thread?.id;
  const actual = info.modelProvider ?? info.thread?.modelProvider;
  log({
    stage,
    provider: actual === provider ? provider : "unconfirmed",
    modelConfirmed: info.model === model,
  });
  if (!threadId || actual !== provider || info.model !== model)
    throw fail("provider_or_model_unconfirmed");
  if (target !== "--catalog") {
    const word = randomBytes(4).toString("hex");
    await turn(
      (reuse
        ? "Remember the test word " + word + " for my next message. "
        : "") + "Reply with exactly OK.",
      "OK",
      1,
    );
    if (reuse)
      await turn(
        "Reply with just the test word from my previous message.",
        word,
        2,
      );
  }
  log({
    stage: "done",
    ok: true,
    turns: target === "--catalog" ? 0 : reuse ? 2 : 1,
  });
} catch (e) {
  log({ stage, ok: false, code: e.safeCode || "check_failed" });
  process.exitCode = 1;
} finally {
  closed = true;
  if (child?.pid && child.exitCode === null && child.signalCode === null) {
    try {
      if (win)
        execFileSync(
          join(
            process.env.SystemRoot || "C:\\Windows",
            "System32",
            "taskkill.exe",
          ),
          ["/PID", String(child.pid), "/T", "/F"],
          { timeout: 5000, windowsHide: true, stdio: "ignore" },
        );
      else process.kill(-child.pid, "SIGTERM");
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {}
    }
  }
  child?.stdin?.destroy();
  child?.stdout?.destroy();
  child?.stderr?.destroy();
  if (cwd)
    try {
      rmSync(cwd, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 150,
      });
    } catch {
      log({ cleanup: "temporary_directory_busy" });
    }
}
