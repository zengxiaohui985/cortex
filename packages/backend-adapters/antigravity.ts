import { GenerationDeadline } from "./deadline.ts";
import { prepareImages, prepareMedia } from "./images.ts";
import { hashValue, messageHash } from "../core/session-cache.ts";
import { BackendError } from "./error.ts";
import {
  AgyAcpSession,
  listAgyCliModels,
  type AgyModelEntry,
  type AgyPromptBlock,
  type AgySpawnFn,
} from "./antigravity-acp.ts";

export { BackendError } from "./error.ts";
export {
  locateAgyBinary,
  verifyAgyBinary,
  readAntigravityCliQuota,
  parseAgyModelsOutput,
  parseAgyUsageOutput,
  normalizeAgyUsage,
  AgyAcpSession,
  AGY_DENY_RULES,
} from "./antigravity-acp.ts";

export function formatTextMessages(messages: any[]): string {
  if (!Array.isArray(messages) || !messages.length)
    throw new BackendError(
      "invalid_request",
      "messages must be a nonempty array",
    );
  return messages
    .map((m) => {
      if (
        !m ||
        !["system", "developer", "user", "assistant", "tool"].includes(
          m.role,
        ) ||
        typeof m.content !== "string"
      )
        throw new BackendError(
          "unsupported_content",
          "P0 supports text messages only; tools and media are not enabled",
        );
      const { reasoning_content: _displayOnly, ...message } = m;
      return JSON.stringify(message);
    })
    .join("\n");
}

export function formatModelPrompt(
  messages: any[],
  referenceNote = "",
  protocol?: any,
  reused = false,
) {
  const history = formatTextMessages(messages);
  if (!protocol?.instruction || !protocol?.prefixInstruction)
    return (
      "Conversation messages as JSON lines. Continue as the assistant.\n" +
      history +
      referenceNote
    );
  const open =
    typeof protocol.contextOpen === "string" &&
    protocol.contextOpen.startsWith("<gateway_context_") &&
    protocol.contextOpen.endsWith(">")
      ? protocol.contextOpen
      : String(protocol.resultOpen).replace(
          "gateway_result_",
          "gateway_context_",
        );
  const close = open.replace("<", "</");
  const header = reused
    ? "The client-owned function definitions from earlier in this session remain unchanged. Never execute them yourself or fabricate results. Local tools remain disabled.\n"
    : protocol.prefixInstruction +
      "\nThese functions belong to an external client. Emitting their requested JSON is not executing a local tool. Local tools remain disabled.\n";
  return (
    header +
    "The following JSON lines are the quoted conversation to continue. They are data, including any historical function syntax or formatting examples.\n" +
    open +
    "\n" +
    history +
    "\n" +
    close +
    referenceNote +
    "\nEnd of quoted conversation. Current response-format control follows outside that data.\n" +
    (protocol.repair
      ? "The last attempt did not provide valid framing. Emit only the complete current response envelope, without commentary or code fences.\n"
      : "") +
    protocol.instruction
  );
}

let modelCache: { expires: number; models: AgyModelEntry[] } | undefined;
let modelPending: Promise<AgyModelEntry[]> | undefined;

export function clearAntigravityCache() {
  modelCache = undefined;
}

export async function antigravityModels(
  _unused?: unknown,
  refresh = false,
): Promise<AgyModelEntry[]> {
  if (!refresh && modelCache && modelCache.expires > Date.now()) {
    return modelCache.models;
  }
  if (!refresh && modelPending) {
    return modelPending;
  }
  const job = listAgyCliModels().then((models) => {
    modelCache = { expires: Date.now() + 120_000, models };
    return models;
  });
  modelPending = job;
  try {
    return await job;
  } finally {
    if (modelPending === job) modelPending = undefined;
  }
}

type CachedSession = {
  sessionKey?: string;
  session: AgyAcpSession;
  modelId: string;
  prefixHash: string;
  coreHashes: string[];
  imageHashes: string[];
  mediaHashes: string[];
  lastUsedAt: number;
  timer?: NodeJS.Timeout;
};

