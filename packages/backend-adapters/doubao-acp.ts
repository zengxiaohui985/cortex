import { spawn, type ChildProcess } from "node:child_process";
import { chmod, mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { resolveCliSpawn } from "../core/platform.ts";
import { resourceLimits } from "../core/resource-limits.ts";
import { buildDoubaoEnv } from "./doubao-client.ts";
import { BackendError } from "./error.ts";

export type DoubaoAcpHooks = {
  onDelta?: (chunk: string) => void;
  onReasoning?: (chunk: string) => void;
  onStage?: (stage: string) => void;
  reasoningSummary?: string;
};

export type DoubaoAcpTurnResult = {
  content: string;
  reasoning: string;
  stopReason: string;
};

export type DoubaoSpawnFn = (
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; windowsHide: boolean },
) => ChildProcess;

type PendingRpc = {
  resolve: (value: any) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

const MAX_STDERR_BYTES = 16384;
const MAX_FRAME_BYTES = 4 * 1024 * 1024;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

function defaultSpawn(
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; windowsHide: boolean },
): ChildProcess {
  return spawn(command, args, {
    cwd: options.cwd,
    env: options.env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: options.windowsHide,
  });
}

function detectImageSignature(
  buf: Buffer,
): { mimeType: string; ext: string } | null {
  if (buf.length < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return { mimeType: "image/png", ext: "png" };
  }
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { mimeType: "image/jpeg", ext: "jpg" };
  }
  // WEBP: RIFF....WEBP
  if (
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return { mimeType: "image/webp", ext: "webp" };
  }
  // GIF: GIF87a / GIF89a
  const gif = buf.subarray(0, 6).toString("ascii");
  if (gif === "GIF87a" || gif === "GIF89a") {
    return { mimeType: "image/gif", ext: "gif" };
  }
  return null;
}

export function validateAndDecodeImage(input: {
  mimeType?: unknown;
  base64?: unknown;
  url?: unknown;
}): { buffer: Buffer; mimeType: string; ext: string } {
  if (typeof input?.url === "string" && input.url.trim()) {
    throw new BackendError(
      "unsupported_image",
      "豆包识图不支持直接传入外部 URL 或本地文件路径，请传入编码后的图片数据。",
      "doubao_image_url_rejected",
    );
  }
  if (typeof input?.base64 !== "string" || !input.base64.trim()) {
    throw new BackendError(
      "unsupported_image",
      "图片数据为空或格式无效。",
      "doubao_image_invalid",
    );
  }
  const raw = input.base64.trim();
  if (/^(?:https?:|file:|\/|[a-zA-Z]:\\)/i.test(raw)) {
    throw new BackendError(
      "unsupported_image",
      "图片字段不允许使用 URL 或本地文件路径。",
      "doubao_image_path_rejected",
    );
  }
  const buffer = Buffer.from(raw, "base64");
  if (!buffer.length || buffer.length > MAX_IMAGE_BYTES) {
    throw new BackendError(
      "request_too_large",
      "单张图片超过本机大小保护上限或解码失败。",
      "doubao_image_size_invalid",
    );
  }
  const detected = detectImageSignature(buffer);
  if (!detected) {
    throw new BackendError(
      "unsupported_image",
      "仅支持有效的 PNG、JPEG、WEBP 或 GIF 图片。",
      "doubao_image_signature_invalid",
    );
  }
  if (typeof input.mimeType === "string" && input.mimeType.trim()) {
    const declared = input.mimeType.trim().toLowerCase().replace("image/jpg", "image/jpeg");
    if (declared !== detected.mimeType) {
      throw new BackendError(
        "unsupported_image",
        "图片声明的 MIME 类型与实际文件签名不一致。",
        "doubao_image_mime_mismatch",
      );
    }
  }
  return { buffer, mimeType: detected.mimeType, ext: detected.ext };
}

