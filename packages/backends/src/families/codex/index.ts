import { execFile, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
import {
  CortexError,
  type AuthStatus,
  type Backend,
  type BackendAdmin,
  type CanonicalEvent,
  type ChannelDescriptor,
  type ChannelQuota,
  type ModelDescriptor,
  type ProbeResult,
  type ResolvedBackendRequest,
} from "@cortex/contracts";
import { assertSafeHostCwd, getPlatformAdapter } from "@cortex/platform";
import {
  autoMapCellsFromWords,
  buildToolEnvelopeReminder,
  buildToolEnvelopeSystemPrompt,
  detectDegenerateLoop,
  formatToolCallsAsEnvelope,
  parseToolEnvelopeResponse,
  stripStrayDsmlWrappers,
} from "@cortex/protocol";
import { extractPlainTextContent } from "../../shared/async-utils.ts";

const CODEX_EXTRA_ENV_KEYS = [
  "CODEX_HOME",
  "OPENAI_API_KEY",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "all_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
];

function buildCodexEnv(baseKeys: readonly string[]): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { NO_COLOR: "1" };
  for (const k of [...baseKeys, ...CODEX_EXTRA_ENV_KEYS]) {
    const v = process.env[k];
    if (typeof v === "string" && v !== "") env[k] = v;
  }
  return env;
}

export interface CodexBackendOptions {
  /** Override spawned command for mock stdio App-Server contract tests. */
  command?: string;
  args?: string[];
  sandboxMode?: () => "workspace-write" | "read-only";
  networkAccess?: () => boolean;
  extraBlockedPaths?: readonly string[];
}

const CODEX_CATALOG: ModelDescriptor[] = [
  {
    id: "gpt-5.3-codex",
    backendId: "codex",
    context: { contextTokens: 256000, maxOutputTokens: 32000, source: "catalog" },
    toolsHttp: false,
    effort: {
      mode: "mapped",
      nativeWords: ["low", "medium", "high", "xhigh"],
      cells: autoMapCellsFromWords(["low", "medium", "high", "xhigh"], "mapped"),
    },
    source: "catalog",
  },
  {
    id: "gpt-5.2-codex",
    backendId: "codex",
    context: { contextTokens: 200000, maxOutputTokens: 16384, source: "catalog" },
    toolsHttp: false,
    effort: {
      mode: "mapped",
      nativeWords: ["low", "medium", "high", "xhigh"],
      cells: autoMapCellsFromWords(["low", "medium", "high", "xhigh"], "mapped"),
    },
    source: "catalog",
  },
  {
    id: "gpt-5-mini",
    backendId: "codex",
    context: { contextTokens: 128000, maxOutputTokens: 16384, source: "catalog" },
    toolsHttp: false,
    effort: {
      mode: "mapped",
      nativeWords: ["low", "medium", "high"],
      cells: autoMapCellsFromWords(["low", "medium", "high"], "mapped"),
    },
    source: "catalog",
  },
];

function readCodexAuthLabel(authFile: string): string {
  try {
    const raw = JSON.parse(readFileSync(authFile, "utf8")) as {
      id_token?: string;
      tokens?: { id_token?: string };
    };
    const idToken = raw.tokens?.id_token || raw.id_token;
    if (typeof idToken === "string" && idToken.includes(".")) {
      const p = JSON.parse(Buffer.from(idToken.split(".")[1], "base64url").toString("utf8")) as {
        email?: string;
        name?: string;
        "https://api.openai.com/auth"?: { chatgpt_plan_type?: string };
      };
      const who = p.email || p.name;
      const plan = p["https://api.openai.com/auth"]?.chatgpt_plan_type;
      if (who) {
        return plan ? `${who} · ${plan}` : who;
      }
    }
  } catch {
    // ignore malformed or non-JWT auth files
  }
  return "本机 Codex 登录态";
}

export class CodexBackend implements Backend, BackendAdmin {
  readonly descriptor: ChannelDescriptor = {
    id: "codex",
    catalogId: "codex",
    name: "Codex",
    family: "App-Server",
    singleton: true,
    supportedPresets: ["host", "enhanced", "raw"],
    toolPolicies: ["hostExec", "envelope"],
    hostExec: true,
    nativeHttp: false,
    checkinMode: "none",
    filterSelfSkills: false,
    icon: "openai.svg",
  };