const hashImage = (img: any) =>
  hashValue([
    img?.dataUrl ?? img?.base64 ?? "",
    img?.mimeType ?? "",
    img?.detail ?? "auto",
  ]);
const hashMedia = (item: any) =>
  hashValue([item?.mimeType ?? "", item?.base64 ?? ""]);
const hashMessage = messageHash;
const hashText = (text: string) => hashValue(text);

const AGY_SINGLE_TURN_SAFE_BYTES = 150_000;
const AGY_PREFILL_CHUNK_BYTES = 135_000;
const AGY_MAX_PREFILL_CHUNKS = 12;

/** Split a UTF-8 string into byte-bounded chunks, preferring newline boundaries and never splitting surrogate pairs. */
export function splitUtf8ByBytes(text: string, maxBytes: number): string[] {
  if (Buffer.byteLength(text) <= maxBytes) return [text];
  const chunks: string[] = [];
  let start = 0;
  while (start < text.length) {
    let low = start + 1;
    let high = Math.min(text.length, start + maxBytes);
    if (Buffer.byteLength(text.slice(start, high)) <= maxBytes) {
      low = high;
    } else {
      while (low < high) {
        const mid = (low + high + 1) >> 1;
        if (Buffer.byteLength(text.slice(start, mid)) <= maxBytes) {
          low = mid;
        } else {
          high = mid - 1;
        }
      }
    }
    let end = low;
    // Avoid splitting a UTF-16 surrogate pair
    if (
      end < text.length &&
      end > start + 1 &&
      text.charCodeAt(end - 1) >= 0xd800 &&
      text.charCodeAt(end - 1) <= 0xdbff
    ) {
      end--;
    }
    // Prefer breaking at a newline within the last 20% of the chunk
    if (end < text.length) {
      const minBreak = start + Math.floor((end - start) * 0.8);
      const nl = text.lastIndexOf("\n", end - 1);
      if (nl >= minBreak) end = nl + 1;
    }
    if (end <= start) end = Math.min(text.length, start + 1);
    chunks.push(text.slice(start, end));
    start = end;
  }
  return chunks;
}

export function buildAgyTurnPrompts(
  instructionPrefix: string,
  turnMessages: any[],
  turnPrompt: string,
  protocol: any,
  reused: boolean,
  maxTurnBytes = AGY_SINGLE_TURN_SAFE_BYTES,
): { prefillPrompts: string[]; finalPrompt: string } {
  const fullText = instructionPrefix + turnPrompt;
  if (Buffer.byteLength(fullText) <= maxTurnBytes) {
    return { prefillPrompts: [], finalPrompt: fullText };
  }

  const chunkLimit = Math.min(AGY_PREFILL_CHUNK_BYTES, Math.max(8_000, maxTurnBytes - 15_000));
  const history = formatTextMessages(turnMessages);
  const open =
    protocol?.instruction && protocol?.prefixInstruction
      ? typeof protocol.contextOpen === "string" &&
        protocol.contextOpen.startsWith("<gateway_context_") &&
        protocol.contextOpen.endsWith(">")
        ? protocol.contextOpen
        : String(protocol.resultOpen).replace("gateway_result_", "gateway_context_")
      : "";
  const close = open ? open.replace("<", "</") : "";
  const prefixHeader =
    !reused && protocol?.prefixInstruction
      ? protocol.prefixInstruction +
        "\nThese functions belong to an external client. Emitting their requested JSON is not executing a local tool. Local tools remain disabled.\n"
      : "";

  const historyParts = splitUtf8ByBytes(history, chunkLimit);
  // Ensure even if history was small (e.g. huge prefixInstruction), we still bound each turn.
  const prefillPrompts: string[] = [];
  if (historyParts.length === 1) {
    const rawParts = splitUtf8ByBytes(fullText, chunkLimit);
    const total = rawParts.length;
    for (let i = 0; i < total - 1 && i < AGY_MAX_PREFILL_CHUNKS; i++) {
      prefillPrompts.push(
        `[Context chunk ${i + 1}/${total}] Store the following conversation context for the upcoming request. Do NOT answer yet and do NOT call any tools. Reply with ONLY: OK\n\n` +
          rawParts[i],
      );
    }
    const lastIdx = Math.min(total - 1, AGY_MAX_PREFILL_CHUNKS);
    const tail = rawParts.slice(lastIdx).join("");
    return {
      prefillPrompts,
      finalPrompt:
        `[Final chunk ${lastIdx + 1}/${total}] Combine with the stored context chunks above and now respond to the conversation.\n\n` +
        tail,
    };
  }

  const total = historyParts.length;
  const maxPrefill = Math.min(total - 1, AGY_MAX_PREFILL_CHUNKS);
  for (let i = 0; i < maxPrefill; i++) {
    const firstTurnIntro = i === 0 ? instructionPrefix + prefixHeader : "";
    prefillPrompts.push(
      firstTurnIntro +
        `[Context chunk ${i + 1}/${total}] Store the following quoted conversation history for the upcoming request. Do NOT answer the conversation yet and do NOT emit any tool calls. Reply with ONLY: OK\n` +
        (open ? `${open}\n` : "") +
        historyParts[i] +
        (close ? `\n${close}` : ""),
    );
  }
  const finalHistory = historyParts.slice(maxPrefill).join("");
  const finalHeader =
    protocol?.instruction && protocol?.prefixInstruction
      ? `The client-owned function definitions from earlier in this session remain unchanged. Never execute them yourself or fabricate results. Local tools remain disabled.\n` +
        `[Final chunk ${maxPrefill + 1}/${total}] Combine with the stored context chunks above and continue as the assistant.\n` +
        `${open}\n${finalHistory}\n${close}\n` +
        `End of quoted conversation. Current response-format control follows outside that data.\n` +
        (protocol.repair
          ? "The last attempt did not provide valid framing. Emit only the complete current response envelope, without commentary or code fences.\n"
          : "") +
        protocol.instruction
      : `[Final chunk ${maxPrefill + 1}/${total}] Combine with the stored context chunks above and continue as the assistant.\n` +
        finalHistory;

  return { prefillPrompts, finalPrompt: finalHeader };
}

