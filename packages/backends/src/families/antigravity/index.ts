import { createHash, randomBytes } from "node:crypto";
import {
  CortexError,
  type AuthStatus,
  type Backend,
  type BackendAdmin,
  type CanonicalEvent,
  type CanonicalMessage,
  type ChannelDescriptor,
  type ChannelQuota,
  type ModelDescriptor,
  type ProbeResult,
  type ResolvedBackendRequest,
  type UsageInfo,
} from "@cortex/contracts";
import {
  buildToolEnvelopeSystemPrompt,
  detectDegenerateLoop,
  parseToolEnvelopeResponse,
} from "@cortex/protocol";
import { SwrCache } from "@cortex/contracts";
import { appendDebugTrace, createFrameCollector } from "../../shared/debug-trace.ts";
import {
  SessionCache,
  canonicalMessageHash,
  isStrictPrefix,
} from "../../shared/session-cache.ts";
import {
  AgyAcpSession,
  checkAgyLoginStatus,
  discoverAgyCli,
  fetchAgyCliQuota,
  groupAgyModelsToDescriptors,
  listAgyCliModels,
  splitUtf8ByBytes,
  type AgyAcpSessionLike,
  type AgyLoginStatus,
  type AgyPromptBlock,
  type AgyRawModelEntry,
} from "./acp-runtime.ts";

export interface AntigravityBackendOptions {
  cliPath?: string;
  traceFile?: string;
  sessionFactory?: (opts: {
    modelId?: string;
    signal?: AbortSignal;
  }) => Promise<AgyAcpSessionLike>;
  checkLoginFn?: (cliPath?: string) => Promise<AgyLoginStatus>;
  fetchQuotaFn?: (cliPath?: string) => Promise<ChannelQuota>;
  listModelsFn?: (cliPath?: string) => Promise<AgyRawModelEntry[]>;
  sessionIdleMs?: number;
  maxCachedSessions?: number;
  maxActiveProcesses?: number;
}

interface AntigravitySessionEntry {
  session: AgyAcpSessionLike;
  model: string;
  systemHash: string;
  msgHashes: string[];
  nonce: string;
}

const DEFAULT_SESSION_IDLE_MS = 5 * 60_000;
const DEFAULT_MAX_CACHED_SESSIONS = 6;
const DEFAULT_MAX_ACTIVE_PROCESSES = 8;
const AGY_SINGLE_TURN_SAFE_BYTES = 150_000;
const AGY_PREFILL_CHUNK_BYTES = 135_000;
const AGY_MAX_PREFILL_CHUNKS = 12;

