import { createHmac, randomBytes } from "node:crypto";
import {
  CortexError,
  type CanonicalEvent,
  type CanonicalRequest,
  type ChannelRegistryReader,
  type ModelCatalogReader,
  type RouteEffortTarget,
  type UsageInfo,
} from "@cortex/contracts";
import { PrivacySession } from "@cortex/privacy";
import { cleanSystemPrompt, createCortexToolStreamParser, deriveSessionHint } from "@cortex/protocol";
import {
  scrubSensitiveText,
  type ConfigStore,
  type ErrorLogRecord,
  type RequestStore,
} from "@cortex/storage";
import { estimateInputTokens, updateEmaCalibration } from "./context-fit.ts";
import { CooldownManager } from "./failover.ts";
import { negotiateCandidate } from "./negotiate.ts";
import { rankCandidates, type RankedCandidate } from "./routing-pool.ts";

export interface PipelineExecutionMeta {
  requestId: string;
  route: string;
  channelId: string;
  actualModel: string;
  tier: string;
  effortResolved: string | null;
  warnings: string[];
}

export class RoutingPipeline {
  private readonly registry: ChannelRegistryReader;
  private readonly catalog: ModelCatalogReader;
  private readonly config: ConfigStore;
  private readonly requests: RequestStore;
  private readonly onError?: (record: ErrorLogRecord) => void;
  private readonly getQuotaScore?: (channelId: string) => Promise<number> | number;
  readonly cooldowns = new CooldownManager();
  private readonly emaCalibrations = new Map<string, number>();
  private readonly privacyInstanceKey: Buffer;

  constructor(deps: {
    registry: ChannelRegistryReader;
    catalog: ModelCatalogReader;
    config: ConfigStore;
    requests: RequestStore;
    onError?: (record: ErrorLogRecord) => void;
    getQuotaScore?: (channelId: string) => Promise<number> | number;
    privacyInstanceKey?: Buffer;
  }) {
    this.registry = deps.registry;
    this.catalog = deps.catalog;
    this.config = deps.config;
    this.requests = deps.requests;
    this.onError = deps.onError;
    this.getQuotaScore = deps.getQuotaScore;
    this.privacyInstanceKey =
      deps.privacyInstanceKey && deps.privacyInstanceKey.length >= 16
        ? deps.privacyInstanceKey
        : randomBytes(32);
  }

  getCooldown(channelId: string) {
    return this.cooldowns.getActive(channelId);
  }

  clearCooldown(channelId: string): void {
    this.cooldowns.clear(channelId);
  }