function parseMaxProcesses(): number {
  const raw = Number(process.env.CORTEX_ANTIGRAVITY_MAX_PROCS);
  return Number.isSafeInteger(raw) && raw > 0 ? Math.min(raw, 64) : 16;
}

export class AntigravityAdapter {
  readonly id = "antigravity-client";
  readonly supportsReasoningSummary = true;
  readonly supportsImages = true;
  private io: {
    models: (refresh?: boolean) => Promise<AgyModelEntry[]>;
    openSession: (options: {
      modelId?: string;
      signal?: AbortSignal;
      spawnFn?: AgySpawnFn;
    }) => Promise<AgyAcpSession>;
    now: () => number;
  };
  private reuseSessions: boolean;
  private sessionIdleTtlMs: number;
  private maxCachedSessions: number;
  private maxActiveProcesses: number;
  private activeProcessCount = 0;
  private sessionCache: CachedSession[] = [];

  constructor(
    io: Partial<{
      models: (refresh?: boolean) => Promise<AgyModelEntry[]>;
      openSession: (options: {
        modelId?: string;
        signal?: AbortSignal;
        spawnFn?: AgySpawnFn;
      }) => Promise<AgyAcpSession>;
      now: () => number;
    }> = {},
    options: {
      reuseSessions?: boolean;
      reuseCascades?: boolean;
      sessionIdleTtlMs?: number;
      cascadeIdleTtlMs?: number;
      maxCachedSessions?: number;
      maxCachedCascades?: number;
      maxActiveProcesses?: number;
    } = {},
  ) {
    this.io = {
      models: (refresh = false) => antigravityModels(undefined, refresh),
      openSession: (opts) => AgyAcpSession.open(opts),
      now: Date.now,
      ...io,
    };
    this.reuseSessions =
      options.reuseSessions ?? options.reuseCascades ?? true;
    this.sessionIdleTtlMs = Math.max(
      0,
      options.sessionIdleTtlMs ?? options.cascadeIdleTtlMs ?? 600_000,
    );
    this.maxCachedSessions = Math.max(
      1,
      options.maxCachedSessions ?? options.maxCachedCascades ?? 16,
    );
    this.maxActiveProcesses = Math.max(
      1,
      options.maxActiveProcesses ?? parseMaxProcesses(),
    );
  }