  private readonly opts: CodexBackendOptions;

  constructor(opts?: CodexBackendOptions) {
    this.opts = opts ?? {};
  }

  async probe(): Promise<ProbeResult> {
    const pf = getPlatformAdapter();
    const cmd = pf.apps.codex.locateBinary(this.opts.command);
    const inv = pf.cli.resolveCommandInvocation(cmd, ["--version"]);
    const start = Date.now();
    try {
      await execFileAsync(inv.command, inv.args, {
        timeout: 3_000,
        windowsHide: inv.windowsHide,
        ...(inv.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      });
      return { ok: true, latencyMs: Date.now() - start, message: "codex CLI ready" };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Date.now() - start,
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async getAuthStatus(): Promise<AuthStatus> {
    const pf = getPlatformAdapter();
    const cmd = pf.apps.codex.locateBinary(this.opts.command);
    const inv = pf.cli.resolveCommandInvocation(cmd, ["--version"]);
    const authFile = path.join(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), "auth.json");
    const hasAuth = existsSync(authFile);
    let hasCli = false;
    try {
      await execFileAsync(inv.command, inv.args, {
        timeout: 2_000,
        windowsHide: inv.windowsHide,
        ...(inv.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      });
      hasCli = true;
    } catch {
      hasCli = false;
    }
    if (hasCli && hasAuth) return { authenticated: true, accountLabel: readCodexAuthLabel(authFile) };
    if (hasCli) return { authenticated: false, accountLabel: "已安装 CLI · 未检测到 auth.json" };
    return { authenticated: false, accountLabel: "未检测到 codex CLI" };
  }

  async getQuota(): Promise<ChannelQuota> {
    return { type: "usage_only", label: "按周期配额", detail: "Codex 额度接口待接入" };
  }

  async listCatalogModels(): Promise<ModelDescriptor[]> {
    return CODEX_CATALOG;
  }

  /**
   * Executes one turn over newline-delimited JSON-RPC 2.0 stdio with:
   * 1. assertSafeHostCwd() BEFORE thread/start (hardcoded OS/credential denylist)
   * 2. sandbox = workspace-write (or read-only), approvalPolicy = "never"
   * 3. Structured rejection of reverse approval requests (never hangs, never -32601)
   * 4. turn/interrupt sent immediately on AbortSignal
   */
  async *execute(resolved: ResolvedBackendRequest): AsyncIterable<CanonicalEvent> {
    if (resolved.signal.aborted) {
      throw new CortexError("cancelled", "请求已取消", { httpStatus: 499, retryable: false });
    }
    const pf = getPlatformAdapter();
    const safeCwd = await assertSafeHostCwd(
      resolved.request.cwd,
      this.opts.extraBlockedPaths?.length
        ? { extraBlockedPaths: this.opts.extraBlockedPaths }
        : undefined,
    );
    const cmd = pf.apps.codex.locateBinary(this.opts.command);
    const args = this.opts.args || ["app-server"];
    const inv = pf.cli.resolveCommandInvocation(cmd, args);
    const sandbox = this.opts.sandboxMode ? this.opts.sandboxMode() : "workspace-write";
    const networkAccess = this.opts.networkAccess ? this.opts.networkAccess() : false;

    const child = spawn(inv.command, inv.args, {
      cwd: safeCwd,
      env: buildCodexEnv(pf.process.baseSystemEnvKeys),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: inv.windowsHide,
      ...(inv.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });
    child.stdin.on("error", () => {});
    let stderrTail = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString("utf8")).slice(-8_192);
    });

    const rl = readline.createInterface({ input: child.stdout });
    let nextId = 1;
    let threadId = "";
    let turnId = "";
    let interrupted = false;
    const pending = new Map<
      number,
      { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }
    >();
    const useEnvelope =
      Boolean(resolved.request.tools?.length) && resolved.preset === "enhanced";
    const declaredToolNames = useEnvelope
      ? (resolved.request.tools ?? []).map((t) => t.name)
      : [];
    let envelopeText = "";
    const events: CanonicalEvent[] = [];
    let notifyWaiter: (() => void) | null = null;
    let done = false;
    let streamErr: Error | null = null;

    const wakeWaiter = () => {
      if (notifyWaiter) {
        const fn = notifyWaiter;
        notifyWaiter = null;
        fn();
      }
    };

    const pushEvent = (ev: CanonicalEvent) => {
      events.push(ev);
      wakeWaiter();
    };

    const sendJson = (obj: Record<string, unknown>) => {
      if (child.stdin.writable && !child.stdin.destroyed) {
        child.stdin.write(JSON.stringify(obj) + "\n");
      }
    };

    const sendRpc = (
      method: string,
      params: Record<string, unknown>,
      timeoutMs: number = 30_000,
    ): Promise<unknown> => {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new CortexError("timeout", `Codex App-Server ${method} 超时`, { httpStatus: 504 }));
        }, timeoutMs);
        timer.unref?.();
        pending.set(id, { resolve, reject, timer });
        sendJson({ jsonrpc: "2.0", id, method, params });
      });
    };

    const onAbort = () => {
      if (interrupted) return;
      interrupted = true;
      if (threadId && turnId) {
        sendJson({
          jsonrpc: "2.0",
          id: nextId++,
          method: "turn/interrupt",
          params: { threadId, turnId },
        });
      }
      const cancelErr = new CortexError("cancelled", "请求已取消", {
        httpStatus: 499,
        retryable: false,
      });
      for (const slot of pending.values()) {
        clearTimeout(slot.timer);
        slot.reject(cancelErr);
      }
      pending.clear();
      done = true;
      wakeWaiter();
      setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          if (child.pid) pf.process.killProcessTree(child.pid, "SIGTERM");
          else {
            try {
              child.kill("SIGTERM");
            } catch {
              // ignore
            }
          }
        }
      }, 400).unref();
    };
    resolved.signal.addEventListener("abort", onAbort, { once: true });

    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        return;
      }

      // Reverse request from server (e.g. approval request) -> structured rejection (never -32601!)
      if (typeof msg.method === "string" && msg.id !== undefined) {
        sendJson({
          jsonrpc: "2.0",
          id: msg.id,
          result: { decision: "decline", approved: false, reason: "gateway_approval_policy_never" },
        });
        return;
      }

      // Response to our RPC
      if (msg.id !== undefined && typeof msg.id === "number" && pending.has(msg.id)) {
        const slot = pending.get(msg.id)!;
        clearTimeout(slot.timer);
        pending.delete(msg.id);
        if (msg.error) {
          slot.reject(new CortexError("upstream_error", JSON.stringify(msg.error)));
        } else {
          slot.resolve(msg.result);
        }
        return;
      }

      // Notifications
      const method = msg.method;
      const params = (msg.params ?? {}) as Record<string, unknown>;
      if (method === "turn/delta" || method === "item/agentMessage/delta") {
        const delta = String(params.delta ?? params.text ?? "");
        if (delta) {
          if (useEnvelope) {
            envelopeText += delta;
          } else {
            pushEvent({ type: "text_delta", text: delta });
          }
        }
      } else if (method === "turn/completed") {
        if (useEnvelope) {
          const parsed = parseToolEnvelopeResponse(envelopeText, declaredToolNames);
          const loopErr = detectDegenerateLoop(envelopeText, parsed);
          if (loopErr) {
            streamErr = new CortexError("upstream_error", `Codex 输出退化循环: ${loopErr}`, {
              httpStatus: 502,
            });
            done = true;
            wakeWaiter();
            return;
          }
          if (parsed.text) {
            pushEvent({ type: "text_delta", text: parsed.text });
          }
          for (const call of parsed.calls) {
            pushEvent({ type: "tool_call", call });
          }
          pushEvent({
            type: "host_summary",
            cwd: safeCwd,
            toolCount: Number(params.toolCount ?? 0),
            cmdPreview: typeof params.cmdPreview === "string" ? params.cmdPreview : undefined,
            exitCode: typeof params.exitCode === "string" ? params.exitCode : "0",
          });
          pushEvent({ type: "done", finishReason: parsed.calls.length > 0 ? "tool_calls" : "stop" });
          done = true;
          return;
        }
        pushEvent({
          type: "host_summary",
          cwd: safeCwd,
          toolCount: Number(params.toolCount ?? 0),
          cmdPreview: typeof params.cmdPreview === "string" ? params.cmdPreview : undefined,
          exitCode: typeof params.exitCode === "string" ? params.exitCode : "0",
        });
        pushEvent({ type: "done", finishReason: "stop" });
        done = true;
      }
    });

    child.on("error", (err) => {
      streamErr = new CortexError("channel_unavailable", `无法启动 Codex App-Server: ${err.message}`);
      done = true;
      if (notifyWaiter) {
        const fn = notifyWaiter;
        notifyWaiter = null;
        fn();
      }
    });

    child.on("close", (code, sig) => {
      done = true;
      const tail = stderrTail.trim();
      const crashed = !resolved.signal.aborted && ((code !== 0 && code !== null) || sig !== null);
      const exitErr = crashed
        ? new CortexError(
            "upstream_error",
            `Codex 子进程异常退出 (${code ?? sig})${tail ? `: ${tail.slice(-300)}` : ""}`,
            { httpStatus: 502 },
          )
        : new CortexError("cancelled", "Codex 子进程已退出");
      if (crashed && !streamErr) streamErr = exitErr;
      for (const slot of pending.values()) {
        clearTimeout(slot.timer);
        slot.reject(exitErr);
      }
      pending.clear();
      if (notifyWaiter) {
        const fn = notifyWaiter;
        notifyWaiter = null;
        fn();
      }
    });

    try {
      const threadRes = (await sendRpc("thread/start", {
        model: resolved.actualModel,
        cwd: safeCwd,
        sandbox,
        approvalPolicy: "never",
        networkAccess,
      })) as { threadId?: string };
      threadId = threadRes?.threadId ?? "";

      const msgs = resolved.request.messages;
      let inputText: string;
      if (msgs.length === 1 && msgs[0].role === "user") {
        inputText = extractPlainTextContent(msgs[0].content);
      } else {
        const lines: string[] = [];
        for (const m of msgs) {
          const text = extractPlainTextContent(m.content);
          if (m.role === "system" || m.role === "developer") {
            if (text.trim()) lines.push(`System:\n${text}`);
          } else if (m.role === "user") {
            lines.push(`User:\n${text}`);
          } else if (m.role === "assistant") {
            const cleanText = stripStrayDsmlWrappers(text);
            lines.push(
              `Assistant:\n${cleanText}${m.toolCalls?.length ? `${cleanText ? "\n" : ""}${formatToolCallsAsEnvelope(m.toolCalls)}` : ""}`,
            );
          } else if (m.role === "tool") {
            lines.push(`Tool result${m.toolCallId ? ` (${m.toolCallId})` : ""}:\n${text}`);
          }
        }
        inputText = lines.join("\n\n");
      }
      if (useEnvelope && resolved.request.tools?.length) {
        const toolPrompt = buildToolEnvelopeSystemPrompt(
          resolved.request.tools,
          resolved.request.toolChoice,
        );
        inputText = `${toolPrompt}\n\n${inputText}\n\n${buildToolEnvelopeReminder()}`;
      }

      const turnRes = (await sendRpc("turn/start", {
        threadId,
        input: inputText,
        ...(resolved.resolvedEffortWord ? { effort: resolved.resolvedEffortWord } : {}),
      })) as { turnId?: string };
      turnId = turnRes?.turnId ?? "";

      while (!done || events.length > 0) {
        if (events.length > 0) {
          yield events.shift()!;
          continue;
        }
        if (done) break;
        await new Promise<void>((resolve) => {
          notifyWaiter = resolve;
        });
      }
      if (streamErr) throw streamErr;
      if (resolved.signal.aborted) {
        throw new CortexError("cancelled", "请求已取消");
      }
    } finally {
      resolved.signal.removeEventListener("abort", onAbort);
      rl.close();
      try {
        child.stdin.end();
      } catch {
        // ignore
      }
      if (child.exitCode === null && child.signalCode === null) {
        const closed = new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            if (child.exitCode === null && child.signalCode === null) {
              if (child.pid) {
                pf.process.killProcessTree(child.pid, "SIGKILL");
              } else {
                try {
                  child.kill("SIGKILL");
                } catch {
                  // ignore
                }
              }
            }
            resolve();
          }, 1_500);
          timer.unref?.();
          child.once("close", () => {
            clearTimeout(timer);
            resolve();
          });
        });
        if (child.pid) {
          pf.process.killProcessTree(child.pid, "SIGTERM");
        } else {
          try {
            child.kill("SIGTERM");
          } catch {
            // ignore
          }
        }
        await closed;
      }
    }
  }
}