export class DoubaoAcpSession {
  readonly model: string;
  readonly effort: string | undefined;
  private proc: ChildProcess;
  private cwd: string;
  private sessionId = "";
  private nextId = 1;
  private pending = new Map<number, PendingRpc>();
  private decoder = new StringDecoder("utf8");
  private lineBuf = "";
  private stderrBuf = "";
  private _closed = false;
  private exited: Promise<void>;
  private activeTurn: {
    content: string;
    reasoning: string;
    contentBytes: number;
    reasoningBytes: number;
    hooks: DoubaoAcpHooks;
    onSecurityViolation: (err: BackendError) => void;
    firstBodyEmitted: boolean;
    firstSummaryEmitted: boolean;
  } | null = null;
  crossSessionIgnored = 0;

  private constructor(
    proc: ChildProcess,
    cwd: string,
    model: string,
    effort: string | undefined,
  ) {
    this.proc = proc;
    this.cwd = cwd;
    this.model = model;
    this.effort = effort;

    this.exited = new Promise((resolve) => {
      const done = () => {
        this._closed = true;
        this.rejectAll(
          new BackendError(
            "doubao_disconnected",
            "豆包 CLI 进程已退出，本轮未自动重发。",
            "doubao_process_exit",
          ),
        );
        resolve();
      };
      proc.once("exit", done);
      proc.once("error", done);
    });

    proc.stdout?.on("data", (chunk: Buffer) => this.onStdoutChunk(chunk));
    proc.stderr?.on("data", (chunk: Buffer) => {
      if (this.stderrBuf.length < MAX_STDERR_BYTES) {
        this.stderrBuf += chunk.toString("utf8").slice(0, MAX_STDERR_BYTES - this.stderrBuf.length);
      }
    });
  }

  get closed(): boolean {
    return this._closed;
  }

  static async open(options: {
    binary: string;
    model: string;
    effort?: string;
    env?: NodeJS.ProcessEnv;
    spawnFn?: DoubaoSpawnFn;
    clientVersion?: string;
    onStage?: (stage: string) => void;
  }): Promise<DoubaoAcpSession> {
    const cwd = await mkdtemp(join(tmpdir(), "cortex-doubao-acp-"));
    if (process.platform !== "win32") {
      await chmod(cwd, 0o700).catch(() => {});
    }
    const env = buildDoubaoEnv(options.env);
    const resolved = resolveCliSpawn(
      options.binary,
      ["acp", "serve", "-C", cwd, "--permission-mode", "plan"],
      { env },
    );
    const proc = (options.spawnFn ?? defaultSpawn)(
      resolved.command,
      resolved.args,
      { cwd, env, windowsHide: true },
    );
    const session = new DoubaoAcpSession(proc, cwd, options.model, options.effort);
    try {
      await session.handshake(options.clientVersion ?? "0.5.12", options.onStage);
      return session;
    } catch (err) {
      await session.close();
      throw err;
    }
  }

  private rejectAll(err: Error) {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
  }

  private writeFrame(frame: Record<string, any>) {
    if (this._closed || !this.proc.stdin || this.proc.stdin.destroyed) {
      throw new BackendError(
        "doubao_disconnected",
        "豆包 CLI 输入流已关闭。",
        "doubao_transport_closed",
      );
    }
    this.proc.stdin.write(JSON.stringify(frame) + "\n");
  }

  private request(method: string, params: any, timeoutMs = 20000): Promise<any> {
    if (this._closed) {
      return Promise.reject(
        new BackendError(
          "doubao_disconnected",
          "豆包 CLI 会话已关闭。",
          "doubao_transport_closed",
        ),
      );
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new BackendError(
            "upstream_timeout",
            `豆包 CLI 请求 ${method} 超时。`,
            "doubao_rpc_timeout",
          ),
        );
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.writeFrame({ jsonrpc: "2.0", id, method, params });
      } catch (err: any) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  private notify(method: string, params: any) {
    try {
      this.writeFrame({ jsonrpc: "2.0", method, params });
    } catch {
      // Ignore write failures during shutdown/cancel.
    }
  }

