// Plan A persistent isolated Trae bridge supervisor.
// Lives permanently under data/trae-bridge/ (never deleted by cleanup scripts).
// Spawns unmodified official Electron with isolated HOME / user-data-dir / extensions-dir,
// then bridges local loopback HTTP <-> window.vscode.ahaIpc("ai-agent") via CDP.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { getPlatformAdapter } from "@cortex/platform";

const pf = getPlatformAdapter();
const ROOT = process.env.TRAE_BRIDGE_ROOT || path.dirname(fileURLToPath(import.meta.url));
const ELECTRON_BIN = process.env.CORTEX_TRAE_ELECTRON_BIN || pf.apps.trae.findElectronBin();
const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, "config.json"), "utf8"));
const homeDir = path.join(ROOT, "home");
const userDataDir = path.join(ROOT, "user-data");
const extDir = path.join(ROOT, "extensions");
const logsDir = path.join(ROOT, "logs");
fs.mkdirSync(logsDir, { recursive: true, mode: 0o700 });
const logPath = path.join(logsDir, "bridge.log");
const electronOutPath = path.join(logsDir, "electron-stdout.log");
const electronErrPath = path.join(logsDir, "electron-stderr.log");

function log(...args) {
  const line = `[${new Date().toISOString()}] ${args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ")}\n`;
  fs.appendFileSync(logPath, line, { mode: 0o600 });
  process.stdout.write(line);
}

let electronChild = null;
let electronExited = null;
let adoptedElectron = false;
let directElectronPid = false;
let realElectronPid = null;
let windowMode = process.env.TRAE_BRIDGE_WINDOW_MODE === "visible" ? "visible" : "background";
let hideInFlight = false;
let lastLoggedHiddenPid = null;
let hideGuardTimers = [];

function clearHideGuard() {
  for (const t of hideGuardTimers) clearTimeout(t);
  hideGuardTimers = [];
}

function scheduleHideGuard(delays) {
  for (const delay of delays) {
    const t = setTimeout(() => {
      hideGuardTimers = hideGuardTimers.filter((x) => x !== t);
      void enforceHiddenIfBackground();
    }, delay);
    t.unref?.();
    hideGuardTimers.push(t);
  }
}