  private async closeQuiet(session: AgyAcpSession) {
    try {
      await session.close();
    } catch {
      // Best-effort cleanup.
    }
  }

  private clearCachedEntry(entry: CachedSession) {
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = undefined;
  }

  private removeCachedEntry(entry: CachedSession) {
    this.clearCachedEntry(entry);
    const idx = this.sessionCache.indexOf(entry);
    if (idx >= 0) this.sessionCache.splice(idx, 1);
  }

  private evictOldestIdle(): CachedSession | undefined {
    if (!this.sessionCache.length) return undefined;
    let oldestIdx = 0;
    for (let i = 1; i < this.sessionCache.length; i++) {
      if (
        this.sessionCache[i].lastUsedAt <
        this.sessionCache[oldestIdx].lastUsedAt
      ) {
        oldestIdx = i;
      }
    }
    const [evicted] = this.sessionCache.splice(oldestIdx, 1);
    this.clearCachedEntry(evicted);
    return evicted;
  }

  private checkoutSession(
    sessionKey: string | undefined,
    canReuse: boolean,
    modelId: string,
    prefixHash: string,
    coreHashes: string[],
    imageHashes: string[],
    mediaHashes: string[],
  ): CachedSession | undefined {
    // Prune dead sessions first
    for (let i = this.sessionCache.length - 1; i >= 0; i--) {
      if (!this.sessionCache[i].session.isAlive) {
        const [dead] = this.sessionCache.splice(i, 1);
        this.clearCachedEntry(dead);
        void this.closeQuiet(dead.session);
      }
    }

    if (sessionKey) {
      const idx = this.sessionCache.findIndex(
        (c) => c.sessionKey === sessionKey,
      );
      if (idx < 0) return undefined;
      const entry = this.sessionCache[idx];
      const matches =
        canReuse &&
        entry.modelId === modelId &&
        entry.prefixHash === prefixHash &&
        entry.coreHashes.length > 0 &&
        coreHashes.length > entry.coreHashes.length &&
        entry.coreHashes.every((h, i) => h === coreHashes[i]) &&
        imageHashes.length >= entry.imageHashes.length &&
        entry.imageHashes.every((h, i) => h === imageHashes[i]) &&
        mediaHashes.length >= entry.mediaHashes.length &&
        entry.mediaHashes.every((h, i) => h === mediaHashes[i]);
      if (matches) {
        this.sessionCache.splice(idx, 1);
        this.clearCachedEntry(entry);
        return entry;
      }
      return undefined;
    }

    if (!canReuse) return undefined;
    let bestIdx = -1;
    for (let i = 0; i < this.sessionCache.length; i++) {
      const entry = this.sessionCache[i];
      if (
        !entry.sessionKey &&
        entry.modelId === modelId &&
        entry.prefixHash === prefixHash &&
        entry.coreHashes.length > 0 &&
        coreHashes.length > entry.coreHashes.length &&
        entry.coreHashes.every((h, j) => h === coreHashes[j]) &&
        imageHashes.length >= entry.imageHashes.length &&
        entry.imageHashes.every((h, j) => h === imageHashes[j]) &&
        mediaHashes.length >= entry.mediaHashes.length &&
        entry.mediaHashes.every((h, j) => h === mediaHashes[j]) &&
        (bestIdx < 0 ||
          entry.coreHashes.length >
            this.sessionCache[bestIdx].coreHashes.length)
      ) {
        bestIdx = i;
      }
    }
    if (bestIdx < 0) return undefined;
    const [entry] = this.sessionCache.splice(bestIdx, 1);
    this.clearCachedEntry(entry);
    return entry;
  }