  async run(
    rawReq: CanonicalRequest,
    signal: AbortSignal,
    opts?: { apiKeyId?: string | null },
  ): Promise<{ meta: PipelineExecutionMeta; stream: AsyncIterable<CanonicalEvent> }> {
    const startTs = Date.now();
    const requestId = `req_${randomBytes(8).toString("hex")}`;

    const route = this.config.getRoute(rawReq.model);
    if (!route || !route.enabled) {
      throw new CortexError("route_not_found", `未找到或已停用路由: ${rawReq.model}`);
    }
    const activeRoute = route;

    // Ensure systemText is folded into messages (single source of truth) BEFORE privacy & cleaning
    const hasSystemInMessages = rawReq.messages.some(
      (m) => m.role === "system" || m.role === "developer",
    );
    const sourceMessages =
      rawReq.systemText?.trim() && !hasSystemInMessages
        ? [{ role: "system" as const, content: rawReq.systemText }, ...rawReq.messages]
        : rawReq.messages;

    // Apply reversible privacy encryption outbound with a session-scoped HMAC key:
    // byte-stable across turns of the same trusted session (preserves upstream KV prefix cache),
    // cryptographically isolated across different users/sessions, and zero cross-request plaintext retention.
    const sessionScope =
      rawReq.callerSessionHint?.trim() ||
      deriveSessionHint(sourceMessages, undefined, rawReq.cwd);
    const privacyHmacKey = sessionScope
      ? createHmac("sha256", this.privacyInstanceKey)
          .update(
            `${opts?.apiKeyId ?? rawReq.clientKeyId ?? "anon"}\0${rawReq.cwd ?? ""}\0${sessionScope}`,
          )
          .digest()
      : undefined;
    const privacy = new PrivacySession(
      this.config.getPrivacySettings(),
      privacyHmacKey ? { hmacKey: privacyHmacKey } : undefined,
    );
    const encryptedMessages = privacy.encryptMessages(sourceMessages);
    const calKey = `${route.name}:${route.toolPolicy}`;
    const calFactor = this.emaCalibrations.get(calKey) ?? 1.0;
    const estReq = { ...rawReq, messages: encryptedMessages, systemText: undefined };
    const rawEstTokens = estimateInputTokens(estReq, 1.0);
    const estTokens = estimateInputTokens(estReq, calFactor);
    const hasTools = Boolean(rawReq.tools && rawReq.tools.length > 0);

    const eligible: RankedCandidate[] = [];
    const rejections: Array<{ channelId: string; model: string; code?: string; reason?: string }> = [];
    const clientEffort: RouteEffortTarget | undefined = rawReq.thinkingDisabled
      ? "off"
      : rawReq.effort;

    const quotaCache = new Map<string, number>();
    const resolveQuotaScore = async (channelId: string): Promise<number> => {
      if (!this.getQuotaScore) return 0.5;
      const existing = quotaCache.get(channelId);
      if (existing !== undefined) return existing;
      let score = 0.5;
      try {
        const s = await this.getQuotaScore(channelId);
        if (Number.isFinite(s)) score = Math.max(0, Math.min(1, s));
      } catch {
        score = 0.5;
      }
      quotaCache.set(channelId, score);
      return score;
    };

    for (let i = 0; i < route.targets.length; i += 1) {
      const target = route.targets[i];
      const backend = this.registry.get(target.channelId);
      const chSetting = this.config.getChannelSetting(target.channelId);
      if (!backend || !chSetting || !chSetting.enabled) {
        rejections.push({ channelId: target.channelId, model: target.model, reason: "渠道未添加、未启用或不可用" });
        continue;
      }
      const cd = this.cooldowns.getActive(target.channelId);
      if (cd) {
        rejections.push({
          channelId: target.channelId,
          model: target.model,
          code: "channel_cooldown",
          reason: `冷却中: ${cd.reason}`,
        });
        continue;
      }
      const modelDesc = await this.catalog.getModel(target.channelId, target.model);
      if (!modelDesc) {
        rejections.push({ channelId: target.channelId, model: target.model, reason: "模型不在目录或未添加" });
        continue;
      }
      const effectiveEffort: RouteEffortTarget = clientEffort ?? target.effort;
      const neg = negotiateCandidate({
        channel: backend.descriptor,
        model: modelDesc,
        preset: route.toolPolicy,
        targetEffort: effectiveEffort,
        hasTools,
        estimatedInputTokens: estTokens,
        maxOutputTokens: rawReq.maxTokens,
      });
      if (!neg.ok) {
        rejections.push({
          channelId: target.channelId,
          model: target.model,
          code: neg.code,
          reason: neg.reason,
        });
        continue;
      }
      const quotaScore = route.strategy === "smart" ? await resolveQuotaScore(target.channelId) : 0.5;
      eligible.push({
        channelId: target.channelId,
        modelId: target.model,
        index: i,
        quotaScore,
        negotiation: neg,
      });
    }

    if (eligible.length === 0) {
      const allOverflow =
        rejections.length > 0 && rejections.every((r) => r.code === "context_length_exceeded");
      const errCode = allOverflow ? "context_length_exceeded" : rejections[0]?.code || "channel_unavailable";
      const err = new CortexError(
        errCode as CortexError["code"],
        allOverflow
          ? `请求超出路由「${route.name}」所有候选模型的真实上下文窗口`
          : rejections.map((r) => `${r.channelId}/${r.model}: ${r.reason}`).join("；") || "无可用候选渠道",
      );
      const safeMsg = scrubSensitiveText(err.message);
      this.requests.insert({
        requestId,
        apiKeyId: opts?.apiKeyId ?? null,
        clientKeyId: rawReq.clientKeyId ?? null,
        alias: route.name,
        profilePreset: route.toolPolicy,
        modelRequested: rawReq.model,
        statusCode: err.httpStatus,
        errorCode: err.code,
        durationMs: Date.now() - startTs,
        decision: { errorMessage: safeMsg, rejections },
        privacyHits: privacy.getHitSummary(),
      });
      this.onError?.({
        source: "pipeline",
        requestId,
        route: route.name,
        statusCode: err.httpStatus,
        errorCode: err.code,
        message: err.message,
        details: { rejections },
      });
      throw err;
    }

    const ranked = rankCandidates(eligible, route.strategy);
    const attempts: Array<{
      channelId: string;
      model: string;
      durationMs: number;
      statusCode: number;
      errorCode: string;
      errorMessage: string;
      retryable: boolean;
    }> = [];
    let lastError: CortexError | null = null;
    let minFailedWindow = 0;

    for (const cand of ranked) {
      if (minFailedWindow > 0) {
        const w = cand.negotiation.windowTokens;
        if (w === null || w <= minFailedWindow) continue;
      }
      const attemptStart = Date.now();
      const backend = this.registry.get(cand.channelId)!;
      const cleanOpts = {
        preset: route.toolPolicy,
        filterSelfSkills: backend.descriptor.filterSelfSkills,
        rewriteBrandLines: backend.descriptor.filterSelfSkills,
        trimOpencodeCodeMode: backend.descriptor.filterSelfSkills,
      };
      const cleanedMessages = encryptedMessages.map((m) => {
        if (m.role !== "system" && m.role !== "developer") return m;
        if (typeof m.content === "string") {
          return { ...m, content: cleanSystemPrompt(m.content, cleanOpts) };
        }
        if (Array.isArray(m.content)) {
          return {
            ...m,
            content: m.content.map((p) =>
              p.type === "text" && p.text ? { ...p, text: cleanSystemPrompt(p.text, cleanOpts) } : p,
            ),
          };
        }
        return m;
      });

      const resolvedReq: CanonicalRequest = { ...rawReq, messages: cleanedMessages, systemText: undefined };
      const iter = backend
        .execute({
          request: resolvedReq,
          actualModel: cand.negotiation.actualModel,
          resolvedEffortWord: cand.negotiation.resolvedEffortWord,
          preset: route.toolPolicy,
          signal,
        })
        [Symbol.asyncIterator]();

      // Delayed commit: buffer non-committing leading events (usage/host_summary)
      // until the first business/terminal event arrives so pre-token errors can failover cleanly.
      const preCommitBuffer: CanonicalEvent[] = [];
      let committedEvent: CanonicalEvent | null = null;
      let upstreamClosedBeforeCommit = false;
      try {
        while (true) {
          const step = await iter.next();
          if (step.done) {
            upstreamClosedBeforeCommit = true;
            break;
          }
          const ev = step.value;
          if (ev.type === "usage" || ev.type === "host_summary") {
            preCommitBuffer.push(ev);
            continue;
          }
          committedEvent = ev;
          break;
        }
        if (upstreamClosedBeforeCommit && !signal.aborted) {
          throw new CortexError("upstream_error", "上游响应提前结束（未收到完成事件）", {
            retryable: true,
          });
        }
      } catch (err) {
        await iter.return?.().catch(() => {});
        const cxErr =
          err instanceof CortexError
            ? err
            : new CortexError("upstream_error", err instanceof Error ? err.message : String(err));
        lastError = cxErr;
        const canFailover =
          !signal.aborted && cxErr.code !== "cancelled" && cxErr.code !== "invalid_request";
        attempts.push({
          channelId: cand.channelId,
          model: cand.negotiation.actualModel,
          durationMs: Date.now() - attemptStart,
          statusCode: cxErr.httpStatus,
          errorCode: cxErr.code,
          errorMessage: scrubSensitiveText(cxErr.message),
          retryable: canFailover,
        });
        this.onError?.({
          source: "pipeline",
          requestId,
          route: activeRoute.name,
          channelId: cand.channelId,
          model: cand.negotiation.actualModel,
          statusCode: cxErr.httpStatus,
          errorCode: cxErr.code,
          message: cxErr.message,
          stack: err instanceof Error ? err.stack : undefined,
          details: { retryable: canFailover, preset: activeRoute.toolPolicy },
        });
        if (cxErr.code === "rate_limited") {
          this.cooldowns.setCooldown(cand.channelId, "429 速率限制", 180_000);
        } else if (cxErr.code === "context_overflow") {
          minFailedWindow = Math.max(minFailedWindow, cand.negotiation.windowTokens ?? 0);
        }
        if (!canFailover) break;
        continue;
      }

      const ttftMs = Date.now() - startTs;
      const warnings = cand.negotiation.warning ? [cand.negotiation.warning] : [];
      const meta: PipelineExecutionMeta = {
        requestId,
        route: route.name,
        channelId: cand.channelId,
        actualModel: cand.negotiation.actualModel,
        tier: cand.negotiation.tier,
        effortResolved: cand.negotiation.resolvedEffortWord,
        warnings,
      };

      const self = this;
      const declaredToolNames = hasTools
        ? (rawReq.tools ?? []).map((t) => t.name).filter(Boolean)
        : [];
      const toolParser =
        backend.descriptor.nativeHttp &&
        route.toolPolicy !== "raw" &&
        declaredToolNames.length > 0
          ? createCortexToolStreamParser(declaredToolNames)
          : null;
      const textRestorer = privacy.createStreamRestorer();
      const reasoningRestorer = privacy.createStreamRestorer();
      let capturedUsage: UsageInfo | null = null;
      let hostSummary: Record<string, unknown> | null = null;
      let streamErr: CortexError | null = null;
      let sawDone = false;
      let sawRecoveredToolCall = false;
      let capturedFinishReason: "stop" | "tool_calls" | "length" | null = null;

      async function* wrappedStream(): AsyncIterable<CanonicalEvent> {
        const pushParsedItems = (
          items: ReturnType<NonNullable<typeof toolParser>["push"]>,
          out: CanonicalEvent[],
        ): void => {
          for (const item of items) {
            if (item.type === "tool_call") {
              sawRecoveredToolCall = true;
              out.push({ type: "tool_call", call: privacy.restoreToolCall(item.call) });
            } else {
              const t = textRestorer.push(item.text);
              if (t) out.push({ type: "text_delta", text: t });
            }
          }
        };

        const flushPendingText = (out: CanonicalEvent[]): void => {
          const rTail = reasoningRestorer.flush();
          if (rTail) out.push({ type: "reasoning_delta", text: rTail });
          if (toolParser) {
            pushParsedItems(toolParser.flush(), out);
          }
          const tTail = textRestorer.flush();
          if (tTail) out.push({ type: "text_delta", text: tTail });
        };

        const transformEvent = (ev: CanonicalEvent): CanonicalEvent[] => {
          if (ev.type === "text_delta") {
            if (!toolParser) {
              const t = textRestorer.push(ev.text);
              return t ? [{ type: "text_delta", text: t }] : [];
            }
            const out: CanonicalEvent[] = [];
            pushParsedItems(toolParser.push(ev.text), out);
            return out;
          }
          if (ev.type === "reasoning_delta") {
            const r = reasoningRestorer.push(ev.text);
            return r ? [{ type: "reasoning_delta", text: r }] : [];
          }
          if (ev.type === "tool_call") {
            return [{ type: "tool_call", call: privacy.restoreToolCall(ev.call) }];
          }
          if (ev.type === "usage") {
            capturedUsage = ev.usage;
            const prevCal = self.emaCalibrations.get(calKey) ?? 1.0;
            self.emaCalibrations.set(
              calKey,
              updateEmaCalibration(
                prevCal,
                rawEstTokens,
                ev.usage.promptTokens,
                ev.usage.cachedTokens ?? 0,
              ),
            );
            return [ev];
          }
          if (ev.type === "host_summary") {
            hostSummary = {
              cwd: ev.cwd,
              toolCount: ev.toolCount,
              ...(ev.cmdPreview ? { cmdPreview: ev.cmdPreview } : {}),
              ...(ev.exitCode ? { exitCode: ev.exitCode } : {}),
            };
            return [ev];
          }
          if (ev.type === "done") {
            sawDone = true;
            const out: CanonicalEvent[] = [];
            flushPendingText(out);
            const finalReason =
              ev.finishReason === "length"
                ? "length"
                : sawRecoveredToolCall && ev.finishReason === "stop"
                  ? "tool_calls"
                  : ev.finishReason;
            capturedFinishReason = finalReason;
            out.push({
              type: "done",
              finishReason: finalReason,
            });
            return out;
          }
          return [ev];
        };

        try {
          for (const ev of preCommitBuffer) {
            for (const mapped of transformEvent(ev)) yield mapped;
          }
          if (committedEvent) {
            for (const mapped of transformEvent(committedEvent)) yield mapped;
          }
          while (true) {
            const step = await iter.next();
            if (step.done) break;
            for (const mapped of transformEvent(step.value)) yield mapped;
          }
          if (!sawDone && !signal.aborted) {
            throw new CortexError("upstream_error", "上游响应提前结束（未收到完成事件）", {
              retryable: false,
            });
          }
          const tailEvents: CanonicalEvent[] = [];
          flushPendingText(tailEvents);
          for (const tail of tailEvents) yield tail;
        } catch (err) {
          streamErr =
            err instanceof CortexError
              ? err
              : new CortexError("upstream_error", err instanceof Error ? err.message : String(err));
          self.onError?.({
            source: "stream",
            requestId,
            route: activeRoute.name,
            channelId: cand.channelId,
            model: cand.negotiation.actualModel,
            statusCode: streamErr.httpStatus,
            errorCode: streamErr.code,
            message: streamErr.message,
            stack: err instanceof Error ? err.stack : undefined,
          });
          throw streamErr;
        } finally {
          await iter.return?.().catch(() => {});
          const cancelReason = signal.aborted
            ? "client_aborted"
            : streamErr
              ? `midstream_error:${streamErr.code}`
              : null;
          const loggedStatus = streamErr ? streamErr.httpStatus : signal.aborted ? 499 : 200;
          try {
            self.requests.insert({
              requestId,
              apiKeyId: opts?.apiKeyId ?? null,
              clientKeyId: rawReq.clientKeyId ?? null,
              alias: activeRoute.name,
              profilePreset: activeRoute.toolPolicy,
              backendId: cand.channelId,
              modelRequested: rawReq.model,
              modelActual: cand.negotiation.actualModel,
              statusCode: loggedStatus,
              errorCode: streamErr ? streamErr.code : null,
              ttftMs,
              durationMs: Date.now() - startTs,
              usage: capturedUsage,
              decision: {
                strategy: activeRoute.strategy,
                effortReq: clientEffort ?? activeRoute.targets[cand.index]?.effort,
                effortSource: clientEffort ? "client" : "route",
                effortResolved: cand.negotiation.resolvedEffortWord ?? "—",
                tier: cand.negotiation.tier,
                estTokens,
                windowTokens: cand.negotiation.windowTokens,
                ...(capturedFinishReason ? { finishReason: capturedFinishReason } : {}),
                ...(capturedFinishReason === "length" ? { truncated: true } : {}),
                warnings,
                rejections,
                ...(attempts.length ? { attempts } : {}),
                ...(streamErr ? { errorMessage: scrubSensitiveText(streamErr.message) } : {}),
              },
              privacyHits: privacy.getHitSummary(),
              toolSummary: hostSummary,
              cancelReason,
            });
          } catch (logErr) {
            self.onError?.({
              source: "pipeline",
              requestId,
              route: activeRoute.name,
              errorCode: "request_log_insert_failed",
              message: logErr instanceof Error ? logErr.message : String(logErr),
            });
          }
        }
      }

      return { meta, stream: wrappedStream() };
    }

    const finalErr =
      lastError?.code === "context_overflow"
        ? new CortexError("context_length_exceeded", lastError.message, { httpStatus: 400 })
        : lastError ?? new CortexError("channel_unavailable", "全部候选渠道执行失败");
    const lastAttempt = attempts[attempts.length - 1];

    this.requests.insert({
      requestId,
      apiKeyId: opts?.apiKeyId ?? null,
      clientKeyId: rawReq.clientKeyId ?? null,
      alias: route.name,
      profilePreset: route.toolPolicy,
      backendId: lastAttempt?.channelId ?? null,
      modelRequested: rawReq.model,
      modelActual: lastAttempt?.model ?? null,
      statusCode: finalErr.httpStatus,
      errorCode: finalErr.code,
      durationMs: Date.now() - startTs,
      decision: {
        errorMessage: scrubSensitiveText(finalErr.message),
        attempts,
        rejections,
      },
      privacyHits: privacy.getHitSummary(),
    });
    throw finalErr;
  }
}