function isPidAlive(pid) {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function resolveElectronPid() {
  if (realElectronPid && isPidAlive(realElectronPid)) return realElectronPid;
  if (directElectronPid && electronChild?.pid && isPidAlive(electronChild.pid)) {
    realElectronPid = electronChild.pid;
    return realElectronPid;
  }
  const found = await pf.process.findProcessPidByArg(`--user-data-dir=${userDataDir}`);
  if (found) realElectronPid = found;
  return found;
}

async function enforceHiddenIfBackground() {
  if (windowMode !== "background" || hideInFlight || shuttingDown) return;
  hideInFlight = true;
  try {
    const pid = await resolveElectronPid();
    if (pid && windowMode === "background" && !shuttingDown) {
      const ok = await pf.process.setProcessWindowVisibility(pid, "hidden");
      if (ok && lastLoggedHiddenPid !== pid) {
        lastLoggedHiddenPid = pid;
        log(`hid isolated Electron window pid=${pid}`);
      }
    }
  } finally {
    hideInFlight = false;
  }
}

async function probeExistingCdp(timeoutMs = 2000) {
  return new Promise((resolve) => {
    const req = http.get(
      { host: "127.0.0.1", port: cfg.cdpPort, path: "/json/version", timeout: timeoutMs },
      (res) => {
        let body = "";
        res.on("data", (c) => { if (body.length < 8192) body += c.toString("utf8"); });
        res.on("end", () => {
          if (res.statusCode !== 200) return resolve(null);
          try { resolve(JSON.parse(body)); } catch { resolve(null); }
        });
      },
    );
    req.on("timeout", () => { req.destroy(); resolve(null); });
    req.on("error", () => resolve(null));
  });
}

async function startElectron() {
  // Adopt-or-spawn: reuse an already-running isolated bridge Electron on our CDP port.
  const existing = await probeExistingCdp();
  if (existing) {
    adoptedElectron = true;
    directElectronPid = false;
    electronChild = { pid: null, exitCode: null, adopted: true };
    log("adopted existing isolated Electron via CDP port", cfg.cdpPort, existing.Browser || "");
    void enforceHiddenIfBackground();
    return;
  }
  if (!ELECTRON_BIN) {
    log("no Trae Electron binary found; set CORTEX_TRAE_ELECTRON_BIN or install Trae CN");
    shutdownBridge("electron binary missing");
    return;
  }
  const env = {
    ...pf.process.buildIsolatedHomeEnv(process.env, homeDir, { ensureDirs: true }),
    HARNESS_LISTEN_ADDR: `127.0.0.1:${cfg.harnessHttpPort}`,
  };
  delete env.ELECTRON_RUN_AS_NODE;
  const args = [
    `--user-data-dir=${userDataDir}`,
    `--extensions-dir=${extDir}`,
    "--no-sandbox",
    `--remote-debugging-port=${cfg.cdpPort}`,
    `--remote-allow-origins=http://127.0.0.1:${cfg.cdpPort}`,
    "--remote-allow-origins=http://127.0.0.1",
    "--no-first-run",
    "--no-default-browser-check",
    "--use-mock-keychain",
    "--disable-background-timer-throttling",
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
  ];
  const launched = pf.process.spawnGuiApp(ELECTRON_BIN, args, {
    env,
    cwd: homeDir,
    stdoutPath: electronOutPath,
    stderrPath: electronErrPath,
    mode: windowMode,
  });
  electronChild = launched.child;
  directElectronPid = launched.directPid;
  realElectronPid = launched.directPid ? launched.child.pid : null;
  electronExited = new Promise((resolve) => electronChild.once("exit", (code, signal) => resolve({ code, signal })));
  electronChild.once("exit", (code, signal) => {
    log("electron exited", { code, signal });
    if (code && code !== 0) {
      try {
        const stderrText = fs.readFileSync(electronErrPath, "utf8");
        const tail = stderrText.trim().split(/\r?\n/).slice(-20).join("\n");
        if (tail) log("electron stderr tail:\n" + tail);
      } catch {}
    }
    shutdownBridge("electron exited");
  });
  log(`electron spawned mode=${windowMode} directPid=${directElectronPid} pid=${electronChild.pid} bin=${ELECTRON_BIN}`);
  if (windowMode === "background") {
    scheduleHideGuard([500, 1200, 2200, 3500, 5000, 7000, 9500, 12500]);
  }
}

let shuttingDown = false;
function waitAndEscalateKill(pid, graceMs = 4000) {
  if (!pid || !isPidAlive(pid)) return Promise.resolve();
  try { pf.process.killProcessTree(pid, "SIGTERM"); } catch {}
  return new Promise((resolve) => {
    const deadline = Date.now() + graceMs;
    const tick = () => {
      if (!isPidAlive(pid)) return resolve();
      if (Date.now() >= deadline) {
        try { pf.process.killProcessTree(pid, "SIGKILL"); } catch {}
        return resolve();
      }
      setTimeout(tick, 150);
    };
    setTimeout(tick, 150);
  });
}

function shutdownBridge(reason, waitTask = null) {
  if (shuttingDown) return;
  shuttingDown = true;
  clearHideGuard();
  log("shutting down bridge:", reason);
  abortActiveHttpStreams(`bridge shutting down: ${reason}`);
  try { server?.close(); } catch {}
  try { server?.closeAllConnections?.(); } catch {}
  try { cdp?.close(); } catch {}
  if (waitTask) {
    Promise.resolve(waitTask)
      .catch(() => {})
      .finally(() => {
        setTimeout(() => process.exit(0), 80).unref();
      });
    return;
  }
  setTimeout(() => process.exit(0), 150).unref();
}

async function killOwnElectron() {
  // Never kill an adopted instance, and only kill our spawned instance when explicitly requested.
  if (adoptedElectron || process.env.KILL_BRIDGE_ELECTRON_ON_EXIT !== "1") return;
  const pid = await resolveElectronPid();
  if (!pid || !isPidAlive(pid)) return;
  await waitAndEscalateKill(pid, 5000);
}

process.on("SIGTERM", () => { shutdownBridge("SIGTERM", killOwnElectron()); });
process.on("SIGINT", () => { shutdownBridge("SIGINT", killOwnElectron()); });

// ---------------- CDP client ----------------
class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Set();
    this.closed = true;
  }
  connect(timeoutMs = 8000) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      const timer = setTimeout(() => { try { ws.close(); } catch {} ; reject(new Error("cdp ws open timeout")); }, timeoutMs);
      ws.onopen = () => {
        clearTimeout(timer);
        this.closed = false;
        ws.onmessage = (ev) => {
          let msg;
          try { msg = JSON.parse(typeof ev.data === "string" ? ev.data : String(ev.data)); } catch { return; }
          if (msg.id !== undefined) {
            const p = this.pending.get(msg.id);
            if (p) {
              this.pending.delete(msg.id);
              clearTimeout(p.timer);
              if (msg.error) p.reject(new Error(JSON.stringify(msg.error)));
              else p.resolve(msg.result);
            }
          } else if (msg.method) {
            for (const l of this.listeners) l(msg.method, msg.params || {});
          }
        };
        ws.onclose = () => {
          this.closed = true;
          for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new Error("cdp ws closed")); }
          this.pending.clear();
        };
        resolve();
      };
      ws.onerror = (e) => { clearTimeout(timer); reject(new Error("cdp ws error")); };
    });
  }
  onEvent(fn) { this.listeners.add(fn); }
  send(method, params = {}, timeoutMs = 15000) {
    if (this.closed || !this.ws || this.ws.readyState !== 1) return Promise.reject(new Error("cdp ws not open"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`cdp timeout ${method}`)); }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async evaluate(expression, awaitPromise = false, timeoutMs = 15000) {
    const r = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise,
      returnByValue: true,
    }, timeoutMs);
    if (r.exceptionDetails) {
      const txt = r.exceptionDetails.exception?.description || r.exceptionDetails.text || "evaluate exception";
      throw new Error("page eval exception: " + String(txt).slice(0, 500));
    }
    return r.result?.value;
  }
  close() { try { this.ws?.close(); } catch {} this.closed = true; }
}

