// Local, attended session only. No HTTP listener or model proxy.
import { spawn } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { stripVTControlCharacters } from "node:util";
import { codeoPaths } from "../packages/core/phanthy-codeo.ts";
import { command } from "./phanthy-command.mjs";

const clean = (v) =>
  stripVTControlCharacters(String(v)).replace(
    /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g,
    "",
  );
async function main() {
  if (!process.stdin.isTTY || !process.stdout.isTTY || !process.argv[2])
    throw Error(
      "请在本机交互终端执行 npm run phanthy:agent -- 项目目录 [会话ID]",
    );
  const cwd = realpathSync(process.argv[2]);
  if (!statSync(cwd).isDirectory()) throw Error("请选择项目目录");
  const path = codeoPaths()[0];
  if (!path) throw Error("未发现 phanthy-codeo，请检查 CORTEX_PHANTHY_CODEO");
  const ui = createInterface({ input: process.stdin, output: process.stdout });
  console.log(
    "官方 CLI",
    clean(path),
    "\n工作目录",
    clean(cwd),
    "\nCLI 可以自行执行命令和读写文件，工作目录不提供沙箱隔离。仅在可信项目使用。",
  );
  if ((await ui.question("允许在此目录启动 Agent？[y/N] ")).trim() !== "y") {
    ui.close();
    return;
  }
  const [exe, args, raw] = command(path);
  const env = {};
  for (const name of [
    "PATH",
    "HOME",
    "TMPDIR",
    "LANG",
    "LC_ALL",
    "USER",
    "SHELL",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "TEMP",
    "TMP",
    "SystemRoot",
    "ComSpec",
    "PATHEXT",
    "HOMEDRIVE",
    "HOMEPATH",
    "USERNAME",
    "ProgramFiles",
    "ProgramData",
    "BUN_INSTALL",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_STATE_HOME",
    "XDG_CACHE_HOME",
    "HTTPS_PROXY",
    "HTTP_PROXY",
    "NO_PROXY",
  ]) {
    if (process.env[name]) env[name] = process.env[name];
  }
  const child = spawn(exe, args, {
    cwd,
    env,
    // Keep the terminal interrupt in the client so it can send session/cancel.
    detached: process.platform !== "win32",
    windowsHide: true,
    windowsVerbatimArguments: raw,
    stdio: ["pipe", "pipe", "ignore"],
  });
  const lines = createInterface({ input: child.stdout });
  let seq = 0,
    pending,
    sid,
    active = false,
    closed = false,
    permission = false;
  const send = (m) =>
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
  const stop = () => {
    if (closed) return;
    closed = true;
    pending?.reject(Error("CLI 已断开"));
    ui.close();
    lines.close();
    child.stdin.end();
    if (child.exitCode === null) setTimeout(() => child.kill(), 2000).unref();
  };
  const cancel = () => {
    if (active) {
      send({ method: "session/cancel", params: { sessionId: sid } });
      console.log("\n已请求取消");
    } else stop();
  };
  ui.on("SIGINT", cancel);
  process.on("SIGINT", cancel);
  ui.on("close", stop);
  child.on("error", stop);
  child.on("exit", stop);
  child.stdin.on("error", stop);
  function rpc(method, params) {
    if (closed || pending) throw Error("会话不可用");
    const id = ++seq;
    return new Promise((resolve, reject) => {
      pending = { id, resolve, reject };
      send({ id, method, params });
      const timer = setTimeout(
        () => {
          if (pending?.id === id) {
            reject(Error(method + " 超时"));
            stop();
          }
        },
        method === "session/prompt" ? 1800000 : 30000,
      );
      timer.unref();
      pending.timer = timer;
    }).finally(() => {
      clearTimeout(pending?.timer);
      pending = undefined;
    });
  }
  lines.on("line", async (line) => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg?.jsonrpc !== "2.0" || closed) return;
    if (!msg.method) {
      if (pending && msg.id === pending.id) {
        if (msg.error)
          pending.reject(Error("官方 CLI 返回错误 " + clean(msg.error.code)));
        else pending.resolve(msg.result);
      }
      return;
    }
    if (msg.id != null) {
      if (msg.method !== "session/request_permission") {
        send({ id: msg.id, error: { code: -32601, message: "Unsupported" } });
        return;
      }
      const p = msg.params || {};
      let outcome = { outcome: "cancelled" };
      const once = p.options?.find((o) => o.kind === "allow_once");
      if (
        active &&
        sid === p.sessionId &&
        !permission &&
        once &&
        p.toolCall?.rawInput
      ) {
        permission = true;
        try {
          const detail = clean(JSON.stringify(p.toolCall.rawInput));
          if (
            detail.length <= 2000 &&
            (await ui.question(
              "\n" +
                clean(p.toolCall.kind) +
                " " +
                detail +
                "\n允许本次操作？[y/N] ",
            )) === "y"
          )
            outcome = { outcome: "selected", optionId: once.optionId };
        } catch {
        } finally {
          permission = false;
        }
      }
      if (!closed) send({ id: msg.id, result: { outcome } });
      return;
    }
    if (
      !active ||
      msg.method !== "session/update" ||
      msg.params?.sessionId !== sid
    )
      return;
    const u = msg.params.update;
    if (
      u?.sessionUpdate === "agent_message_chunk" &&
      u.content?.type === "text"
    )
      process.stdout.write(clean(u.content.text));
    if (u?.sessionUpdate === "tool_call") console.log("\n工具", clean(u.kind));
  });
  try {
    const hello = await rpc("initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: "Cortex Local Agent", version: "1.0.0" },
    });
    if (hello?.protocolVersion !== 1) throw Error("需要 ACP v1");
    const resume = process.argv[3];
    const base = { cwd, mcpServers: [] };
    const session = resume
      ? await rpc("session/load", { ...base, sessionId: resume })
      : await rpc("session/new", base);
    sid = resume || session?.sessionId;
    if (!sid) throw Error("未获得会话 ID");
    let model = session.configOptions?.find((x) => x.id === "model");
    const models =
      model?.options
        ?.flatMap((o) => o.options || [o])
        .map((o) => o.value)
        .filter(Boolean) || [];
    console.log(
      "会话 ID",
      clean(sid),
      "\n当前模型",
      clean(model?.currentValue ?? "默认"),
      "\n/models 列表 · /model 编号 · Ctrl+C 取消 · /exit 退出",
    );
    while (!closed) {
      const t = (await ui.question("\nCortex › ")).trim();
      if (!t) continue;
      if (t === "/exit") break;
      if (t === "/models") {
        models.forEach((v, i) => console.log(i + 1, clean(v)));
        continue;
      }
      if (t.startsWith("/model ")) {
        const value = models[Number(t.slice(7)) - 1];
        if (!value) {
          console.log("请从 /models 选择编号");
          continue;
        }
        const r = await rpc("session/set_config_option", {
          sessionId: sid,
          configId: "model",
          value,
        });
        console.log(
          "当前模型",
          clean(
            r.configOptions?.find((x) => x.id === "model")?.currentValue ??
              "未确认",
          ),
        );
        continue;
      }
      active = true;
      try {
        const r = await rpc("session/prompt", {
          sessionId: sid,
          prompt: [{ type: "text", text: t }],
        });
        const u = r.usage;
        console.log(
          "\n",
          clean(r.stopReason),
          "输入",
          u?.inputTokens ?? "—",
          "缓存读取",
          u?.cachedReadTokens ?? "—",
          "输出",
          u?.outputTokens ?? "—",
        );
      } finally {
        active = false;
      }
    }
    if (!closed && hello.agentCapabilities?.sessionCapabilities?.close)
      await rpc("session/close", { sessionId: sid });
  } finally {
    stop();
  }
}
main().catch((e) => {
  console.error(clean(e.message));
  process.exitCode = 1;
});
