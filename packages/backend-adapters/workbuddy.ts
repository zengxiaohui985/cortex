import { readFile } from "node:fs/promises";
import {
  WorkBuddyRuntime,
  codeBuddyIntlClient,
  workBuddyCatalog,
  workBuddyClient,
} from "./workbuddy-client.ts";
import { BackendError } from "./error.ts";
import { formatModelPrompt } from "./antigravity.ts";
import { GenerationDeadline } from "./deadline.ts";
import { resourceLimits } from "../core/resource-limits.ts";
import {
  normalizeUsage,
  sumKnownUsage,
  type TokenUsage,
} from "../core/usage.ts";
import {
  hashValue,
  messageHash,
  isStrictPrefix,
  isPrefix,
} from "../core/session-cache.ts";
export function workBuddyUsage(
  raw: any,
  source: "workbuddy-client" | "codebuddy-intl-client" = "workbuddy-client",
) {
  return normalizeUsage(
    {
      inputTokens: raw?.prompt_tokens,
      outputTokens: raw?.completion_tokens,
      totalTokens: raw?.total_tokens,
      cachedInputTokens:
        raw?.prompt_tokens_details?.cached_tokens ??
        raw?.cache_read_input_tokens,
      cacheWriteInputTokens: raw?.cache_creation_input_tokens,
      reasoningOutputTokens:
        raw?.completion_tokens_details?.reasoning_tokens ??
        raw?.completion_thinking_tokens,
    },
    source,
  );
}
type CachedWorkBuddySession = {
  sessionKey?: string;
  acpSessionId: string;
  model: string;
  prefixHash: string;
  coreHashes: string[];
  imageHashes: string[];
  lastUsedAt: number;
};
const WORKBUDDY_SESSION_TTL_MS = 10 * 60_000;
const hashWorkBuddyMessage = messageHash;
const hashWorkBuddyText = (text: string) => hashValue(text);
const hashWorkBuddyImage = (image: any) =>
  hashValue([image?.mimeType ?? "", image?.base64 ?? ""]);