async function fetchJson(url, timeoutMs = 1500) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    return await res.json();
  } finally { clearTimeout(t); }
}

import { PAGE_BRIDGE_SRC } from "./page-bridge-src.mjs";

let cdp = null;
let cdpConnecting = null;
let pageBridgeReady = false;
let server = null;
const activeHttpStreams = new Map(); // reqId -> http.ServerResponse

function abortActiveHttpStreams(reason) {
  for (const [reqId, streamRes] of Array.from(activeHttpStreams.entries())) {
    activeHttpStreams.delete(reqId);
    try {
      if (!streamRes.writableEnded && !streamRes.destroyed) {
        streamRes.write(
          `event: error\ndata: ${JSON.stringify({ message: reason || "bridge disconnected" })}\n\n`,
        );
        streamRes.end();
      }
    } catch {}
  }
}

function attachCdpEvents(client) {
  client.onEvent((method, params) => {
    if (method === "Runtime.bindingCalled" && params.name === "__traeBridgePush") {
      let ev;
      try { ev = JSON.parse(params.payload); } catch { return; }
      const res = activeHttpStreams.get(ev.reqId);
      if (!res || res.writableEnded || res.destroyed) return;
      if (ev.type === "stream_ready") {
        res.write(`event: stream_ready\ndata: ${JSON.stringify({ streamId: ev.streamId })}\n\n`);
      } else if (ev.type === "data") {
        res.write(`event: data\ndata: ${JSON.stringify(ev.data ?? null)}\n\n`);
      } else if (ev.type === "error") {
        res.write(`event: error\ndata: ${JSON.stringify(ev.error)}\n\n`);
        res.end();
        activeHttpStreams.delete(ev.reqId);
      } else if (ev.type === "end") {
        res.write(`event: end\ndata: {}\n\n`);
        res.end();
        activeHttpStreams.delete(ev.reqId);
      }
    } else if (method === "Inspector.targetCrashed") {
      pageBridgeReady = false;
      abortActiveHttpStreams("Electron target crashed");
    } else if (method === "Page.frameNavigated") {
      if (params.frame && params.frame.parentId) return;
      pageBridgeReady = false;
    }
  });
  const oldOnClose = client.ws?.onclose;
  if (client.ws) {
    client.ws.onclose = async () => {
      oldOnClose?.();
      pageBridgeReady = false;
      abortActiveHttpStreams("CDP connection closed");
      if (adoptedElectron && !shuttingDown) {
        const stillUp = await probeExistingCdp(800);
        if (!stillUp) shutdownBridge("adopted electron closed");
      }
    };
  }
}