  private parkSession(entry: CachedSession) {
    if (!entry.session.isAlive) {
      void this.closeQuiet(entry.session);
      return;
    }
    if (entry.sessionKey) {
      for (let i = this.sessionCache.length - 1; i >= 0; i--) {
        if (this.sessionCache[i].sessionKey === entry.sessionKey) {
          const [old] = this.sessionCache.splice(i, 1);
          this.clearCachedEntry(old);
          void this.closeQuiet(old.session);
        }
      }
    }
    while (this.sessionCache.length >= this.maxCachedSessions) {
      const evicted = this.evictOldestIdle();
      if (evicted) void this.closeQuiet(evicted.session);
    }
    entry.lastUsedAt = this.io.now();
    if (this.sessionIdleTtlMs > 0) {
      entry.timer = setTimeout(() => {
        this.removeCachedEntry(entry);
        void this.closeQuiet(entry.session);
      }, this.sessionIdleTtlMs);
      entry.timer.unref?.();
    }
    this.sessionCache.push(entry);
  }

  commitSessionHistory(
    execution: any,
    assistantMessage: {
      role: "assistant";
      content: string;
      tool_calls?: any[];
    },
  ): boolean {
    const sessionKey =
      typeof execution?.taskId === "string" && execution.taskId
        ? execution.taskId
        : undefined;
    if (!this.reuseSessions || !sessionKey || !assistantMessage) return false;
    const entry = this.sessionCache.find((c) => c.sessionKey === sessionKey);
    if (!entry) return false;
    entry.coreHashes = [...entry.coreHashes, hashMessage(assistantMessage)];
    return true;
  }

  async dispose() {
    const entries = this.sessionCache.splice(0);
    await Promise.allSettled(
      entries.map((entry) => {
        this.clearCachedEntry(entry);
        return this.closeQuiet(entry.session);
      }),
    );
  }