export class WorkBuddyAdapter {
  readonly id: "workbuddy-client" | "codebuddy-intl-client";
  readonly region: "cn" | "intl";
  readonly supportsImages = true;
  readonly supportsReasoningSummary = true;
  private open: (signal?: AbortSignal) => Promise<WorkBuddyRuntime>;
  private reuseSessions: boolean;
  private maxSessions: number;
  private sharedRuntime?: WorkBuddyRuntime;
  private sharedOpenPromise?: Promise<WorkBuddyRuntime>;
  private cachedCatalog?: any[];
  private sessions: CachedWorkBuddySession[] = [];
  constructor(
    open?: (signal?: AbortSignal) => Promise<WorkBuddyRuntime>,
    options: {
      reuseSessions?: boolean;
      maxSessions?: number;
      region?: "cn" | "intl";
    } = {},
  ) {
    this.region = options.region ?? "cn";
    this.id =
      this.region === "intl" ? "codebuddy-intl-client" : "workbuddy-client";
    this.open =
      open ??
      ((signal?: AbortSignal) =>
        WorkBuddyRuntime.open(signal, false, this.region));
    this.reuseSessions = options.reuseSessions ?? false;
    this.maxSessions = options.maxSessions ?? 64;
  }
  get sessionCount() {
    return this.sessions.length;
  }
  modelLimits(model: string) {
    return (
      this.region === "intl" ? codeBuddyIntlClient : workBuddyClient
    ).modelLimits(model);
  }
  private isPrefixMatch(
    entry: CachedWorkBuddySession,
    model: string,
    prefixHash: string,
    coreHashes: string[],
    imageHashes: string[],
  ) {
    return (
      Date.now() - entry.lastUsedAt <= WORKBUDDY_SESSION_TTL_MS &&
      entry.model === model &&
      entry.prefixHash === prefixHash &&
      entry.coreHashes.length > 0 &&
      isStrictPrefix(entry.coreHashes, coreHashes) &&
      isPrefix(entry.imageHashes, imageHashes)
    );
  }
  private checkoutSession(
    sessionKey: string | undefined,
    canReuse: boolean,
    model: string,
    prefixHash: string,
    coreHashes: string[],
    imageHashes: string[],
  ): CachedWorkBuddySession | undefined {
    if (sessionKey) {
      const idx = this.sessions.findIndex((s) => s.sessionKey === sessionKey);
      if (idx !== -1) {
        const [entry] = this.sessions.splice(idx, 1);
        if (
          canReuse &&
          this.isPrefixMatch(entry, model, prefixHash, coreHashes, imageHashes)
        )
          return entry;
        return undefined;
      }
    }
    if (!canReuse || coreHashes.length === 0) return undefined;
    let bestIdx = -1;
    let bestLen = 0;
    for (let i = 0; i < this.sessions.length; i++) {
      const entry = this.sessions[i];
      if (entry.sessionKey && sessionKey && entry.sessionKey !== sessionKey)
        continue;
      if (
        entry.coreHashes.length > bestLen &&
        this.isPrefixMatch(entry, model, prefixHash, coreHashes, imageHashes)
      ) {
        bestIdx = i;
        bestLen = entry.coreHashes.length;
      }
    }
    if (bestIdx === -1) return undefined;
    const [entry] = this.sessions.splice(bestIdx, 1);
    return entry;
  }
  private parkSession(entry: CachedWorkBuddySession) {
    if (entry.sessionKey) {
      const idx = this.sessions.findIndex(
        (s) => s.sessionKey === entry.sessionKey,
      );
      if (idx !== -1) this.sessions.splice(idx, 1);
    }
    while (this.sessions.length >= this.maxSessions) {
      this.sessions.shift();
    }
    this.sessions.push(entry);
  }
  private async ensureSharedRuntime(
    signal?: AbortSignal,
  ): Promise<WorkBuddyRuntime> {
    if (this.sharedRuntime) return this.sharedRuntime;
    if (this.sharedOpenPromise) return this.sharedOpenPromise;
    this.sharedOpenPromise = this.open(signal).then((rt) => {
      this.sharedRuntime = rt;
      return rt;
    });
    try {
      return await this.sharedOpenPromise;
    } finally {
      this.sharedOpenPromise = undefined;
    }
  }
  private async resetSharedRuntime(broken?: WorkBuddyRuntime) {
    if (broken && this.sharedRuntime && this.sharedRuntime !== broken) return;
    const rt = this.sharedRuntime;
    this.sharedRuntime = undefined;
    this.cachedCatalog = undefined;
    this.sessions.splice(0);
    if (rt) await rt.stop().catch(() => {});
  }
  async dispose() {
    await this.resetSharedRuntime();
  }
  async complete(
    model: string,
    messages: any[],
    signal?: AbortSignal,
    options: any = {},
  ) {
    if (options.media?.length)
      throw new BackendError(
        "unsupported_media",
        "WorkBuddy 后端暂不支持 PDF/音频/视频二进制附件（文本/md/sql/docx 已支持）；请改用 Gemini 路由。",
        "binary_media_unsupported",
      );
    if (options.effort !== undefined)
      throw new BackendError(
        "unsupported_parameter",
        "当前 WorkBuddy 接入使用官方默认思考设置，暂不支持覆盖强度。",
        "workbuddy_effort_unverified",
      );
    if (
      options.images?.some(
        (image: any) => image.detail && image.detail !== "auto",
      )
    )
      throw new BackendError(
        "unsupported_parameter",
        "WorkBuddy 暂不支持图片 detail 控制，请省略该参数或使用 auto。",
      );
    const controller = new AbortController();
    const linked = signal
      ? AbortSignal.any([signal, controller.signal])
      : controller.signal;
    linked.throwIfAborted();
    const deadline = new GenerationDeadline();
    const watch = setInterval(() => {
      try {
        deadline.check("WorkBuddy");
      } catch (e) {
        controller.abort(e);
      }
    }, 500);
    watch.unref();
    let runtime: WorkBuddyRuntime | undefined;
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
      ? hashWorkBuddyText(options.responseProtocol?.prefixInstruction ?? "")
      : "";
    const coreHashes = canReuse ? coreMessages.map(hashWorkBuddyMessage) : [];
    const imageHashes = canReuse
      ? (options.images ?? []).map(hashWorkBuddyImage)
      : [];
    let matched: CachedWorkBuddySession | undefined;
    let activeAcpSessionId: string | undefined;
    let succeededCleanly = false;
    try {
      runtime = this.reuseSessions
        ? await this.ensureSharedRuntime(linked)
        : await this.open(linked);
      options.onStage?.("client_ready_ms");
      matched = this.reuseSessions
        ? this.checkoutSession(
            sessionKey,
            canReuse,
            model,
            prefixHash,
            coreHashes,
            imageHashes,
          )
        : undefined;
      const executeTurn = async (useMatched: CachedWorkBuddySession | undefined) => {
        if (useMatched) {
          const selected = this.cachedCatalog?.find((m: any) => m.id === model);
          if (
            options.images?.length &&
            selected &&
            !selected.inputModalities.includes("image")
          )
            throw new BackendError(
              "unsupported_image",
              "当前 WorkBuddy 模型未声明图片输入。",
            );
          activeAcpSessionId = useMatched.acpSessionId;
        } else {
          const isIntl = this.region === "intl" || runtime!.region === "intl";
          let session: any;
          try {
            session = await runtime!.request(
              "session/new",
              { cwd: runtime!.cwd, mcpServers: [] },
              linked,
              undefined,
              isIntl ? 8000 : undefined,
            );
          } catch (err) {
            if (
              !isIntl ||
              linked.aborted ||
              !(err instanceof BackendError) ||
              err.reason !== "workbuddy_rpc_timeout"
            ) {
              throw err;
            }
            // Cold-start intl CLI may drop the first session/new while switching
            // ProductEnvService to external; restarting once before any prompt
            // hits the 30s auth-refresh cooldown without risking duplicate turns.
            if (this.reuseSessions) {
              await this.resetSharedRuntime(runtime);
              runtime = await this.ensureSharedRuntime(linked);
            } else {
              await runtime!.stop().catch(() => {});
              runtime = await this.open(linked);
            }
            session = await runtime.request(
              "session/new",
              { cwd: runtime.cwd, mcpServers: [] },
              linked,
            );
          }
          const catalog =
            this.reuseSessions && this.cachedCatalog
              ? this.cachedCatalog
              : workBuddyCatalog(
                  session,
                  runtime!.endpoint.product
                    ? JSON.parse(
                        await readFile(runtime!.endpoint.product, "utf8"),
                      )
                    : null,
                  runtime!.endpoint.version,
                );
          if (this.reuseSessions) this.cachedCatalog = catalog;
          const selected = catalog.find((m: any) => m.id === model);
          if (!selected)
            throw new BackendError(
              "model_unavailable",
              "所选模型不在当前 WorkBuddy 官方账号目录中。",
              "workbuddy_model_unavailable",
            );
          if (
            options.images?.length &&
            !selected.inputModalities.includes("image")
          )
            throw new BackendError(
              "unsupported_image",
              "当前 WorkBuddy 模型未声明图片输入。",
            );
          const configured = await runtime!.request(
            "session/set_config_option",
            { sessionId: session.sessionId, configId: "model", value: model },
            linked,
          );
          if (
            configured?.configOptions?.find((c: any) => c.id === "model")
              ?.currentValue !== model
          )
            throw new BackendError(
              "model_mismatch",
              "WorkBuddy 未确认请求的模型，已停止调用。",
            );
          activeAcpSessionId = session.sessionId;
        }
        options.onStage?.("model_ready_ms");
        const promptMessages = useMatched
          ? coreMessages.slice(useMatched.coreHashes.length)
          : messages;
        const turnImages = useMatched
          ? (options.images ?? []).slice(useMatched.imageHashes.length)
          : (options.images ?? []);
        const prompt = [
          {
            type: "text",
            text: formatModelPrompt(
              promptMessages,
              "",
              options.responseProtocol,
              Boolean(useMatched),
            ),
          },
          ...turnImages.map((image: any) => ({
            type: "image",
            data: image.base64,
            mimeType: image.mimeType,
          })),
        ];
        options.onInputStats?.({
          images_received: options.images?.length ?? 0,
          images_forwarded: turnImages.length,
          serialized_prompt_bytes: Buffer.byteLength(JSON.stringify(prompt)),
        });
        let content = "",
          reasoning = "",
          contentBytes = 0,
          reasoningBytes = 0;
        const usageByMessage = new Map<string, TokenUsage>();
        const promptStartedAt = Date.now();
        let result: any;
        try {
          result = await runtime!.request(
            "session/prompt",
            { sessionId: activeAcpSessionId, prompt },
            linked,
            (update) => {
              if (
                ["agent_message_chunk", "agent_thought_chunk"].includes(
                  update.sessionUpdate,
                )
              ) {
                const block = update.content;
                if (block?.type !== "text" || typeof block.text !== "string")
                  throw new BackendError(
                    "invalid_upstream_response",
                    "WorkBuddy 返回了不支持的输出内容。",
                  );
                if (update.sessionUpdate === "agent_message_chunk") {
                  contentBytes += Buffer.byteLength(block.text);
                  if (contentBytes > resourceLimits.outputBytes)
                    throw new BackendError(
                      "upstream_too_large",
                      "WorkBuddy 正文超过本机内存保护上限。",
                    );
                  content += block.text;
                  deadline.progress("body", block.text.length);
                  options.onStage?.("first_body_ms");
                  options.onDelta?.(block.text);
                } else {
                  reasoningBytes += Buffer.byteLength(block.text);
                  if (reasoningBytes > resourceLimits.summaryBytes)
                    throw new BackendError(
                      "upstream_too_large",
                      "WorkBuddy 思考摘要超过本机内存保护上限。",
                    );
                  deadline.progress("summary", block.text.length);
                  if (options.reasoningSummary !== "none") {
                    reasoning += block.text;
                    options.onStage?.("first_summary_ms");
                    options.onReasoning?.(block.text);
                  }
                }
              }
              // `used` is context occupancy, NOT a billable input/output counter.
              if (update.sessionUpdate === "usage_update") {
                const usage = workBuddyUsage(update._meta?.usage, this.id);
                const messageId = update._meta?.["codebuddy.ai/messageId"];
                if (usage && typeof messageId === "string") {
                  usageByMessage.set(messageId, usage);
                  options.onUsage?.(sumKnownUsage([...usageByMessage.values()]));
                }
              }
            },
          );
        } catch (err) {
          const isStaleReuseFailure =
            Boolean(useMatched) &&
            !content &&
            !reasoning &&
            !linked.aborted &&
            err instanceof BackendError &&
            (err.reason === "workbuddy_session_invalid" ||
              (err.code === "workbuddy_turn_failed" &&
                (err.reason === "workbuddy_rpc_rejected" ||
                  Boolean(err.reason?.startsWith("workbuddy_rpc_error_"))) &&
                Date.now() - promptStartedAt < 3000));
          if (isStaleReuseFailure) {
            activeAcpSessionId = undefined;
            return null;
          }
          throw err;
        }
        if (result?.stopReason !== "end_turn")
          throw new BackendError(
            "workbuddy_incomplete",
            "WorkBuddy 未完整结束回答，未自动重发。",
            "workbuddy_incomplete_response",
          );
        if (!content.trim())
          throw new BackendError(
            "workbuddy_empty_response",
            "WorkBuddy 未返回正文。",
          );
        const usage = sumKnownUsage([...usageByMessage.values()]);
        if (usage) options.onUsage?.(usage);
        options.onInputStats?.(deadline.diagnostics());
        succeededCleanly = true;
        return { content, reasoning, usage };
      };

      const first = await executeTurn(matched);
      if (first) return first;
      matched = undefined;
      return (await executeTurn(undefined))!;
    } catch (e) {
      if (
        this.reuseSessions &&
        !linked.aborted &&
        (!(e instanceof BackendError) ||
          e.code === "workbuddy_unavailable" ||
          e.reason === "workbuddy_connection_failed")
      ) {
        await this.resetSharedRuntime(runtime);
      }
      if (linked.aborted) throw linked.reason;
      if (e instanceof BackendError) throw e;
      throw new BackendError(
        "workbuddy_unavailable",
        "WorkBuddy 调用失败，未自动重发。",
        "workbuddy_connection_failed",
      );
    } finally {
      clearInterval(watch);
      if (this.reuseSessions) {
        if (
          canReuse &&
          succeededCleanly &&
          !linked.aborted &&
          activeAcpSessionId &&
          runtime === this.sharedRuntime
        ) {
          this.parkSession({
            sessionKey,
            acpSessionId: activeAcpSessionId,
            model,
            prefixHash,
            coreHashes,
            imageHashes,
            lastUsedAt: Date.now(),
          });
        }
      } else {
        await runtime?.stop();
      }
    }
  }
}