async function ensurePageCommandService(c) {
  const hasCmd = await c.evaluate(
    "Boolean(window.__cmdSvc && typeof window.__cmdSvc.executeCommand === 'function')",
    false,
    2500,
  );
  if (hasCmd) return true;
  const group = "cmdsvc_" + Date.now();
  try {
    const proto = await c.send(
      "Runtime.evaluate",
      { expression: "Object.prototype", objectGroup: group },
      3000,
    );
    const objectId = proto?.result?.objectId;
    if (!objectId) return false;
    const q = await c.send(
      "Runtime.queryObjects",
      { prototypeObjectId: objectId, objectGroup: group },
      4000,
    );
    const arrId = q?.objects?.objectId;
    if (!arrId) return false;
    const found = await c.send(
      "Runtime.callFunctionOn",
      {
        objectId: arrId,
        functionDeclaration: `function() {
          for (const x of this) {
            try {
              if (x && typeof x.executeCommand === "function" && ("onDidExecuteCommand" in x || "_onDidExecuteCommand" in x)) {
                window.__cmdSvc = x;
                return true;
              }
            } catch {}
          }
          return Boolean(window.__cmdSvc);
        }`,
        returnByValue: true,
      },
      4000,
    );
    return Boolean(found?.result?.value);
  } catch {
    return false;
  } finally {
    await c.send("Runtime.releaseObjectGroup", { objectGroup: group }).catch(() => {});
  }
}

async function connectCdpSinglePass() {
  if (cdp && !cdp.closed && pageBridgeReady) {
    const st = await cdp.evaluate("Boolean(window.__traeBridge && window.__traeBridge.version === 5 && window.__traeBridge._state && window.__traeBridge._state.connected)", false, 2000).catch(() => false);
    if (st) return cdp;
    pageBridgeReady = false;
  }
  let targets = [];
  try {
    targets = await fetchJson(`http://127.0.0.1:${cfg.cdpPort}/json/list`, 1000);
  } catch {
    return null;
  }
  const pages = (Array.isArray(targets) ? targets : []).filter(
    (t) => t.type === "page" && t.webSocketDebuggerUrl && !String(t.url).startsWith("devtools://"),
  );
  for (const t of pages) {
    const c = new CdpClient(t.webSocketDebuggerUrl);
    try {
      await c.connect(3000);
      await c.send("Runtime.enable");
      const hasAha = await c.evaluate(
        "Boolean(window.vscode && window.vscode.ahaIpc && typeof window.vscode.ahaIpc.connect === 'function')",
        false,
        3000,
      );
      if (!hasAha) { c.close(); continue; }
      const hasCmdSvc = await ensurePageCommandService(c);
      if (!hasCmdSvc) { c.close(); continue; }
      try { await c.send("Runtime.addBinding", { name: "__traeBridgePush" }); } catch {}
      cdp = c;
      attachCdpEvents(c);
      const r = await c.evaluate(PAGE_BRIDGE_SRC, false, 8000);
      if (r === "ok" || r === "already") {
        pageBridgeReady = true;
        log("bridge injected on target", t.url, r);
        if (windowMode === "background") {
          void enforceHiddenIfBackground();
          scheduleHideGuard([1500]);
        }
        return c;
      }
    } catch (e) {
      log("target connect failed", String(e.message || e).slice(0, 200));
    }
    c.close();
  }
  return null;
}

