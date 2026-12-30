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
  type CheckinOutcome,
  type ModelDescriptor,
  type ProbeResult,
  type ResolvedBackendRequest,
  type SecretStore,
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
  CodeBuddyAcpRuntime,
  discoverCodeBuddyCli,
  parseCodeBuddyAcpCatalog,
  type CodeBuddyAcpLike,
} from "./acp-runtime.ts";
import {
  fetchCodeBuddyCloudQuota,
  getCodeBuddyOAuthStatus,
  revokeCodeBuddyOAuth,
  runCodeBuddyCloudCheckin,
  startCodeBuddyOAuth,
  type CodeBuddyRegion,
} from "./cloud.ts";

export interface WorkBuddyBackendOptions {
  region?: CodeBuddyRegion;
  secrets?: SecretStore;
  cliPath?: string;
  cloudOrigin?: string;
  fetchImpl?: typeof fetch;
  traceFile?: string;
  runtimeFactory?: (signal?: AbortSignal) => Promise<CodeBuddyAcpLike>;
  sessionIdleMs?: number;
  onCloudAuthorized?: () => void;
}

interface WorkBuddySessionEntry {
  acpSessionId: string;
  model: string;
  systemHash: string;
  msgHashes: string[];
  nonce: string;
  effortWord: string | null;
  runtime: CodeBuddyAcpLike;
}

const DEFAULT_IDLE_MS = 3 * 60_000;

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

function parseUsageMeta(raw: unknown): UsageInfo | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const input = Number(r.prompt_tokens);
  const output = Number(r.completion_tokens);
  const total = Number(r.total_tokens);
  const pDetails = (r.prompt_tokens_details && typeof r.prompt_tokens_details === "object"
    ? r.prompt_tokens_details
    : null) as Record<string, unknown> | null;
  const cachedRaw = pDetails?.cached_tokens ?? r.cache_read_input_tokens;
  const cached = Number(cachedRaw);
  const promptTokens = Number.isFinite(input) && input >= 0 ? input : 0;
  const completionTokens = Number.isFinite(output) && output >= 0 ? output : 0;
  const totalTokens =
    Number.isFinite(total) && total >= 0 ? total : promptTokens + completionTokens;
  if (promptTokens === 0 && completionTokens === 0 && totalTokens === 0) return null;
  return {
    promptTokens,
    completionTokens,
    totalTokens,
    ...(Number.isFinite(cached) && cached >= 0 ? { cachedTokens: cached } : {}),
  };
}