  private onStdoutChunk(chunk: Buffer) {
    this.lineBuf += this.decoder.write(chunk);
    if (Buffer.byteLength(this.lineBuf) > MAX_FRAME_BYTES) {
      const err = new BackendError(
        "upstream_too_large",
        "豆包 CLI 返回单帧超过本机内存保护上限。",
        "doubao_frame_too_large",
      );
      this.rejectAll(err);
      void this.close();
      return;
    }
    let idx: number;
    while ((idx = this.lineBuf.indexOf("\n")) >= 0) {
      const rawLine = this.lineBuf.slice(0, idx).replace(/\r$/, "").trim();
      this.lineBuf = this.lineBuf.slice(idx + 1);
      if (!rawLine) continue;
      this.handleLine(rawLine);
    }
  }

  private handleLine(rawLine: string) {
    let msg: any;
    try {
      msg = JSON.parse(rawLine);
    } catch {
      // Malformed frame: reject active RPCs cleanly instead of hanging.
      const err = new BackendError(
        "invalid_upstream_response",
        "豆包 CLI 返回了无法解析的协议帧。",
        "doubao_invalid_frame",
      );
      this.rejectAll(err);
      return;
    }
    if (!msg || typeof msg !== "object") return;

    // 1. Reverse RPC request from CLI (has both method and id)
    if (typeof msg.method === "string" && msg.id !== undefined) {
      this.handleReverseRequest(msg);
      return;
    }

    // 2. Notification from CLI (method without id)
    if (typeof msg.method === "string") {
      this.handleNotification(msg);
      return;
    }

    // 3. Response to our RPC request
    if (typeof msg.id === "number") {
      const waiter = this.pending.get(msg.id);
      if (!waiter) return;
      this.pending.delete(msg.id);
      clearTimeout(waiter.timer);
      if (msg.error) {
        const code = msg.error.code;
        if (code === -32602) {
          waiter.reject(
            new BackendError(
              "unsupported_parameter",
              "豆包 CLI 拒绝了当前请求参数或输入类型。",
              "doubao_invalid_params",
            ),
          );
          return;
        }
        waiter.reject(
          new BackendError(
            "doubao_turn_failed",
            "豆包 CLI 返回协议错误，未自动重发。",
            `doubao_rpc_${code ?? "error"}`,
          ),
        );
        return;
      }
      waiter.resolve(msg.result);
    }
  }

