import {
  SessionCache,
  hashValue,
  isStrictPrefix,
  messageHash,
  sessionKeyFromExecution,
} from "../core/session-cache.ts";
import type { TokenUsage } from "../core/usage.ts";
import { formatModelPrompt } from "./antigravity.ts";
import {
  DoubaoAcpSession,
  runDoubaoImageBatch,
  type DoubaoSpawnFn,
} from "./doubao-acp.ts";
import {
  DoubaoClient,
  doubaoClient,
  isDoubaoExecutionEnabled,
  isDoubaoImageEnabled,
} from "./doubao-client.ts";
import { BackendError } from "./error.ts";

type SessionEntry = {
  session: DoubaoAcpSession;
  binary: string;
  clientGeneration: number;
  model: string;
  effort: string | undefined;
  prefix: string;
  hashes: string[];
};

export type DoubaoAdapterOptions = {
  idleMs?: number;
  spawnFn?: DoubaoSpawnFn;
  env?: NodeJS.ProcessEnv;
  allowExecution?: boolean;
  allowImageExecution?: boolean;
  killGraceMs?: number;
};

export class DoubaoAdapter {
  readonly id = "doubao-client";
  readonly supportsImages = true;
  readonly supportsReasoningSummary = true;
  private client: Pick<
    DoubaoClient,
    "resolveBinary" | "models" | "modelLimits"
  > & { generation?: number };
  private spawnFn?: DoubaoSpawnFn;
  private env?: NodeJS.ProcessEnv;
  private allowExecutionOverride?: boolean;
  private allowImageOverride?: boolean;
  private killGraceMs?: number;
  private idle: SessionCache<SessionEntry>;
  private active = new Set<DoubaoAcpSession>();
  sessionReuses = 0;
  sessionMisses = 0;

  constructor(
    client: Pick<
      DoubaoClient,
      "resolveBinary" | "models" | "modelLimits"
    > & { generation?: number } = doubaoClient,
    options: DoubaoAdapterOptions = {},
  ) {
    this.client = client;
    this.spawnFn = options.spawnFn;
    this.env = options.env;
    this.allowExecutionOverride = options.allowExecution;
    this.allowImageOverride = options.allowImageExecution;
    this.killGraceMs = options.killGraceMs;
    this.idle = new SessionCache<SessionEntry>({
      maxEntries: 32,
      idleMs: options.idleMs ?? 10 * 60_000,
      onEvict: (entry) => void entry.session.close().catch(() => {}),
    });
  }

  get sessionCount(): number {
    return this.idle.size + this.active.size;
  }

  modelLimits(model: string) {
    return this.client.modelLimits(model);
  }

  /**
   * Update the parked ACP session's trailing assistant message hash to the
   * canonical client-visible message (stripped text or structured tool_calls
   * with IDs) after upper-layer toolProtocol parsing succeeds.
   */
  commitSessionHistory(
    execution: any,
    assistantMessage: {
      role: "assistant";
      content: string;
      tool_calls?: any[];
    },
  ): boolean {
    const key = sessionKeyFromExecution(execution);
    if (!key) return false;
    const entry = this.idle.take(key);
    if (!entry) return false;
    if (entry.hashes.length > 0) {
      entry.hashes[entry.hashes.length - 1] = messageHash(assistantMessage);
    }
    this.idle.park(key, entry);
    return true;
  }

  async dispose(): Promise<void> {
    const all = [
      ...this.active,
      ...this.idle.clear().map((entry) => entry.session),
    ];
    this.active.clear();
    await Promise.allSettled(all.map((s) => s.close()));
  }