function sumUsage(usages: UsageInfo[]): UsageInfo | null {
  if (usages.length === 0) return null;
  let promptTokens = 0;
  let completionTokens = 0;
  let totalTokens = 0;
  let cachedTokens = 0;
  let hasCached = false;
  for (const u of usages) {
    promptTokens += u.promptTokens;
    completionTokens += u.completionTokens;
    totalTokens += u.totalTokens;
    if (typeof u.cachedTokens === "number") {
      cachedTokens += u.cachedTokens;
      hasCached = true;
    }
  }
  return {
    promptTokens,
    completionTokens,
    totalTokens,
    ...(hasCached ? { cachedTokens } : {}),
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

export class WorkBuddyBackend implements Backend, BackendAdmin {
  readonly descriptor: ChannelDescriptor;
  private readonly region: CodeBuddyRegion;
  private readonly secrets?: SecretStore;
  private readonly cliPath?: string;
  private readonly cloudOrigin?: string;
  private readonly fetchImpl: typeof fetch;
  private readonly traceFile?: string;
  private readonly runtimeFactory: (signal?: AbortSignal) => Promise<CodeBuddyAcpLike>;
  private readonly onCloudAuthorized?: () => void;
  private readonly authCache = new SwrCache<AuthStatus>(15_000);
  private readonly quotaCache = new SwrCache<ChannelQuota>(60_000);
  private readonly modelCache = new SwrCache<ModelDescriptor[]>(5 * 60_000);
  private readonly sessionCache: SessionCache<WorkBuddySessionEntry>;
  private readonly liveRuntimes = new Set<CodeBuddyAcpLike>();
  private readonly idleMs: number;
  private warmRuntime: CodeBuddyAcpLike | null = null;
  private warmTimer: NodeJS.Timeout | null = null;

  constructor(opts?: WorkBuddyBackendOptions) {
    this.region = opts?.region ?? "cn";
    const isIntl = this.region === "intl";
    this.descriptor = {
      id: isIntl ? "workbuddy-intl" : "workbuddy-cn",
      catalogId: isIntl ? "workbuddy-intl" : "workbuddy-cn",
      name: isIntl ? "WorkBuddy 国际版" : "WorkBuddy 国内版",
      family: "ACP",
      singleton: true,
      supportedPresets: ["enhanced", "raw"],
      toolPolicies: ["envelope"],
      hostExec: false,
      nativeHttp: false,
      checkinMode: "auto",
      filterSelfSkills: false,
      icon: isIntl ? "workbuddy-intl.svg" : "workbuddy-cn.svg",
    };
    this.secrets = opts?.secrets;
    this.cliPath = opts?.cliPath;
    this.cloudOrigin = opts?.cloudOrigin;
    this.fetchImpl = opts?.fetchImpl ?? fetch;
    this.traceFile = opts?.traceFile;
    this.onCloudAuthorized = opts?.onCloudAuthorized;
    this.idleMs = opts?.sessionIdleMs ?? DEFAULT_IDLE_MS;
    this.runtimeFactory =
      opts?.runtimeFactory ??
      ((signal) =>
        CodeBuddyAcpRuntime.open({
          region: this.region,
          cliPath: this.cliPath,
          fetchImpl: this.fetchImpl,
          signal,
        }));
    this.sessionCache = new SessionCache<WorkBuddySessionEntry>({
      maxEntries: 3,
      idleMs: this.idleMs,
      onEvict: (entry) => {
        void this.disposeRuntime(entry.runtime);
      },
    });
    process.once("exit", () => {
      this.close();
    });
  }

  private async spawnRuntime(signal?: AbortSignal): Promise<CodeBuddyAcpLike> {
    const rt = await this.runtimeFactory(signal);
    this.liveRuntimes.add(rt);
    return rt;
  }

  private async disposeRuntime(rt: CodeBuddyAcpLike | null | undefined): Promise<void> {
    if (!rt) return;
    if (this.warmRuntime === rt) {
      if (this.warmTimer) {
        clearTimeout(this.warmTimer);
        this.warmTimer = null;
      }
      this.warmRuntime = null;
    }
    this.liveRuntimes.delete(rt);
    await rt.stop().catch(() => {});
  }

  private takeWarmRuntime(): CodeBuddyAcpLike | null {
    const rt = this.warmRuntime;
    if (!rt) return null;
    if (this.warmTimer) {
      clearTimeout(this.warmTimer);
      this.warmTimer = null;
    }
    this.warmRuntime = null;
    return rt;
  }

  private parkWarmRuntime(rt: CodeBuddyAcpLike): void {
    if (this.warmRuntime || !this.liveRuntimes.has(rt)) {
      void this.disposeRuntime(rt);
      return;
    }
    this.warmRuntime = rt;
    if (this.idleMs > 0) {
      const timer = setTimeout(() => {
        if (this.warmRuntime === rt) {
          void this.disposeRuntime(rt);
        }
      }, this.idleMs);
      timer.unref?.();
      this.warmTimer = timer;
    }
  }

  private async acquireFreshRuntime(signal?: AbortSignal): Promise<CodeBuddyAcpLike> {
    const warm = this.takeWarmRuntime();
    if (warm) return warm;
    return this.spawnRuntime(signal);
  }

  close(): void {
    if (this.warmTimer) {
      clearTimeout(this.warmTimer);
      this.warmTimer = null;
    }
    this.warmRuntime = null;
    this.sessionCache.clear();
    const runtimes = [...this.liveRuntimes];
    this.liveRuntimes.clear();
    for (const rt of runtimes) {
      void rt.stop().catch(() => {});
    }
  }

  async probe(): Promise<ProbeResult> {
    this.authCache.invalidate();
    this.quotaCache.invalidate();
    this.modelCache.invalidate();
    const start = Date.now();
    let rt: CodeBuddyAcpLike | null = null;
    try {
      const version = this.warmRuntime
        ? this.warmRuntime.version
        : await (async () => {
            rt = await this.acquireFreshRuntime(AbortSignal.timeout(30_000));
            const v = rt.version;
            this.parkWarmRuntime(rt);
            rt = null;
            return v;
          })();
      const oauth = await getCodeBuddyOAuthStatus(this.secrets, this.region);
      const cloudNote = oauth.authorized
        ? `云端已授权${oauth.nickname ? ` (${oauth.nickname})` : ""}`
        : "云端未授权（额度/签到待登录）";
      return {
        ok: true,
        latencyMs: Date.now() - start,
        message: `CodeBuddy CLI ${version} 已就绪 · ${cloudNote}`,
      };
    } catch (err) {
      if (rt) await this.disposeRuntime(rt);
      return {
        ok: false,
        latencyMs: Date.now() - start,
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async getAuthStatus(): Promise<AuthStatus> {
    return this.authCache.getOrFetch("auth", async () => {
      const [cli, oauth] = await Promise.all([
        discoverCodeBuddyCli(this.cliPath).catch(() => null),
        getCodeBuddyOAuthStatus(this.secrets, this.region),
      ]);
      if (!cli) {
        return {
          authenticated: false,
          accountLabel: oauth.authorized
            ? `${oauth.nickname || "云端已授权"} · 未安装 codebuddy CLI`
            : "未安装 codebuddy CLI",
        };
      }
      const label = oauth.authorized
        ? `${oauth.nickname || "云端已授权"} · CLI ${cli.version}`
        : `CLI ${cli.version} · 云端未授权`;
      return {
        authenticated: true,
        accountLabel: label,
        ...(oauth.expiresAt ? { expiresAt: Date.parse(oauth.expiresAt) } : {}),
      };
    });
  }

  async getExtraStatus(): Promise<Record<string, unknown>> {
    const [cli, oauth] = await Promise.all([
      discoverCodeBuddyCli(this.cliPath).catch(() => null),
      getCodeBuddyOAuthStatus(this.secrets, this.region),
    ]);
    return {
      kind: "workbuddy_oauth",
      cliInstalled: Boolean(cli),
      cliPath: cli?.cli ?? null,
      cliVersion: cli?.version ?? null,
      cloudAuthorized: oauth.authorized,
      cloudExpired: oauth.expired,
      cloudPending: oauth.pending,
      cloudNickname: oauth.nickname,
      cloudAuthUrl: oauth.authUrl,
      cloudError: oauth.error,
    };
  }

  async runAction(action: string): Promise<Record<string, unknown>> {
    if (action === "start_oauth") {
      if (!this.secrets) {
        throw new CortexError("channel_unavailable", "SecretStore 未配置", { httpStatus: 500 });
      }
      const res = await startCodeBuddyOAuth({
        secrets: this.secrets,
        region: this.region,
        fetchImpl: this.fetchImpl,
        originOverride: this.cloudOrigin,
        onAuthorized: () => {
          this.authCache.invalidate();
          this.quotaCache.invalidate("quota");
          this.modelCache.invalidate();
          this.onCloudAuthorized?.();
        },
      });
      return { ok: true, authUrl: res.authUrl, state: res.state, message: "请在浏览器完成授权登录" };
    }
    if (action === "revoke_oauth") {
      await revokeCodeBuddyOAuth(this.secrets, this.region);
      this.authCache.invalidate();
      this.quotaCache.invalidate("quota");
      this.modelCache.invalidate();
      return { ok: true, message: "已撤销云端授权" };
    }
    if (action === "oauth_status") {
      return { ok: true, ...(await getCodeBuddyOAuthStatus(this.secrets, this.region)) };
    }
    throw new CortexError("invalid_request", `未知 WorkBuddy 操作: ${action}`);
  }

  async getQuota(): Promise<ChannelQuota> {
    return this.quotaCache.getOrFetch(
      "quota",
      () => fetchCodeBuddyCloudQuota(this.secrets, this.region, this.fetchImpl, this.cloudOrigin),
      { ttlForValue: (val) => (val.type === "points" ? 60_000 : 10_000) },
    );
  }

  private async openSessionWithIntlRetry(
    signal?: AbortSignal,
  ): Promise<{ runtime: CodeBuddyAcpLike; session: Record<string, unknown> }> {
    let runtime = await this.acquireFreshRuntime(signal);
    const isIntl = this.region === "intl";
    try {
      const session = await runtime.request(
        "session/new",
        { cwd: runtime.cwd, mcpServers: [] },
        signal,
        undefined,
        isIntl ? 8_000 : undefined,
      );
      return { runtime, session };
    } catch (err) {
      await this.disposeRuntime(runtime);
      if (
        !isIntl ||
        signal?.aborted ||
        !(err instanceof CortexError) ||
        err.code !== "timeout"
      ) {
        throw err;
      }
      // Cold-start intl CLI may drop the first session/new while switching ProductEnvService
      // to external; restarting immediately hits the 30s auth-refresh cooldown cleanly.
      runtime = await this.spawnRuntime(signal);
      try {
        const session = await runtime.request(
          "session/new",
          { cwd: runtime.cwd, mcpServers: [] },
          signal,
        );
        return { runtime, session };
      } catch (retryErr) {
        await this.disposeRuntime(runtime);
        throw retryErr;
      }
    }
  }

  invalidateCatalogCache(): void {
    this.modelCache.invalidate();
  }

  async listCatalogModels(): Promise<ModelDescriptor[]> {
    const models = await this.modelCache.getOrFetch("models", async () => {
      const { runtime, session } = await this.openSessionWithIntlRetry(AbortSignal.timeout(30_000));
      try {
        return parseCodeBuddyAcpCatalog(session, this.descriptor.id);
      } finally {
        await this.disposeRuntime(runtime);
      }
    });
    if (models.length === 0) {
      this.modelCache.invalidate("models");
    }
    return models;
  }

  async runCheckin(opts: {
    day: string;
    action: "status" | "claim";
  }): Promise<CheckinOutcome> {
    return runCodeBuddyCloudCheckin(
      this.secrets,
      this.region,
      { day: opts.day, action: opts.action },
      this.fetchImpl,
      this.cloudOrigin,
    );
  }

  async *execute(resolved: ResolvedBackendRequest): AsyncIterable<CanonicalEvent> {
    const req = resolved.request;

    const systemText = req.messages
      .filter((m) => m.role === "system" || m.role === "developer")
      .map((m) => extractText(m.content))
      .filter(Boolean)
      .join("\n\n");
    const nonSystemMessages = req.messages.filter(
      (m) => m.role !== "system" && m.role !== "developer",
    );
    const systemHash = sha256(systemText);
    const msgHashes = nonSystemMessages.map(canonicalMessageHash);
    const useEnvelope = Boolean(req.tools?.length) && resolved.preset !== "raw";
    const declaredToolNames = useEnvelope ? (req.tools ?? []).map((t) => t.name) : [];
    const sessionKey = req.callerSessionHint;

    let cached = sessionKey ? this.sessionCache.take(sessionKey) : undefined;
    if (
      cached &&
      (cached.model !== resolved.actualModel ||
        cached.systemHash !== systemHash ||
        !isStrictPrefix(cached.msgHashes, msgHashes))
    ) {
      void this.disposeRuntime(cached.runtime);
      cached = undefined;
    }

    const frameCollector = createFrameCollector();
    let traceError: string | undefined;
    let activeEntry: WorkBuddySessionEntry | null = null;
    let parked = false;
    let turnPrompt = "";

    const applyThoughtLevel = async (
      rt: CodeBuddyAcpLike,
      sid: string,
      word: string | null,
      optsFromModel?: Array<{ id?: string; options?: Array<{ value?: string }> }>,
    ): Promise<boolean> => {
      if (!word) return false;
      const tOpt = optsFromModel?.find((c) => c.id === "thought_level");
      if (
        tOpt &&
        Array.isArray(tOpt.options) &&
        tOpt.options.length > 0 &&
        !tOpt.options.some((o) => o.value === word)
      ) {
        return false;
      }
      await rt.request(
        "session/set_config_option",
        { sessionId: sid, configId: "thought_level", value: word },
        resolved.signal,
      );
      return true;
    };

    const runTurn = async (
      entry: WorkBuddySessionEntry | undefined,
    ): Promise<{
      entry: WorkBuddySessionEntry;
      events: AsyncEventQueue<CanonicalEvent>;
    }> => {
      let current = entry;
      let isIncremental = Boolean(current);
      const requestedEffort = resolved.resolvedEffortWord ?? null;
      if (!current) {
        const opened = await this.openSessionWithIntlRetry(resolved.signal);
        const rt = opened.runtime;
        const session = opened.session;
        try {
          const sessionId = typeof session.sessionId === "string" ? session.sessionId : "";
          if (!sessionId) {
            throw new CortexError("upstream_error", "WorkBuddy ACP 未返回 sessionId", {
              httpStatus: 502,
            });
          }
          const configured = await rt.request(
            "session/set_config_option",
            { sessionId, configId: "model", value: resolved.actualModel },
            resolved.signal,
          );
          const configOptions = Array.isArray(configured.configOptions)
            ? (configured.configOptions as Array<{
                id?: string;
                currentValue?: string;
                options?: Array<{ value?: string }>;
              }>)
            : [];
          const modelOpt = configOptions.find((c) => c.id === "model");
          if (modelOpt && modelOpt.currentValue !== resolved.actualModel) {
            throw new CortexError(
              "upstream_error",
              `WorkBuddy 未确认模型 ${resolved.actualModel}（实际为 ${modelOpt.currentValue ?? "unknown"}）`,
              { httpStatus: 502 },
            );
          }
          const appliedEffort = await applyThoughtLevel(
            rt,
            sessionId,
            requestedEffort,
            configOptions,
          );
          current = {
            acpSessionId: sessionId,
            model: resolved.actualModel,
            systemHash,
            msgHashes: [],
            nonce: randomBytes(6).toString("hex"),
            effortWord: appliedEffort ? requestedEffort : null,
            runtime: rt,
          };
          isIncremental = false;
        } catch (err) {
          await this.disposeRuntime(rt);
          throw err;
        }
      } else if (requestedEffort && requestedEffort !== current.effortWord) {
        const appliedEffort = await applyThoughtLevel(
          current.runtime,
          current.acpSessionId,
          requestedEffort,
        );
        if (appliedEffort) {
          current = { ...current, effortWord: requestedEffort };
        }
      }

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

      const promptBlocks: Array<Record<string, unknown>> = [
        { type: "text", text: turnPrompt },
        ...extractImages(sliceMessages),
      ];

      let text = "";
      const usageByMsg = new Map<string, UsageInfo>();
      const queue = new AsyncEventQueue<CanonicalEvent>();

      const onUpdate = (update: Record<string, unknown>) => {
        const kind = update.sessionUpdate;
        if (kind === "agent_message_chunk") {
          const content = update.content as { type?: string; text?: string } | undefined;
          if (content?.type === "text" && typeof content.text === "string" && content.text) {
            text += content.text;
            if (!useEnvelope) {
              queue.push({ type: "text_delta", text: content.text });
            }
          }
        } else if (kind === "agent_thought_chunk") {
          const content = update.content as { type?: string; text?: string } | undefined;
          if (content?.type === "text" && typeof content.text === "string" && content.text) {
            // Stream thinking deltas live in both direct and tool-envelope modes (never contains envelope tags)
            queue.push({ type: "reasoning_delta", text: content.text });
          }
        } else if (kind === "usage_update") {
          const meta = (update._meta && typeof update._meta === "object"
            ? update._meta
            : {}) as Record<string, unknown>;
          const u = parseUsageMeta(meta.usage);
          const msgId = typeof meta["codebuddy.ai/messageId"] === "string"
            ? meta["codebuddy.ai/messageId"]
            : "default";
          if (u) {
            frameCollector.push(JSON.stringify({ event: "usage_update", usage: meta.usage }), true);
            usageByMsg.set(msgId, u);
          }
        }
      };

      const activeSession = current;
      void activeSession.runtime
        .request(
          "session/prompt",
          { sessionId: activeSession.acpSessionId, prompt: promptBlocks },
          resolved.signal,
          onUpdate,
        )
        .then((res) => {
          const fin = res as { stopReason?: string };
          if (fin.stopReason && fin.stopReason !== "end_turn") {
            queue.fail(
              new CortexError(
                "upstream_error",
                `WorkBuddy 未完整结束 (${fin.stopReason})`,
                { httpStatus: 502 },
              ),
            );
            return;
          }
          if (useEnvelope) {
            const loopErr = detectDegenerateLoop(text);
            if (loopErr) {
              queue.fail(
                new CortexError("upstream_error", `WorkBuddy 输出退化循环: ${loopErr}`, {
                  httpStatus: 502,
                }),
              );
              return;
            }
            const parsed = parseToolEnvelopeResponse(text, activeSession.nonce, declaredToolNames);
            frameCollector.push(text);
            if (parsed.text) {
              queue.push({ type: "text_delta", text: parsed.text });
            }
            for (const call of parsed.calls) {
              queue.push({ type: "tool_call", call });
            }
            const totalUsage = sumUsage([...usageByMsg.values()]);
            if (totalUsage) queue.push({ type: "usage", usage: totalUsage });
            queue.push({
              type: "done",
              finishReason: parsed.calls.length > 0 ? "tool_calls" : "stop",
            });
            queue.close();
            return;
          }
          const totalUsage = sumUsage([...usageByMsg.values()]);
          if (totalUsage) queue.push({ type: "usage", usage: totalUsage });
          queue.push({ type: "done", finishReason: "stop" });
          queue.close();
        })
        .catch((err) => {
          queue.fail(err);
        });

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
          if (sessionKey && activeEntry && !resolved.signal.aborted) {
            this.sessionCache.park(sessionKey, { ...activeEntry, msgHashes });
            parked = true;
          } else if (activeEntry) {
            await this.disposeRuntime(activeEntry.runtime);
          }
          activeEntry = null;
          return;
        } catch (err) {
          const entryToDispose = activeEntry ?? useEntry;
          activeEntry = null;
          if (entryToDispose) {
            await this.disposeRuntime(entryToDispose.runtime);
          }
          const isStale =
            Boolean(useEntry) &&
            !emittedAny &&
            !resolved.signal.aborted &&
            err instanceof CortexError &&
            ((err.httpStatus === 409 && err.retryable) ||
              err.code === "channel_unavailable" ||
              (err.code === "upstream_error" &&
                /Internal error|Session not found|连接已失效/i.test(err.message)));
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
      const leftover = activeEntry as WorkBuddySessionEntry | null;
      if (leftover && !parked) {
        await this.disposeRuntime(leftover.runtime);
      }
      appendDebugTrace(this.traceFile, {
        channel: this.descriptor.id,
        preset: resolved.preset,
        wireProtocol: "acp",
        model: resolved.actualModel,
        endpoint: "codebuddy-cli://acp",
        headers: {},
        systemPrompt: systemText,
        outboundBody: { prompt: turnPrompt, cachedSession: Boolean(cached) },
        rawResponseFrames: frameCollector.getFrames(),
        error: traceError,
      });
    }
  }
}