async function ensureCdp() {
  if (cdp && !cdp.closed && pageBridgeReady) {
    const st = await cdp.evaluate("Boolean(window.__traeBridge && window.__traeBridge.version === 5 && window.__traeBridge._state && window.__traeBridge._state.connected)", false, 5000).catch(() => false);
    if (st) return cdp;
    pageBridgeReady = false;
  }
  if (cdpConnecting) return cdpConnecting;
  cdpConnecting = (async () => {
    if (cdp) { cdp.close(); cdp = null; }
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline) {
      if (electronChild && electronChild.exitCode !== null) {
        throw new Error("isolated Electron exited with code " + electronChild.exitCode);
      }
      const connected = await connectCdpSinglePass();
      if (connected) return connected;
      await new Promise((r) => setTimeout(r, 800));
    }
    throw new Error("no suitable CDP page with window.vscode.ahaIpc found");
  })();
  try { return await cdpConnecting; } finally { cdpConnecting = null; }
}

async function getBridgeStatus() {
  try {
    if (cdp && !cdp.closed && pageBridgeReady) {
      return await cdp.evaluate("window.__traeBridge.status()", false, 2000);
    }
    if (cdpConnecting) return { connected: false, connecting: true };
    const fast = await connectCdpSinglePass();
    if (fast) return await fast.evaluate("window.__traeBridge.status()", false, 2000);
    return { connected: false, starting: true };
  } catch (e) {
    return { connected: false, error: String(e.message || e) };
  }
}

async function probeHarnessHttp() {
  return new Promise((resolve) => {
    const req = http.get({ host: "127.0.0.1", port: cfg.harnessHttpPort, path: "/health", timeout: 1200 }, (res) => {
      let body = "";
      res.on("data", (c) => { if (body.length < 500) body += c.toString("utf8"); });
      res.on("end", () => resolve({ listening: true, statusCode: res.statusCode, body }));
    });
    req.on("timeout", () => { req.destroy(); resolve({ listening: false }); });
    req.on("error", () => resolve({ listening: false }));
  });
}

function readBody(req, limit = 16 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) { reject(new Error("body too large")); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")); } catch (e) { reject(e); }
    });
    req.on("error", reject);
  });
}

function sendJson(res, code, obj) {
  const s = JSON.stringify(obj);
  res.writeHead(code, { "content-type": "application/json; charset=utf-8" });
  res.end(s);
}