function sha256(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

function extractText(content: CanonicalMessage["content"]): string {
  if (typeof content === "string") return content;
  return content
    .filter((p) => p.type === "text" && p.text)
    .map((p) => p.text!)
    .join("");
}

function extractImages(
  messages: CanonicalMessage[],
): Array<{ type: "image"; data: string; mimeType: string }> {
  const out: Array<{ type: "image"; data: string; mimeType: string }> = [];
  for (const m of messages) {
    if (typeof m.content === "string") continue;
    for (const p of m.content) {
      if (p.type !== "image_url" || !p.imageUrl) continue;
      const match = /^data:([^;,]+);base64,([A-Za-z0-9+/=]+)$/.exec(p.imageUrl.trim());
      if (match) {
        out.push({ type: "image", mimeType: match[1], data: match[2] });
      }
    }
  }
  return out;
}

function formatMessagesForPrompt(messages: CanonicalMessage[]): string {
  const parts: string[] = [];
  for (const m of messages) {
    if (m.role === "system" || m.role === "developer") continue;
    const text = extractText(m.content);
    if (m.role === "user") {
      parts.push(`User:\n${text}`);
    } else if (m.role === "assistant") {
      if (m.toolCalls?.length) {
        parts.push(
          `Assistant tool calls:\n${JSON.stringify(
            m.toolCalls.map((tc) => ({ id: tc.id, name: tc.name, arguments: tc.arguments })),
          )}${text ? `\n${text}` : ""}`,
        );
      } else {
        parts.push(`Assistant:\n${text}`);
      }
    } else if (m.role === "tool") {
      parts.push(`Tool result${m.toolCallId ? ` (${m.toolCallId})` : ""}:\n${text}`);
    }
  }
  return parts.join("\n\n");
}

function buildPromptText(opts: {
  systemText: string;
  messages: CanonicalMessage[];
  incremental: boolean;
  toolEnvelopePrompt?: string;
  nonce?: string;
  hasTools?: boolean;
}): string {
  const sections: string[] = [];
  if (!opts.incremental) {
    sections.push(
      "You are a model backend. Native tools are disabled. Answer only from the supplied conversation and attached media. Client tools, if described below, must be emitted strictly using the requested text envelope for the caller to execute.",
    );
    if (opts.systemText.trim()) sections.push(opts.systemText.trim());
    if (opts.toolEnvelopePrompt) sections.push(opts.toolEnvelopePrompt);
  }
  const conv = formatMessagesForPrompt(opts.messages);
  if (conv.trim()) sections.push(conv);
  if (opts.hasTools && opts.nonce) {
    sections.push(
      `[Format control] Reply ONLY using <gateway_result_${opts.nonce}>...</gateway_result_${opts.nonce}> or <gateway_text_${opts.nonce}>...</gateway_text_${opts.nonce}>.`,
    );
  }
  return sections.join("\n\n");
}

function buildChunkedPrompts(
  fullPrompt: string,
  maxBytes: number = AGY_SINGLE_TURN_SAFE_BYTES,
): { prefillPrompts: string[]; finalPrompt: string } {
  if (Buffer.byteLength(fullPrompt, "utf8") <= maxBytes) {
    return { prefillPrompts: [], finalPrompt: fullPrompt };
  }
  const chunkLimit = Math.min(AGY_PREFILL_CHUNK_BYTES, Math.max(8_000, maxBytes - 15_000));
  const parts = splitUtf8ByBytes(fullPrompt, chunkLimit);
  const total = parts.length;
  const maxPrefill = Math.min(total - 1, AGY_MAX_PREFILL_CHUNKS);
  const prefillPrompts: string[] = [];
  for (let i = 0; i < maxPrefill; i += 1) {
    prefillPrompts.push(
      `[Context chunk ${i + 1}/${total}] Store the following conversation context for the upcoming request. Do NOT answer yet and do NOT emit any tool calls. Reply with ONLY: OK\n\n${parts[i]}`,
    );
  }
  const tail = parts.slice(maxPrefill).join("");
  return {
    prefillPrompts,
    finalPrompt: `[Final chunk ${maxPrefill + 1}/${total}] Combine with the stored context chunks above and now respond to the conversation.\n\n${tail}`,
  };
}

class AsyncEventQueue<T> {
  private items: T[] = [];
  private waiters: Array<(res: IteratorResult<T>) => void> = [];
  private closed = false;
  private failure: unknown = undefined;
  private failed = false;

  push(item: T): void {
    if (this.closed || this.failed) return;
    const waiter = this.waiters.shift();
    if (waiter) waiter({ value: item, done: false });
    else this.items.push(item);
  }

  close(): void {
    this.closed = true;
    while (this.waiters.length > 0) {
      this.waiters.shift()!({ value: undefined as T, done: true });
    }
  }

  fail(err: unknown): void {
    if (this.closed || this.failed) return;
    this.failed = true;
    this.failure = err;
    while (this.waiters.length > 0) {
      this.waiters.shift()!({ value: undefined as T, done: true });
    }
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<T> {
    while (true) {
      if (this.items.length > 0) {
        yield this.items.shift()!;
        continue;
      }
      if (this.failed) throw this.failure;
      if (this.closed) return;
      const next = await new Promise<IteratorResult<T>>((resolve) => {
        this.waiters.push(resolve);
      });
      if (next.done) {
        if (this.failed) throw this.failure;
        return;
      }
      yield next.value;
    }
  }
}

export class AntigravityBackend implements Backend, BackendAdmin {
  readonly descriptor: ChannelDescriptor = {
    id: "antigravity",
    catalogId: "antigravity",
    name: "Antigravity",
    family: "ACP",
    singleton: true,
    supportedPresets: ["enhanced", "raw"],
    toolPolicies: ["envelope"],
    hostExec: false,
    nativeHttp: false,
    checkinMode: "none",
    filterSelfSkills: false,
    icon: "gemini-color.svg",
  };

  private readonly cliPath?: string;
  private readonly traceFile?: string;
  private readonly sessionFactory: (opts: {
    modelId?: string;
    signal?: AbortSignal;
  }) => Promise<AgyAcpSessionLike>;
  private readonly checkLoginFn: (cliPath?: string) => Promise<AgyLoginStatus>;
  private readonly fetchQuotaFn: (cliPath?: string) => Promise<ChannelQuota>;
  private readonly listModelsFn: (cliPath?: string) => Promise<AgyRawModelEntry[]>;
  private readonly maxActiveProcesses: number;
  private readonly sessionCache: SessionCache<AntigravitySessionEntry>;
  private readonly authCache = new SwrCache<AgyLoginStatus>(60_000);
  private readonly quotaCache = new SwrCache<ChannelQuota>(90_000);
  private readonly catalogCache = new SwrCache<ModelDescriptor[]>(5 * 60_000);
  private activeProcesses = 0;

  constructor(opts?: AntigravityBackendOptions) {
    this.cliPath = opts?.cliPath;
    this.traceFile = opts?.traceFile;
    this.sessionFactory =
      opts?.sessionFactory ??
      ((openOpts) => AgyAcpSession.open({ cliPath: this.cliPath, ...openOpts }));
    this.checkLoginFn = opts?.checkLoginFn ?? checkAgyLoginStatus;
    this.fetchQuotaFn = opts?.fetchQuotaFn ?? fetchAgyCliQuota;
    this.listModelsFn = opts?.listModelsFn ?? listAgyCliModels;
    this.maxActiveProcesses = Math.max(
      1,
      opts?.maxActiveProcesses ?? DEFAULT_MAX_ACTIVE_PROCESSES,
    );
    this.sessionCache = new SessionCache<AntigravitySessionEntry>({
      maxEntries: Math.max(1, opts?.maxCachedSessions ?? DEFAULT_MAX_CACHED_SESSIONS),
      idleMs: opts?.sessionIdleMs ?? DEFAULT_SESSION_IDLE_MS,
      onEvict: (entry) => {
        void entry.session.close().catch(() => {});
      },
    });
  }

  close(): void {
    const entries = this.sessionCache.clear();
    for (const entry of entries) {
      void entry.session.close().catch(() => {});
    }
  }

  private resolveTargetModelId(
    requestedModel: string,
    effortWord: string | null,
    availableModels: AgyRawModelEntry[],
  ): string {
    const suffixed = effortWord ? `${requestedModel}-${effortWord}` : null;
    if (availableModels.length > 0) {
      const ids = new Set(availableModels.map((m) => m.id));
      if (suffixed && ids.has(suffixed)) return suffixed;
      if (ids.has(requestedModel)) return requestedModel;
      throw new CortexError(
        "upstream_error",
        `模型「${requestedModel}」不在当前 Antigravity CLI 可用目录中`,
        { httpStatus: 400, retryable: false },
      );
    }
    return suffixed ?? requestedModel;
  }

  async probe(): Promise<ProbeResult> {
    const start = Date.now();
    const discovered = await discoverAgyCli(this.cliPath, { forceRefresh: true });
    if (!discovered) {
      return {
        ok: false,
        latencyMs: Date.now() - start,
        message: "未检测到 Antigravity CLI (agy)",
      };
    }
    const login = await this.checkLoginFn(discovered.cli);
    this.authCache.invalidate();
    this.quotaCache.invalidate();
    return {
      ok: login.authenticated,
      latencyMs: Date.now() - start,
      message: `Antigravity CLI v${discovered.version} · ${login.accountLabel}`,
    };
  }

  async getAuthStatus(): Promise<AuthStatus> {
    const login = await this.authCache.getOrFetch("login", () =>
      this.checkLoginFn(this.cliPath),
    );
    return {
      authenticated: login.authenticated,
      accountLabel: login.accountLabel,
    };
  }

  async getQuota(): Promise<ChannelQuota> {
    return this.quotaCache.getOrFetch(
      "quota",
      () => this.fetchQuotaFn(this.cliPath),
      { ttlForValue: (val) => (val.type === "cycle" ? 90_000 : 15_000) },
    );
  }

  invalidateCatalogCache(): void {
    this.catalogCache.invalidate();
  }

  async listCatalogModels(): Promise<ModelDescriptor[]> {
    return this.catalogCache.getOrFetch("catalog", async () => {
      const raw = await this.listModelsFn(this.cliPath);
      return groupAgyModelsToDescriptors(raw, this.descriptor.id);
    });
  }

  async getExtraStatus(): Promise<Record<string, unknown>> {
    const [discovered, login] = await Promise.all([
      discoverAgyCli(this.cliPath).catch(() => null),
      this.authCache.getOrFetch("login", () => this.checkLoginFn(this.cliPath)),
    ]);
    return {
      kind: "antigravity_cli",
      cliInstalled: Boolean(discovered),
      cliPath: discovered?.cli ?? null,
      cliVersion: discovered?.version ?? null,
      authenticated: login.authenticated,
      accountLabel: login.accountLabel,
    };
  }

  async *execute(resolved: ResolvedBackendRequest): AsyncIterable<CanonicalEvent> {
    const req = resolved.request;
    const msgSystemText = req.messages
      .filter((m) => m.role === "system" || m.role === "developer")
      .map((m) => extractText(m.content))
      .filter((s) => s.trim())
      .join("\n\n");
    const systemText = msgSystemText || (req.systemText?.trim() ? req.systemText : "");
    const nonSystemMessages = req.messages.filter(
      (m) => m.role !== "system" && m.role !== "developer",
    );
    const hasTools = Boolean(req.tools && req.tools.length > 0);
    const useEnvelope = hasTools && resolved.preset === "enhanced";
    const declaredToolNames = (req.tools ?? []).map((t) => t.name);

    const sessionKey = req.callerSessionHint?.trim() || undefined;
    const systemHash = sha256(systemText);
    const msgHashes = nonSystemMessages.map(canonicalMessageHash);
    const frameCollector = createFrameCollector();
    let traceError: string | undefined;
    let turnPrompt = "";
    let activeModelUsed = resolved.actualModel;

    const cachedRaw = this.sessionCache.take(sessionKey);
    const cachedMatches =
      cachedRaw &&
      cachedRaw.session.isAlive &&
      cachedRaw.systemHash === systemHash &&
      isStrictPrefix(cachedRaw.msgHashes, msgHashes) &&
      (cachedRaw.model === resolved.actualModel ||
        (resolved.resolvedEffortWord !== null &&
          cachedRaw.model === `${resolved.actualModel}-${resolved.resolvedEffortWord}`));
    let cached: AntigravitySessionEntry | undefined;
    if (cachedRaw) {
      if (cachedMatches) {
        cached = cachedRaw;
      } else {
        void cachedRaw.session.close().catch(() => {});
      }
    }

    let activeEntry: AntigravitySessionEntry | null = null;
    let parked = false;

    const runTurn = async (reuseEntry?: AntigravitySessionEntry) => {
      let current = reuseEntry;
      let isIncremental = Boolean(current);

      if (!current) {
        if (this.activeProcesses >= this.maxActiveProcesses) {
          throw new CortexError(
            "rate_limited",
            `Antigravity ACP 并发进程数已达上限 (${this.maxActiveProcesses})，请稍后重试`,
            { httpStatus: 429, retryable: true },
          );
        }
        const preferredModel = resolved.resolvedEffortWord
          ? `${resolved.actualModel}-${resolved.resolvedEffortWord}`
          : resolved.actualModel;
        const session = await this.sessionFactory({
          modelId: preferredModel,
          signal: resolved.signal,
        });
        try {
          const targetModel = this.resolveTargetModelId(
            resolved.actualModel,
            resolved.resolvedEffortWord,
            session.availableModels,
          );
          if (targetModel !== session.currentModelId) {
            await session.setModel(targetModel);
          }
          current = {
            session,
            model: targetModel,
            systemHash,
            msgHashes: [],
            nonce: randomBytes(6).toString("hex"),
          };
          isIncremental = false;
        } catch (err) {
          await session.close().catch(() => {});
          throw err;
        }
      } else {
        const targetModel = this.resolveTargetModelId(
          resolved.actualModel,
          resolved.resolvedEffortWord,
          current.session.availableModels,
        );
        if (targetModel !== current.session.currentModelId) {
          await current.session.setModel(targetModel);
        }
        current = { ...current, model: targetModel };
      }

      activeModelUsed = current.model;
      const sliceMessages = isIncremental
        ? nonSystemMessages.slice(current.msgHashes.length)
        : nonSystemMessages;
      const toolEnvelopePrompt =
        useEnvelope && !isIncremental
          ? buildToolEnvelopeSystemPrompt(req.tools!, current.nonce, req.toolChoice)
          : undefined;
      turnPrompt = buildPromptText({
        systemText,
        messages: sliceMessages,
        incremental: isIncremental,
        toolEnvelopePrompt,
        nonce: current.nonce,
        hasTools: useEnvelope,
      });

      const { prefillPrompts, finalPrompt } = buildChunkedPrompts(turnPrompt);
      const blocks: AgyPromptBlock[] = [
        { type: "text", text: finalPrompt },
        ...extractImages(sliceMessages),
      ];

      const queue = new AsyncEventQueue<CanonicalEvent>();
      const activeSession = current;
      let latestUsage: UsageInfo | null = null;
      this.activeProcesses += 1;

      void (async () => {
        try {
          for (const prefill of prefillPrompts) {
            resolved.signal.throwIfAborted();
            await activeSession.session.prompt([{ type: "text", text: prefill }], {
              modelId: activeSession.model,
              signal: resolved.signal,
            });
          }

          const result = await activeSession.session.prompt(blocks, {
            modelId: activeSession.model,
            signal: resolved.signal,
            hooks: {
              onDelta: (chunk) => {
                if (!useEnvelope) {
                  queue.push({ type: "text_delta", text: chunk });
                }
              },
              onReasoning: (chunk) => {
                // Stream reasoning deltas live in both direct and tool-envelope modes
                queue.push({ type: "reasoning_delta", text: chunk });
              },
              onUsage: (u) => {
                latestUsage = u;
              },
            },
          });

          const finalUsage = result.usage ?? latestUsage;
          if (finalUsage) {
            frameCollector.push(JSON.stringify({ event: "usage", usage: finalUsage }), true);
          }

          if (result.stopReason && result.stopReason !== "end_turn") {
            queue.fail(
              new CortexError(
                "upstream_error",
                `Antigravity 未完整结束 (${result.stopReason})`,
                { httpStatus: 502, retryable: false },
              ),
            );
            return;
          }

          if (useEnvelope) {
            const loopErr = detectDegenerateLoop(result.content);
            if (loopErr) {
              queue.fail(
                new CortexError("upstream_error", `Antigravity 输出退化循环: ${loopErr}`, {
                  httpStatus: 502,
                  retryable: false,
                }),
              );
              return;
            }
            const parsed = parseToolEnvelopeResponse(
              result.content,
              activeSession.nonce,
              declaredToolNames,
            );
            frameCollector.push(result.content);
            if (parsed.text) {
              queue.push({ type: "text_delta", text: parsed.text });
            }
            for (const call of parsed.calls) {
              queue.push({ type: "tool_call", call });
            }
            if (finalUsage) queue.push({ type: "usage", usage: finalUsage });
            queue.push({
              type: "done",
              finishReason: parsed.calls.length > 0 ? "tool_calls" : "stop",
            });
            queue.close();
            return;
          }

          if (!result.content) {
            queue.fail(
              new CortexError("upstream_error", "Antigravity ACP 返回了空响应", {
                httpStatus: 502,
                retryable: true,
              }),
            );
            return;
          }

          if (finalUsage) queue.push({ type: "usage", usage: finalUsage });
          queue.push({ type: "done", finishReason: "stop" });
          queue.close();
        } catch (err) {
          queue.fail(err);
        } finally {
          this.activeProcesses = Math.max(0, this.activeProcesses - 1);
        }
      })();

      return { entry: activeSession, events: queue };
    };

    try {
      let attempt = 0;
      while (attempt < 2) {
        attempt += 1;
        const useEntry = attempt === 1 ? cached : undefined;
        let emittedAny = false;
        try {
          const started = await runTurn(useEntry);
          activeEntry = started.entry;
          for await (const ev of started.events) {
            if (ev.type === "text_delta" || ev.type === "reasoning_delta") {
              emittedAny = true;
              if (ev.type === "text_delta" && !useEnvelope) {
                frameCollector.push(ev.text);
              }
            }
            yield ev;
          }
          if (sessionKey && activeEntry && !resolved.signal.aborted && activeEntry.session.isAlive) {
            this.sessionCache.park(sessionKey, { ...activeEntry, msgHashes });
            parked = true;
          } else if (activeEntry) {
            await activeEntry.session.close().catch(() => {});
          }
          activeEntry = null;
          return;
        } catch (err) {
          const entryToClose = activeEntry ?? useEntry;
          activeEntry = null;
          if (entryToClose) {
            await entryToClose.session.close().catch(() => {});
          }
          const isStale =
            Boolean(useEntry) &&
            !emittedAny &&
            !resolved.signal.aborted &&
            err instanceof CortexError &&
            err.retryable;
          if (isStale && attempt === 1) {
            continue;
          }
          throw err;
        }
      }
    } catch (err) {
      traceError = err instanceof Error ? err.message : String(err);
      throw err;
    } finally {
      const leftover = activeEntry as AntigravitySessionEntry | null;
      if (leftover && !parked) {
        await leftover.session.close().catch(() => {});
      }
      appendDebugTrace(this.traceFile, {
        channel: this.descriptor.id,
        preset: resolved.preset,
        wireProtocol: "acp",
        model: activeModelUsed,
        endpoint: "agy-cli://acp",
        headers: {},
        systemPrompt: systemText,
        outboundBody: { prompt: turnPrompt, cachedSession: Boolean(cached) },
        rawResponseFrames: frameCollector.getFrames(),
        error: traceError,
      });
    }
  }
}