  async complete(
    model: string,
    messages: any[],
    signal?: AbortSignal,
    options: any = {},
  ): Promise<{ content: string; reasoning: string; usage: TokenUsage | null }> {
    signal?.throwIfAborted();
    if (options.media?.length) {
      throw new BackendError(
        "unsupported_media",
        "豆包 CLI 暂不支持音频、视频或 PDF 二进制附件。",
      );
    }

    const hasImages = Array.isArray(options.images) && options.images.length > 0;
    const env = this.env ?? process.env;
    const executionEnabled =
      this.allowExecutionOverride ?? isDoubaoExecutionEnabled(env);
    const imageEnabled =
      this.allowImageOverride ?? isDoubaoImageEnabled(env);

    if (hasImages && !imageEnabled) {
      throw new BackendError(
        "doubao_image_disabled",
        "豆包 CLI 识图批处理默认关闭（待单独验证受限只读方案）。请在确认隔离条件后设置 CORTEX_DOUBAO_IMAGE=1 再启用。",
        "doubao_image_disabled",
      );
    }
    if (!hasImages && !executionEnabled) {
      throw new BackendError(
        "doubao_execution_disabled",
        "豆包 CLI 执行路径尚未授权：请在管理台「渠道管理 → 客户端」点击「一键授权」（或确认隔离条件后设置 CORTEX_DOUBAO_EXECUTION=1）。",
        "doubao_execution_disabled",
      );
    }

    const binary = this.client.resolveBinary();
    const catalog = await this.client.models();
    signal?.throwIfAborted();

    const selected = catalog.find((m) => m.id === model);
    if (!selected) {
      throw new BackendError(
        "model_unavailable",
        "所选模型不在豆包 CLI 当前账号目录中，请刷新目录。",
        "model_missing_from_catalog",
      );
    }
    if (
      options.effort !== undefined &&
      selected.efforts.length > 0 &&
      !selected.efforts.includes(String(options.effort))
    ) {
      throw new BackendError(
        "unsupported_parameter",
        `当前豆包模型不支持思考档位 ${options.effort}。`,
        "catalog_effort_unsupported",
      );
    }

    // Isolated image batch channel: never mixed or auto-switched with ACP.
    if (hasImages) {
      if (!selected.capabilities?.images || selected.isAuto) {
        throw new BackendError(
          "unsupported_image",
          "该豆包模型未验证或未启用识图批处理能力，请改用已验证的识图模型。",
          "catalog_image_unsupported",
        );
      }
      const prompt = formatModelPrompt(messages, "", options.responseProtocol);
      return runDoubaoImageBatch({
        binary,
        model,
        effort: options.effort,
        prompt,
        images: options.images,
        signal,
        env,
        spawnFn: this.spawnFn,
        killGraceMs: this.killGraceMs,
        hooks: {
          onDelta: options.onDelta,
          onReasoning: options.onReasoning,
          onStage: options.onStage,
          reasoningSummary: options.reasoningSummary,
        },
      });
    }

    // Pure text channel: ACP v1 with strict session reuse rules.
    const core =
      options.responseProtocol && messages.length >= 2
        ? messages.slice(1, -1)
        : messages;
    const hashes = core.map(messageHash);
    const prefix = hashValue(options.responseProtocol?.prefixInstruction ?? "");
    const key = sessionKeyFromExecution(options.execution);
    const clientGeneration = this.client.generation ?? 0;

    const maxAttempts = options.responseProtocol ? 3 : 1;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      let entry: SessionEntry | undefined;
      let session: DoubaoAcpSession | undefined;
      let clean = false;
      let exposedOutput = false;

      try {
        if (key) {
          entry = this.idle.take(key);
          if (
            entry &&
            (attempt > 0 ||
              entry.session.closed ||
              entry.binary !== binary ||
              entry.clientGeneration !== clientGeneration ||
              entry.model !== model ||
              entry.effort !== options.effort ||
              entry.prefix !== prefix ||
              options.responseProtocol?.repair ||
              !isStrictPrefix(entry.hashes, hashes))
          ) {
            await entry.session.close();
            entry = undefined;
          }
        }

        const reusing = Boolean(entry);
        if (reusing) this.sessionReuses++;
        else this.sessionMisses++;

        signal?.throwIfAborted();
        session =
          entry?.session ??
          (await DoubaoAcpSession.open({
            binary,
            model,
            effort: options.effort,
            env,
            spawnFn: this.spawnFn,
            onStage: options.onStage,
            signal,
            killGraceMs: this.killGraceMs,
          }));
        this.active.add(session);

        const turnMessages =
          reusing && entry ? core.slice(entry.hashes.length) : messages;
        const note = options.responseProtocol
          ? attempt > 0
            ? "\nCRITICAL CORRECTION: Your previous attempt was aborted because it invoked a built-in CLI tool. Built-in CLI tools (Read, Bash, Write, Edit, Glob, Grep, etc.) are strictly disabled. Wrap tool calls strictly inside <gateway_result_...>JSON</gateway_result_...> (never bare JSON), or plain text inside <gateway_text_...>...</gateway_text_...>."
            : "\nNote: Native/built-in CLI tools are disabled; wrap client calls strictly in <gateway_result_...>JSON</gateway_result_...> (never bare JSON)."
          : "";
        const prompt = formatModelPrompt(
          turnMessages,
          note,
          options.responseProtocol,
        );

        const result = await session.prompt(prompt, signal, {
          onDelta: (chunk) => {
            exposedOutput = true;
            options.onDelta?.(chunk);
          },
          onReasoning: (chunk) => {
            exposedOutput = true;
            options.onReasoning?.(chunk);
          },
          onStage: options.onStage,
          reasoningSummary: options.reasoningSummary,
        });

        clean = true;
        if (key && !session.closed) {
          const assistantHash = messageHash({
            role: "assistant",
            content: result.content,
          });
          this.idle.park(key, {
            session,
            binary,
            clientGeneration,
            model,
            effort: options.effort,
            prefix,
            hashes: [...hashes, assistantHash],
          });
        }

        return {
          content: result.content,
          reasoning: result.reasoning,
          usage: null,
        };
      } catch (err: any) {
        const canRecoverToolBlock =
          attempt + 1 < maxAttempts &&
          !exposedOutput &&
          !signal?.aborted &&
          err instanceof BackendError &&
          err.code === "doubao_native_tool_blocked";
        if (canRecoverToolBlock) {
          continue;
        }
        throw err;
      } finally {
        if (session) {
          this.active.delete(session);
          if (!clean || !key) {
            await session.close();
          }
        }
      }
    }
    throw new BackendError("doubao_turn_failed", "豆包 CLI 未能完成本轮请求。");
  }
}