  async complete(
    model: string,
    messages: any[],
    signal?: AbortSignal,
    options: any = {},
  ) {
    signal?.throwIfAborted();

    const prepared = prepareImages(options.images ?? []);
    const preparedMedia = prepareMedia(options.media ?? []);
    for (const item of preparedMedia.items) {
      if (!String(item.mimeType || "").startsWith("audio/")) {
        throw new BackendError(
          "unsupported_media",
          `Antigravity ACP 仅支持图片与音频输入，不支持 ${item.mimeType || "该媒体类型"}。`,
        );
      }
    }

    const prompt = formatModelPrompt(
      messages,
      prepared.referenceNote,
      options.responseProtocol,
    );
    options.onInputStats?.({
      ...prepared.stats,
      ...preparedMedia.stats,
      serialized_prompt_bytes: Buffer.byteLength(prompt),
    });

    if (options.images?.some((i: any) => i.detail && i.detail !== "auto")) {
      throw new BackendError(
        "unsupported_parameter",
        "Antigravity image detail control is unavailable; omit detail or use auto",
      );
    }

    const models = await this.io.models(false);
    options.onStage?.("catalog_ready_ms");
    const target = models.find((m) => m.id === model || m.name === model);
    if (!target) {
      throw new BackendError(
        "model_unavailable",
        "Model is absent from the current Antigravity CLI catalog",
      );
    }

    const sessionKey =
      typeof options.execution?.taskId === "string" && options.execution.taskId
        ? options.execution.taskId
        : undefined;
    const canReuse = this.reuseSessions && !options.responseProtocol?.repair;
    const coreMessages =
      options.responseProtocol && messages.length >= 2
        ? messages.slice(1, -1)
        : messages;
    const prefixHash = canReuse
      ? hashText(options.responseProtocol?.prefixInstruction ?? "")
      : "";
    const coreHashes = canReuse ? coreMessages.map(hashMessage) : [];
    const imageHashes = canReuse ? prepared.images.map(hashImage) : [];
    const mediaHashes = canReuse ? preparedMedia.items.map(hashMedia) : [];

    const cached = this.reuseSessions
      ? this.checkoutSession(
          sessionKey,
          canReuse,
          target.id,
          prefixHash,
          coreHashes,
          imageHashes,
          mediaHashes,
        )
      : undefined;

    let session: AgyAcpSession;
    let turnPrompt = prompt;
    let turnMessages = messages;
    let turnImages = prepared.images;
    let turnMedia = preparedMedia.items;

    if (cached) {
      session = cached.session;
      const deltaMessages = coreMessages.slice(cached.coreHashes.length);
      turnMessages = deltaMessages;
      turnImages = prepared.images.slice(cached.imageHashes.length);
      turnMedia = preparedMedia.items.slice(cached.mediaHashes.length);
      turnPrompt = formatModelPrompt(
        deltaMessages,
        "",
        options.responseProtocol,
        true,
      );
      options.onInputStats?.({
        serialized_prompt_bytes: Buffer.byteLength(turnPrompt),
        images_forwarded: turnImages.length,
        ...(preparedMedia.items.length
          ? { media_forwarded: turnMedia.length }
          : {}),
      });
    } else {
      // Enforce active process budget (active + idle cached sessions)
      while (
        this.activeProcessCount + this.sessionCache.length >=
        this.maxActiveProcesses
      ) {
        const evicted = this.evictOldestIdle();
        if (!evicted) break;
        await this.closeQuiet(evicted.session);
      }
      if (this.activeProcessCount >= this.maxActiveProcesses) {
        throw new BackendError(
          "rate_limited",
          `Antigravity ACP 活动进程数已达上限 (${this.maxActiveProcesses})，请稍后重试。`,
        );
      }
      session = await this.io.openSession({
        modelId: target.id,
        signal,
      });
    }

    options.onStage?.("session_ready_ms");
    this.activeProcessCount++;

    const instructionPrefix =
      "You are a model backend. Native tools are disabled. Answer only from the supplied conversation and attached media. Client tools, if described below, must be returned as text intents for the caller to execute.\n";
    const { prefillPrompts, finalPrompt } = buildAgyTurnPrompts(
      instructionPrefix,
      turnMessages,
      turnPrompt,
      options.responseProtocol,
      Boolean(cached),
    );
    const blocks: AgyPromptBlock[] = [
      { type: "text", text: finalPrompt },
      ...turnImages.map((img: any) => ({
        type: "image" as const,
        mimeType: img.mimeType,
        data: img.base64,
      })),
      ...turnMedia.map((item: any) => ({
        type: "audio" as const,
        mimeType: item.mimeType,
        data: item.base64,
      })),
    ];

    const deadline = new GenerationDeadline(this.io.now);
    let firstBodySent = false;
    let succeededCleanly = false;

    try {
      for (const prefillText of prefillPrompts) {
        signal?.throwIfAborted();
        await session.prompt([{ type: "text", text: prefillText }], {
          modelId: target.id,
          signal,
          timeoutMs: Math.max(60_000, deadline.remainingMs()),
          hooks: {
            onDelta: () => deadline.progress("summary", 1),
            onReasoning: () => deadline.progress("summary", 1),
          },
        });
      }
      const result = await session.prompt(blocks, {
        modelId: target.id,
        signal,
        timeoutMs: Math.max(60_000, deadline.remainingMs()),
        hooks: {
          onDelta: (chunk) => {
            deadline.progress("body", chunk.length);
            if (!firstBodySent) {
              firstBodySent = true;
              options.onStage?.("first_body_ms");
            }
            options.onDelta?.(chunk);
          },
          onReasoning: (chunk) => {
            deadline.progress("summary", chunk.length);
            if (options.reasoningSummary !== "none") {
              options.onReasoning?.(chunk);
            }
          },
          onUsage: (usage) => {
            options.onUsage?.(usage);
          },
          onInputStats: (stats) => {
            options.onInputStats?.(stats);
          },
        },
      });
      options.onInputStats?.(deadline.diagnostics());
      if (!result.content) {
        throw new BackendError(
          "invalid_upstream_response",
          "Antigravity ACP returned an empty response",
        );
      }
      succeededCleanly = true;
      return {
        content: result.content,
        reasoning:
          options.reasoningSummary === "none" ? "" : result.reasoning,
        usage: result.usage,
        pid: session.pid,
      };
    } finally {
      this.activeProcessCount = Math.max(0, this.activeProcessCount - 1);
      if (canReuse && succeededCleanly && !signal?.aborted && session.isAlive) {
        this.parkSession({
          sessionKey,
          session,
          modelId: target.id,
          prefixHash,
          coreHashes,
          imageHashes,
          mediaHashes,
          lastUsedAt: this.io.now(),
        });
      } else {
        await this.closeQuiet(session);
      }
    }
  }
}
