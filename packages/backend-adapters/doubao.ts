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
import { DoubaoClient, doubaoClient } from "./doubao-client.ts";
import { BackendError } from "./error.ts";

type SessionEntry = {
  session: DoubaoAcpSession;
  binary: string;
  model: string;
  effort: string | undefined;
  prefix: string;
  hashes: string[];
};

export class DoubaoAdapter {
  readonly id = "doubao-client";
  readonly supportsImages = true;
  readonly supportsReasoningSummary = true;
  private client: Pick<
    DoubaoClient,
    "resolveBinary" | "models" | "modelLimits"
  >;
  private spawnFn?: DoubaoSpawnFn;
  private idle: SessionCache<SessionEntry>;
  private active = new Set<DoubaoAcpSession>();

  constructor(
    client: Pick<
      DoubaoClient,
      "resolveBinary" | "models" | "modelLimits"
    > = doubaoClient,
    options: { idleMs?: number; spawnFn?: DoubaoSpawnFn } = {},
  ) {
    this.client = client;
    this.spawnFn = options.spawnFn;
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

    const binary = this.client.resolveBinary();
    const catalog = await this.client.models();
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
    if (Array.isArray(options.images) && options.images.length > 0) {
      const prompt = formatModelPrompt(messages, "", options.responseProtocol);
      return runDoubaoImageBatch({
        binary,
        model,
        prompt,
        images: options.images,
        signal,
        spawnFn: this.spawnFn,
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

    let entry: SessionEntry | undefined;
    let session: DoubaoAcpSession | undefined;
    let clean = false;

    try {
      if (key) {
        entry = this.idle.take(key);
        if (
          entry &&
          (entry.session.closed ||
            entry.binary !== binary ||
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
      session =
        entry?.session ??
        (await DoubaoAcpSession.open({
          binary,
          model,
          effort: options.effort,
          spawnFn: this.spawnFn,
          onStage: options.onStage,
        }));
      this.active.add(session);

      const turnMessages =
        reusing && entry ? core.slice(entry.hashes.length) : messages;
      const prompt = formatModelPrompt(
        turnMessages,
        "",
        reusing ? undefined : options.responseProtocol,
      );

      const result = await session.prompt(prompt, signal, {
        onDelta: options.onDelta,
        onReasoning: options.onReasoning,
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
    } finally {
      if (session) {
        this.active.delete(session);
        if (!clean || !key) {
          await session.close();
        }
      }
    }
  }
}
