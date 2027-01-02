// Shared page-side bridge client source injected into the isolated Trae workbench page.
// Keeps exactly ONE ahaIpc("ai-agent") connection, answers incoming execute_command via the
// page's real VS Code CommandService (window.__cmdSvc), and forwards stream chunks to CDP.
export const PAGE_BRIDGE_SRC = `(() => {
  if (window.__traeBridge && window.__traeBridge.version === 5) return "already";
  if (!window.vscode || !window.vscode.ahaIpc || typeof window.vscode.ahaIpc.connect !== "function") return "no_ahaIpc";
  // Close previous bridge/subscription connections to avoid "connection superseded".
  try { if (window.__sub && window.__sub.conn) window.__sub.conn.disconnect(); } catch {}
  try { if (window.__traeBridge && window.__traeBridge._rawConn) window.__traeBridge._rawConn.disconnect(); } catch {}
  try { if (window.__traeBridge && window.__traeBridge.conn && !window.__traeBridge._rawConn) window.__traeBridge.conn.disconnect(); } catch {}

  const state = {
    version: 5,
    nextId: 1,
    pending: new Map(),
    streamIdByReq: new Map(),
    reqByStreamId: new Map(),
    streamTimers: new Map(),
    earlyChunks: new Map(),
    cmdLog: [],
    otherReqs: [],
    connected: true,
  };
  const STREAM_IDLE_MS = 120000;
  const MAX_EARLY_STREAMS = 32;
  const MAX_EARLY_FRAMES = 256;
  const ALLOWED_EXEC_COMMANDS = new Set([
    "icube.common.commands.tooling.getConfigurationValue",
    "icube.common.commands.tooling.getHubClientInfo",
    "icube.common.commands.tooling.getAllAgentExtensions",
    "icube.common.commands.tooling.getRulesDetails",
    "icube.tea.report",
  ]);
  const conn = window.vscode.ahaIpc.connect("ai-agent");
  if (!conn) return "connect_null";
  state._rawConn = conn;
  const push = (obj) => {
    try { if (typeof window.__traeBridgePush === "function") window.__traeBridgePush(JSON.stringify(obj)); } catch {}
  };
  const cleanupStream = (reqId, sid) => {
    if (reqId !== undefined) {
      const t = state.streamTimers.get(reqId);
      if (t) { clearTimeout(t); state.streamTimers.delete(reqId); }
      if (!sid) sid = state.streamIdByReq.get(reqId);
      state.streamIdByReq.delete(reqId);
    }
    if (sid) state.reqByStreamId.delete(sid);
  };
  const armStreamIdleTimer = (reqId) => {
    if (reqId === undefined) return;
    const prev = state.streamTimers.get(reqId);
    if (prev) clearTimeout(prev);
    const t = setTimeout(() => {
      state.streamTimers.delete(reqId);
      push({ type: "error", reqId, error: { message: "stream idle timeout" } });
      cleanupStream(reqId);
    }, STREAM_IDLE_MS);
    state.streamTimers.set(reqId, t);
  };
  const handleStreamFrame = (sid, msg, rawP, meta) => {
    let reqId = state.reqByStreamId.get(sid);
    if (reqId === undefined) {
      if (!state.earlyChunks.has(sid) && state.earlyChunks.size >= MAX_EARLY_STREAMS) {
        const oldest = state.earlyChunks.keys().next().value;
        if (oldest !== undefined) state.earlyChunks.delete(oldest);
      }
      const arr = state.earlyChunks.get(sid) || [];
      if (arr.length < MAX_EARLY_FRAMES) {
        arr.push([msg, rawP, meta]);
        state.earlyChunks.set(sid, arr);
      }
      return;
    }
    if (rawP && rawP.error) {
      push({ type: "error", reqId, error: rawP.error });
      cleanupStream(reqId, sid);
    } else if (meta && meta.done) {
      push({ type: "end", reqId });
      cleanupStream(reqId, sid);
    } else {
      armStreamIdleTimer(reqId);
      const payload = rawP && typeof rawP === "object" && "data" in rawP ? rawP.data : rawP;
      push({ type: "data", reqId, data: payload });
    }
  };
  const handleExecuteCommand = async (msg) => {
    const pkt = Array.isArray(msg.params) ? msg.params[0] : (msg.params || {});
    const channelId = pkt.channel_id || msg.id;
    let obj = pkt.params;
    if (typeof obj === "string") { try { obj = JSON.parse(obj); } catch { obj = { raw: obj }; } }
    obj = obj || {};
    const commandId = obj.command_id || "";
    const rawArgs = Array.isArray(obj.args) ? obj.args : [];
    const args = rawArgs.map((a) => {
      if (typeof a === "string") { try { return JSON.parse(a); } catch { return a; } }
      return a;
    });
    const timeoutMs = Math.min(Number(obj.timeout_ms) || 15000, 45000);
    let cmdResult = null, errText;
    if (!ALLOWED_EXEC_COMMANDS.has(commandId)) {
      errText = "command_blocked_by_gateway: " + commandId;
      state.cmdLog.push({ commandId, ok: false, blocked: true, error: errText.slice(0, 200) });
    } else {
      try {
        if (!window.__cmdSvc || typeof window.__cmdSvc.executeCommand !== "function") throw new Error("commandService unavailable");
        const execP = window.__cmdSvc.executeCommand(commandId, ...args);
        cmdResult = await Promise.race([
          execP,
          new Promise((_, rej) => setTimeout(() => rej(new Error("command timeout")), timeoutMs)),
        ]);
        state.cmdLog.push({ commandId, ok: true });
      } catch (e) {
        errText = String((e && e.message) || e);
        state.cmdLog.push({ commandId, ok: false, error: errText.slice(0, 200) });
      }
    }
    if (state.cmdLog.length > 60) state.cmdLog.shift();
    const envelope = {
      stream_id: channelId,
      msg_type: "execute_command_result",
      payload: JSON.stringify(cmdResult === undefined ? null : cmdResult),
    };
    if (errText) envelope.error = errText;
    const result = {
      results: envelope,
      base_resp: { status_message: "ok", status_code: 0, extra: null },
    };
    try { conn.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result })); } catch {}
  };
  const handleOne = (msg) => {
    if (!msg || typeof msg !== "object") return;
    if (msg.method) {
      if (typeof msg.method === "string" && msg.method.indexOf("rpc.stream.") === 0) {
        const rawP = Array.isArray(msg.params) ? msg.params[0] : msg.params;
        const meta = msg.meta || (rawP && rawP.meta) || {};
        const sid = meta.streamId || msg.method.slice("rpc.stream.".length);
        handleStreamFrame(sid, msg, rawP, meta);
        return;
      }
      if (msg.id !== undefined) {
        if (msg.method === "execute_command") handleExecuteCommand(msg);
        else {
          state.otherReqs.push(msg.method);
          if (state.otherReqs.length > 30) state.otherReqs.shift();
          try { conn.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: null })); } catch {}
        }
      }
      return;
    }
    if (msg.id !== undefined) {
      const key = String(msg.id);
      const p = state.pending.get(key);
      if (!p) return;
      state.pending.delete(key);
      clearTimeout(p.timer);
      if (msg.error) {
        if (p.isStream) {
          push({ type: "error", reqId: p.reqId, error: msg.error });
          state.streamIdByReq.delete(p.reqId);
        } else p.reject(new Error(JSON.stringify(msg.error)));
        return;
      }
      const res = msg.result;
      if (p.isStream) {
        const sid = res && (res.streamId || (res.params && res.params.streamId));
        if (typeof sid === "string" && sid) {
          state.reqByStreamId.set(sid, p.reqId);
          state.streamIdByReq.set(p.reqId, sid);
          armStreamIdleTimer(p.reqId);
          const early = state.earlyChunks.get(sid) || [];
          state.earlyChunks.delete(sid);
          for (const [m2, r2, mt2] of early) handleStreamFrame(sid, m2, r2, mt2);
        } else {
          push({ type: "error", reqId: p.reqId, error: { message: "Stream ID not found in response", raw: res } });
          state.streamIdByReq.delete(p.reqId);
        }
      } else {
        p.resolve(res);
      }
    }
  };
  conn.on("message", (raw) => {
    try {
      const text = typeof raw === "string" ? raw : (raw && raw.toString ? raw.toString("utf8") : String(raw));
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed)) parsed.forEach(handleOne);
      else handleOne(parsed);
    } catch (e) {
      state.lastParseError = String((e && e.message) || e);
    }
  });
  conn.on("disconnect", () => {
    state.connected = false;
    for (const p of state.pending.values()) {
      clearTimeout(p.timer);
      if (p.isStream) {
        push({ type: "error", reqId: p.reqId, error: { message: "ahaIpc disconnected" } });
        cleanupStream(p.reqId);
      } else {
        p.reject(new Error("ahaIpc disconnected"));
      }
    }
    state.pending.clear();
    for (const [reqId, sid] of Array.from(state.streamIdByReq.entries())) {
      push({ type: "error", reqId, error: { message: "ahaIpc disconnected" } });
      cleanupStream(reqId, sid);
    }
    state.earlyChunks.clear();
  });
  window.__traeBridge = {
    version: 5,
    _rawConn: conn,
    _state: state,
    rpc(method, paramsArray, timeoutMs = 15000) {
      return new Promise((resolve, reject) => {
        if (!state.connected) return reject(new Error("ahaIpc not connected"));
        const id = String(state.nextId++);
        const timer = setTimeout(() => { state.pending.delete(id); reject(new Error("rpc timeout " + method)); }, timeoutMs);
        state.pending.set(id, { resolve, reject, timer, isStream: false });
        try { conn.send(JSON.stringify({ jsonrpc: "2.0", method, id, params: paramsArray })); }
        catch (e) { clearTimeout(timer); state.pending.delete(id); reject(e); }
      });
    },
    stream(method, paramsArray, reqId, timeoutMs = 600000) {
      return new Promise((resolve, reject) => {
        if (!state.connected) return reject(new Error("ahaIpc not connected"));
        const id = String(state.nextId++);
        const timer = setTimeout(() => {
          state.pending.delete(id);
          push({ type: "error", reqId, error: { message: "stream total timeout" } });
          const sid = state.streamIdByReq.get(reqId);
          cleanupStream(reqId, sid);
        }, timeoutMs);
        state.pending.set(id, { isStream: true, reqId, timer });
        try { conn.send(JSON.stringify({ jsonrpc: "2.0", method, id, params: paramsArray })); resolve(true); }
        catch (e) { clearTimeout(timer); state.pending.delete(id); reject(e); }
      });
    },
    cancel(reqId) {
      const sid = state.streamIdByReq.get(reqId);
      if (sid) {
        try { conn.send(JSON.stringify({ jsonrpc: "2.0", method: "rpc.stream.cancel." + sid, params: [{ streamId: sid, reason: "client_cancel" }] })); } catch {}
        cleanupStream(reqId, sid);
      }
      return Boolean(sid);
    },
    status() {
      return {
        version: 5,
        connected: state.connected,
        pendingCount: state.pending.size,
        activeStreams: state.reqByStreamId.size,
        lastParseError: state.lastParseError || null,
        cmdLog: state.cmdLog.slice(-15),
        otherReqs: state.otherReqs.slice(-10),
      };
    },
  };
  return "ok";
})()`;