  private handleReverseRequest(msg: any) {
    const { id, method, params } = msg;
    if (method === "session/request_permission") {
      const options = Array.isArray(params?.options) ? params.options : [];
      const rejectOpt = options.find((o: any) => o?.kind === "reject_once");
      const outcome = rejectOpt?.optionId
        ? { outcome: "selected", optionId: rejectOpt.optionId }
        : { outcome: "cancelled" };
      try {
        this.writeFrame({ jsonrpc: "2.0", id, result: { outcome } });
      } catch {
        // Ignore if transport already closed.
      }
      return;
    }

    // Reject fs/*, terminal/*, or any other reverse tool RPC with -32601.
    try {
      this.writeFrame({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: "Method not supported by Cortex" },
      });
    } catch {
      // Ignore if transport already closed.
    }
  }

  private handleNotification(msg: any) {
    if (msg.method !== "session/update") return;
    const params = msg.params;
    if (!params || typeof params !== "object") return;

    // Cross-session isolation: ignore updates belonging to other sessionIds.
    if (
      typeof params.sessionId === "string" &&
      this.sessionId &&
      params.sessionId !== this.sessionId
    ) {
      this.crossSessionIgnored++;
      return;
    }

    const turn = this.activeTurn;
    if (!turn) return;

    const update = params.update;
    if (!update || typeof update !== "object") return;
    const kind = update.sessionUpdate;

    if (kind === "tool_call" || kind === "tool_call_update") {
      turn.onSecurityViolation(
        new BackendError(
          "doubao_native_tool_blocked",
          "检测到豆包 CLI 尝试执行未授权本地工具，已中止本轮。",
          "doubao_native_tool_blocked",
        ),
      );
      return;
    }

    if (kind === "agent_message_chunk") {
      const text = update.content?.type === "text" ? update.content?.text : undefined;
      if (typeof text === "string" && text) {
        turn.contentBytes += Buffer.byteLength(text);
        if (turn.contentBytes > resourceLimits.outputBytes) {
          turn.onSecurityViolation(
            new BackendError(
              "upstream_too_large",
              "豆包 CLI 输出超过本机内存保护上限。",
            ),
          );
          return;
        }
        turn.content += text;
        if (!turn.firstBodyEmitted) {
          turn.firstBodyEmitted = true;
          turn.hooks.onStage?.("first_body_ms");
        }
        turn.hooks.onDelta?.(text);
      }
      return;
    }

    if (kind === "agent_thought_chunk") {
      const text = update.content?.type === "text" ? update.content?.text : undefined;
      if (typeof text === "string" && text) {
        turn.reasoningBytes += Buffer.byteLength(text);
        if (turn.reasoningBytes > resourceLimits.summaryBytes) {
          turn.onSecurityViolation(
            new BackendError(
              "upstream_too_large",
              "豆包 CLI 思考摘要超过本机内存保护上限。",
            ),
          );
          return;
        }
        turn.reasoning += text;
        if (turn.hooks.reasoningSummary !== "none") {
          if (!turn.firstSummaryEmitted) {
            turn.firstSummaryEmitted = true;
            turn.hooks.onStage?.("first_summary_ms");
          }
          turn.hooks.onReasoning?.(text);
        }
      }
    }
  }

  private async handshake(
    clientVersion: string,
    onStage?: (stage: string) => void,
  ) {
    const initRes = await this.request("initialize", {
      protocolVersion: 1,
      clientInfo: { name: "cortex", version: clientVersion },
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
    });
    if (!initRes || initRes.protocolVersion !== 1) {
      throw new BackendError(
        "doubao_unavailable",
        "豆包 CLI ACP 协议版本不兼容。",
        "catalog_incompatible",
      );
    }
    onStage?.("client_ready_ms");

    const newRes = await this.request("session/new", {
      cwd: this.cwd,
      mcpServers: [],
    });
    const sessionId =
      typeof newRes?.sessionId === "string" ? newRes.sessionId.trim() : "";
    if (!sessionId) {
      throw new BackendError(
        "doubao_unavailable",
        "豆包 CLI 未返回有效的会话 ID。",
        "doubao_session_failed",
      );
    }
    this.sessionId = sessionId;

    const availableModels: any[] = Array.isArray(newRes?.models?.availableModels)
      ? newRes.models.availableModels
      : [];
    if (
      availableModels.length > 0 &&
      !availableModels.some((m) => String(m?.modelId ?? "") === this.model)
    ) {
      throw new BackendError(
        "model_unavailable",
        "所选模型不在豆包 CLI 当前会话可用列表中，请刷新目录。",
        "model_missing_from_catalog",
      );
    }

    await this.request("session/set_mode", {
      sessionId: this.sessionId,
      modeId: "plan",
    });

    await this.request("session/set_model", {
      sessionId: this.sessionId,
      modelId: this.model,
    });

    const modelOptRes = await this.request("session/set_config_option", {
      sessionId: this.sessionId,
      configId: "model",
      value: this.model,
    });
    const modelOpts: any[] = Array.isArray(modelOptRes?.configOptions)
      ? modelOptRes.configOptions
      : [];
    const currentModel = modelOpts.find((o) => o?.id === "model")?.currentValue;
    if (String(currentModel ?? "") !== this.model) {
      throw new BackendError(
        "model_unavailable",
        "豆包 CLI 未确认切换至指定模型（可能已变更或回退至 Auto），已阻止提交。",
        "model_missing_from_catalog",
      );
    }
    onStage?.("model_ready_ms");

    if (this.effort !== undefined) {
      const effortConfig = modelOpts.find((o) => o?.id === "effort");
      const allowedEfforts = Array.isArray(effortConfig?.options)
        ? effortConfig.options.map((o: any) => String(o?.value ?? ""))
        : [];
      if (allowedEfforts.length > 0 && !allowedEfforts.includes(this.effort)) {
        throw new BackendError(
          "unsupported_parameter",
          `当前豆包模型不支持思考档位 ${this.effort}。`,
          "catalog_effort_unsupported",
        );
      }
      const effortRes = await this.request("session/set_config_option", {
        sessionId: this.sessionId,
        configId: "effort",
        value: this.effort,
      });
      const updatedOpts: any[] = Array.isArray(effortRes?.configOptions)
        ? effortRes.configOptions
        : [];
      const confirmedEffort = updatedOpts.find((o) => o?.id === "effort")?.currentValue;
      if (String(confirmedEffort ?? "") !== this.effort) {
        throw new BackendError(
          "unsupported_parameter",
          `豆包 CLI 未确认思考档位 ${this.effort}。`,
          "catalog_effort_unsupported",
        );
      }
    }

    onStage?.("session_ready_ms");
  }

  async prompt(
    text: string,
    signal: AbortSignal | undefined,
    hooks: DoubaoAcpHooks = {},
    timeoutMs = 180_000,
  ): Promise<DoubaoAcpTurnResult> {
    if (this.activeTurn) {
      throw new BackendError(
        "doubao_turn_failed",
        "当前豆包会话已有进行中的请求。",
        "doubao_session_busy",
      );
    }
    signal?.throwIfAborted();

    let violationReject: ((err: Error) => void) | null = null;
    const violationPromise = new Promise<never>((_res, rej) => {
      violationReject = rej;
    });

    this.activeTurn = {
      content: "",
      reasoning: "",
      contentBytes: 0,
      reasoningBytes: 0,
      hooks,
      onSecurityViolation: (err) => {
        this.notify("session/cancel", { sessionId: this.sessionId });
        violationReject?.(err);
      },
      firstBodyEmitted: false,
      firstSummaryEmitted: false,
    };

    const onAbort = () => {
      this.notify("session/cancel", { sessionId: this.sessionId });
      violationReject?.(
        signal?.reason instanceof Error
          ? signal.reason
          : new BackendError("request_cancelled", "请求已取消。"),
      );
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    try {
      const rpcPromise = this.request(
        "session/prompt",
        {
          sessionId: this.sessionId,
          prompt: [{ type: "text", text }],
        },
        timeoutMs,
      );
      const res = await Promise.race([rpcPromise, violationPromise]);
      const stopReason = String(res?.stopReason ?? "");
      const content = this.activeTurn.content;
      const reasoning = this.activeTurn.reasoning;

      if (stopReason === "cancelled") {
        throw new BackendError(
          "request_cancelled",
          "豆包 CLI 请求已取消。",
          "doubao_cancelled",
        );
      }
      if (stopReason !== "end_turn") {
        throw new BackendError(
          "doubao_turn_failed",
          `豆包 CLI 未正常结束（stopReason=${stopReason || "unknown"}），未自动重发。`,
          "doubao_incomplete_response",
        );
      }
      if (!content.trim()) {
        throw new BackendError(
          "doubao_turn_failed",
          "豆包 CLI 返回了空响应，未自动重发。",
          "doubao_empty_response",
        );
      }

      return { content, reasoning, stopReason };
    } finally {
      signal?.removeEventListener("abort", onAbort);
      this.activeTurn = null;
    }
  }

  async close(): Promise<void> {
    if (!this._closed) {
      this._closed = true;
      try {
        this.proc.stdin?.end();
      } catch {
        // Ignore
      }
      try {
        if (!this.proc.killed && this.proc.exitCode === null) {
          this.proc.kill("SIGTERM");
        }
      } catch {
        // Ignore
      }
      const killTimer = setTimeout(() => {
        try {
          if (this.proc.exitCode === null) this.proc.kill("SIGKILL");
        } catch {
          // Ignore
        }
      }, 3000);
      killTimer.unref?.();
      await Promise.race([
        this.exited,
        new Promise<void>((r) => setTimeout(r, 3500)),
      ]);
      clearTimeout(killTimer);
    }
    await rm(this.cwd, { recursive: true, force: true }).catch(() => {});
  }
}