function isValidBridgeToken(authHeader, expectedToken) {
  const m = /^Bearer\s+(.+)$/.exec(String(authHeader || ""));
  if (!m) return false;
  const actual = Buffer.from(m[1], "utf8");
  const expected = Buffer.from(String(expectedToken || ""), "utf8");
  return expected.length > 0 && actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function isAllowedLoopbackHostHeader(hostHeader) {
  const raw = String(hostHeader || "").trim().toLowerCase();
  if (!raw) return false;
  try {
    const parsed = new URL(`http://${raw}`);
    return ["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname);
  } catch {
    return false;
  }
}

function isAllowedLoopbackOrigin(originHeader) {
  if (!originHeader) return true;
  try {
    const parsed = new URL(String(originHeader));
    return (
      parsed.protocol === "http:" &&
      ["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname)
    );
  } catch {
    return false;
  }
}

server = http.createServer(async (req, res) => {
  const u = new URL(req.url, "http://127.0.0.1");
  try {
    if (!isAllowedLoopbackHostHeader(req.headers.host)) {
      return sendJson(res, 403, { error: "host rejected" });
    }
    if (!isAllowedLoopbackOrigin(req.headers.origin)) {
      return sendJson(res, 403, { error: "origin rejected" });
    }
    const authenticated = isValidBridgeToken(req.headers.authorization, cfg.bridgeToken);
    if (u.pathname === "/health" && req.method === "GET") {
      if (!authenticated) {
        return sendJson(res, 200, {
          ok: true,
          connected: Boolean(cdp && !cdp.closed && pageBridgeReady),
        });
      }
      const bridge = await getBridgeStatus();
      const harnessHttp = await probeHarnessHttp();
      return sendJson(res, 200, {
        ok: true,
        electronPid: realElectronPid ?? (electronChild && electronChild.exitCode === null && !adoptedElectron ? electronChild.pid : null),
        adoptedElectron,
        electronExitCode: electronChild ? electronChild.exitCode : null,
        windowMode,
        bridge,
        harnessHttp,
      });
    }
    if (!authenticated) return sendJson(res, 401, { error: "unauthorized" });

    if (u.pathname === "/window" && req.method === "POST") {
      const body = await readBody(req);
      const action = body.action === "show" ? "show" : "hide";
      windowMode = action === "show" ? "visible" : "background";
      if (action === "show") {
        clearHideGuard();
        lastLoggedHiddenPid = null;
      }
      const pid = await resolveElectronPid();
      const ok = pid
        ? await pf.process.setProcessWindowVisibility(pid, action === "show" ? "visible" : "hidden")
        : false;
      if (action === "hide" && ok && pid) {
        lastLoggedHiddenPid = pid;
      }
      log(`window action=${action} pid=${pid} ok=${ok}`);
      return sendJson(res, 200, { ok, windowMode, pid });
    }

    if (u.pathname === "/shutdown" && req.method === "POST") {
      const body = await readBody(req).catch(() => ({}));
      const killElectron = body.killElectron !== false;
      let killedPid = null;
      let killTask = null;
      if (killElectron) {
        const pid =
          (await resolveElectronPid()) ||
          (await pf.process.findProcessPidByArg(`--user-data-dir=${userDataDir}`));
        if (pid) {
          killedPid = pid;
          killTask = waitAndEscalateKill(pid, 4000);
        }
      }
      sendJson(res, 200, { ok: true, killedPid });
      setTimeout(() => shutdownBridge("requested via /shutdown", killTask), 80);
      return;
    }

    if (u.pathname === "/rpc" && req.method === "POST") {
      const body = await readBody(req);
      const method = String(body.jsonrpcMethod || "request");
      const params = Array.isArray(body.params) ? body.params : [];
      const timeoutMs = Number(body.timeoutMs || 30000);
      const c = await ensureCdp();
      const expr = `window.__traeBridge.rpc(${JSON.stringify(method)}, ${JSON.stringify(params)}, ${timeoutMs})`;
      const result = await c.evaluate(expr, true, timeoutMs + 5000);
      return sendJson(res, 200, { ok: true, result });
    }

    if (u.pathname === "/stream" && req.method === "POST") {
      const body = await readBody(req);
      const method = String(body.jsonrpcMethod || "request_stream");
      const params = Array.isArray(body.params) ? body.params : [];
      const timeoutMs = Number(body.timeoutMs || 600000);
      const reqId = crypto.randomUUID();
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      activeHttpStreams.set(reqId, res);
      const cleanup = () => {
        if (activeHttpStreams.get(reqId) === res) {
          activeHttpStreams.delete(reqId);
          const cc = cdp;
          if (cc && !cc.closed) cc.evaluate(`window.__traeBridge && window.__traeBridge.cancel(${JSON.stringify(reqId)})`, false, 3000).catch(() => {});
        }
      };
      res.on("close", cleanup);
      try {
        const c = await ensureCdp();
        const expr = `window.__traeBridge.stream(${JSON.stringify(method)}, ${JSON.stringify(params)}, ${JSON.stringify(reqId)}, ${timeoutMs})`;
        await c.evaluate(expr, true, 15000);
      } catch (e) {
        res.write(`event: error\ndata: ${JSON.stringify({ message: String(e.message || e) })}\n\n`);
        res.end();
        activeHttpStreams.delete(reqId);
      }
      return;
    }

    return sendJson(res, 404, { error: "not found" });
  } catch (e) {
    if (!res.headersSent) sendJson(res, 500, { ok: false, error: String(e.message || e) });
    else { try { res.end(); } catch {} }
  }
});

server.on("error", (err) => {
  log("bridge HTTP server error:", String(err && err.message || err));
  if (err && err.code === "EADDRINUSE") process.exit(1);
});

server.listen(cfg.bridgeHttpPort, "127.0.0.1", () => {
  log("bridge HTTP listening on 127.0.0.1:" + cfg.bridgeHttpPort);
  startElectron()
    .then(() => {
      if (adoptedElectron) log("adopted existing Electron on cdpPort=" + cfg.cdpPort);
    })
    .catch((err) => {
      log("failed to start Electron:", String(err && err.message || err));
      shutdownBridge("electron start failed");
    });
});