export async function runDoubaoImageBatch(options: {
  binary: string;
  model: string;
  prompt: string;
  images: { mimeType?: unknown; base64?: unknown; url?: unknown }[];
  signal?: AbortSignal;
  hooks?: DoubaoAcpHooks;
  env?: NodeJS.ProcessEnv;
  spawnFn?: DoubaoSpawnFn;
  timeoutMs?: number;
}): Promise<{ content: string; reasoning: string; usage: null }> {
  options.signal?.throwIfAborted();
  if (!Array.isArray(options.images) || options.images.length === 0) {
    throw new BackendError("unsupported_image", "未提供有效图片。");
  }

  const decoded = options.images.map(validateAndDecodeImage);
  const workDir = await mkdtemp(join(tmpdir(), "cortex-doubao-img-"));
  if (process.platform !== "win32") {
    await chmod(workDir, 0o700).catch(() => {});
  }

  let proc: ChildProcess | undefined;
  try {
    const fileNames: string[] = [];
    for (let i = 0; i < decoded.length; i++) {
      const fileName = `input-${i + 1}.${decoded[i].ext}`;
      const filePath = join(workDir, fileName);
      const fh = await open(filePath, "wx", 0o600);
      try {
        await fh.writeFile(decoded[i].buffer);
      } finally {
        await fh.close();
      }
      fileNames.push(fileName);
    }

    const fileList = fileNames.join(", ");
    const fullPrompt =
      `只用 Read 读取当前工作目录中的图片文件（${fileList}）并结合用户请求作答。禁止执行任何命令、禁止访问其他文件或目录、禁止联网搜索。如无法读取图片请只回复 UNSEEN。\n\n` +
      options.prompt;

    const env = buildDoubaoEnv(options.env);
    const resolved = resolveCliSpawn(
      options.binary,
      [
        "-C",
        workDir,
        "--model",
        options.model,
        "--permission-mode",
        "ask_always",
        "-p",
        "-",
        "--output-format",
        "stream-json",
      ],
      { env },
    );

    proc = (options.spawnFn ?? defaultSpawn)(resolved.command, resolved.args, {
      cwd: workDir,
      env,
      windowsHide: true,
    });

    const timeoutMs = options.timeoutMs ?? 180_000;
    const result = await new Promise<{
      content: string;
      reasoning: string;
      usage: null;
    }>((resolve, reject) => {
      let settled = false;
      let streamedContent = "";
      let snapshotContent = "";
      let resultContent: string | null = null;
      let sawSuccessResult = false;
      let sawErrorResult = false;
      let contentBytes = 0;
      let firstBodyEmitted = false;
      const decoder = new StringDecoder("utf8");
      let lineBuf = "";

      const finishErr = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
        try {
          if (proc && proc.exitCode === null) proc.kill("SIGTERM");
        } catch {
          // Ignore
        }
        reject(err);
      };

      const onAbort = () => {
        finishErr(
          options.signal?.reason instanceof Error
            ? options.signal.reason
            : new BackendError("request_cancelled", "识图请求已取消。"),
        );
      };
      options.signal?.addEventListener("abort", onAbort, { once: true });

      const timer = setTimeout(() => {
        finishErr(
          new BackendError(
            "upstream_timeout",
            "豆包 CLI 识图批处理超时。",
            "doubao_image_timeout",
          ),
        );
      }, timeoutMs);
      timer.unref?.();

      const processLine = (rawLine: string) => {
        let frame: any;
        try {
          frame = JSON.parse(rawLine);
        } catch {
          return;
        }
        if (!frame || typeof frame !== "object") return;

        if (frame.type === "stream_event") {
          const ev = frame.event;
          if (
            ev?.type === "content_block_delta" &&
            typeof ev?.delta?.text === "string" &&
            ev.delta.text
          ) {
            const delta = ev.delta.text;
            contentBytes += Buffer.byteLength(delta);
            if (contentBytes > resourceLimits.outputBytes) {
              finishErr(
                new BackendError(
                  "upstream_too_large",
                  "豆包 CLI 识图输出超过本机内存保护上限。",
                ),
              );
              return;
            }
            streamedContent += delta;
            if (!firstBodyEmitted) {
              firstBodyEmitted = true;
              options.hooks?.onStage?.("first_body_ms");
            }
            options.hooks?.onDelta?.(delta);
          }
          return;
        }

        if (frame.type === "assistant" && Array.isArray(frame.message?.content)) {
          const text = frame.message.content
            .filter((b: any) => b?.type === "text" && typeof b?.text === "string")
            .map((b: any) => b.text)
            .join("");
          if (text) snapshotContent = text;
          return;
        }

        if (frame.type === "result") {
          if (frame.is_error === true || frame.subtype !== "success") {
            sawErrorResult = true;
            return;
          }
          if (
            frame.result?.type === "text" &&
            typeof frame.result?.content === "string"
          ) {
            sawSuccessResult = true;
            resultContent = frame.result.content;
          }
        }
      };

      proc!.stdout?.on("data", (chunk: Buffer) => {
        lineBuf += decoder.write(chunk);
        let idx: number;
        while ((idx = lineBuf.indexOf("\n")) >= 0) {
          const line = lineBuf.slice(0, idx).replace(/\r$/, "").trim();
          lineBuf = lineBuf.slice(idx + 1);
          if (line) processLine(line);
        }
      });

      proc!.once("error", () => {
        finishErr(
          new BackendError(
            "doubao_unavailable",
            "无法启动豆包 CLI 识图子进程。",
            "doubao_image_spawn_failed",
          ),
        );
      });

      proc!.once("close", (code) => {
        const tail = (lineBuf + decoder.end()).trim();
        if (tail) processLine(tail);
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);

        if (sawErrorResult || code !== 0 || !sawSuccessResult) {
          reject(
            new BackendError(
              "doubao_turn_failed",
              "豆包 CLI 识图批处理未成功结束，未自动重发。",
              "doubao_image_failed",
            ),
          );
          return;
        }

        const finalContent =
          streamedContent || resultContent || snapshotContent || "";
        if (!finalContent.trim()) {
          reject(
            new BackendError(
              "doubao_turn_failed",
              "豆包 CLI 识图返回空内容。",
              "doubao_empty_response",
            ),
          );
          return;
        }
        // Only emit once if no streaming deltas were delivered.
        if (!streamedContent) {
          if (!firstBodyEmitted) {
            options.hooks?.onStage?.("first_body_ms");
          }
          options.hooks?.onDelta?.(finalContent);
        }
        resolve({ content: finalContent, reasoning: "", usage: null });
      });

      proc!.stdin?.end(fullPrompt, "utf8");
    });

    return result;
  } finally {
    if (proc && proc.exitCode === null) {
      try {
        proc.kill("SIGTERM");
      } catch {
        // Ignore
      }
      await new Promise<void>((r) => {
        const t = setTimeout(r, 2000);
        t.unref?.();
        proc!.once("exit", () => {
          clearTimeout(t);
          r();
        });
      });
    }
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}
