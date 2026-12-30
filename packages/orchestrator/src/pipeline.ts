import { randomUUID } from "node:crypto";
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
import { cleanSystemPrompt } from "@cortex/protocol";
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
  readonly cooldowns = new CooldownManager();
  private emaCalibration = 1.0;

  constructor(deps: {
    registry: ChannelRegistryReader;
    catalog: ModelCatalogReader;
    config: ConfigStore;
    requests: RequestStore;
    onError?: (record: ErrorLogRecord) => void;
  }) {
    this.registry = deps.registry;
    this.catalog = deps.catalog;
    this.config = deps.config;
    this.requests = deps.requests;
    this.onError = deps.onError;
  }

  async run(
    rawReq: CanonicalRequest,
    signal: AbortSignal,
    opts?: { apiKeyId?: string | null },
  ): Promise<{ meta: PipelineExecutionMeta; stream: AsyncIterable<CanonicalEvent> }> {
    const startTs = Date.now();
    const requestId = `req_${randomUUID().slice(0, 8)}`;

    const route = this.config.getRoute(rawReq.model);
    if (!route || !route.enabled) {
      throw new CortexError("route_not_found", `未找到或已停用路由: ${rawReq.model}`);
    }
    const activeRoute = route;

    // Apply reversible privacy encryption outbound
    const privacy = new PrivacySession(this.config.getPrivacySettings());
    const encryptedMessages = privacy.encryptMessages(rawReq.messages);
    const estTokens = estimateInputTokens(
      { ...rawReq, messages: encryptedMessages },
      this.emaCalibration,
    );
    const hasTools = Boolean(rawReq.tools && rawReq.tools.length > 0);

    const eligible: RankedCandidate[] = [];
    const rejections: Array<{ channelId: string; model: string; code?: string; reason?: string }> = [];
    const clientEffort: RouteEffortTarget | undefined = rawReq.thinkingDisabled
      ? "off"
      : rawReq.effort;

    for (let i = 0; i < route.targets.length; i += 1) {
      const target = route.targets[i];
      const backend = this.registry.get(target.channelId);
      const chSetting = this.config.getChannelSetting(target.channelId);
      if (!backend || (chSetting && !chSetting.enabled)) {
        rejections.push({ channelId: target.channelId, model: target.model, reason: "渠道未启用或不可用" });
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
      eligible.push({
        channelId: target.channelId,
        modelId: target.model,
        index: i,
        quotaScore: 0.5,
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
        if (w !== null && w <= minFailedWindow) continue;
      }
      const attemptStart = Date.now();
      const backend = this.registry.get(cand.channelId)!;
      const cleanedMessages = encryptedMessages.map((m) => {
        if ((m.role === "system" || m.role === "developer") && typeof m.content === "string") {
          return {
            ...m,
            content: cleanSystemPrompt(m.content, {
              preset: route.toolPolicy,
              filterSelfSkills: backend.descriptor.filterSelfSkills,
              rewriteBrandLines: backend.descriptor.filterSelfSkills,
              trimOpencodeCodeMode: backend.descriptor.filterSelfSkills,
            }),
          };
        }
        return m;
      });

      const resolvedReq: CanonicalRequest = { ...rawReq, messages: cleanedMessages };
      const iter = backend
        .execute({
          request: resolvedReq,
          actualModel: cand.negotiation.actualModel,
          resolvedEffortWord: cand.negotiation.resolvedEffortWord,
          preset: route.toolPolicy,
          signal,
        })
        [Symbol.asyncIterator]();

      // Delayed commit: wait for FIRST event before returning stream so pre-token errors can failover cleanly
      let firstStep: IteratorResult<CanonicalEvent>;
      try {
        firstStep = await iter.next();
      } catch (err) {
        const cxErr =
          err instanceof CortexError
            ? err
            : new CortexError("upstream_error", err instanceof Error ? err.message : String(err));
        lastError = cxErr;
        attempts.push({
          channelId: cand.channelId,
          model: cand.negotiation.actualModel,
          durationMs: Date.now() - attemptStart,
          statusCode: cxErr.httpStatus,
          errorCode: cxErr.code,
          errorMessage: scrubSensitiveText(cxErr.message),
          retryable: cxErr.retryable,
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
          details: { retryable: cxErr.retryable, preset: activeRoute.toolPolicy },
        });
        if (cxErr.code === "rate_limited") {
          this.cooldowns.setCooldown(cand.channelId, "429 速率限制", 180_000);
        } else if (cxErr.code === "context_overflow") {
          minFailedWindow = Math.max(minFailedWindow, cand.negotiation.windowTokens ?? 0);
        }
        if (!cxErr.retryable || signal.aborted) break;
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
      const textRestorer = privacy.createStreamRestorer();
      const reasoningRestorer = privacy.createStreamRestorer();
      let capturedUsage: UsageInfo | null = null;
      let hostSummary: Record<string, unknown> | null = null;
      let streamErr: CortexError | null = null;

      async function* wrappedStream(): AsyncIterable<CanonicalEvent> {
        const handleEvent = (ev: CanonicalEvent): CanonicalEvent => {
          if (ev.type === "text_delta") {
            return { type: "text_delta", text: textRestorer.push(ev.text) };
          }
          if (ev.type === "reasoning_delta") {
            return { type: "reasoning_delta", text: reasoningRestorer.push(ev.text) };
          }
          if (ev.type === "tool_call") {
            return { type: "tool_call", call: privacy.restoreToolCall(ev.call) };
          }
          if (ev.type === "usage") {
            capturedUsage = ev.usage;
            self.emaCalibration = updateEmaCalibration(
              self.emaCalibration,
              estTokens,
              ev.usage.promptTokens,
              ev.usage.cachedTokens ?? 0,
            );
            return ev;
          }
          if (ev.type === "host_summary") {
            hostSummary = {
              cwd: ev.cwd,
              toolCount: ev.toolCount,
              ...(ev.cmdPreview ? { cmdPreview: ev.cmdPreview } : {}),
              ...(ev.exitCode ? { exitCode: ev.exitCode } : {}),
            };
            return ev;
          }
          return ev;
        };

        try {
          if (!firstStep.done && firstStep.value) {
            yield handleEvent(firstStep.value);
          }
          while (true) {
            const step = await iter.next();
            if (step.done) break;
            yield handleEvent(step.value);
          }
          const rTail = reasoningRestorer.flush();
          if (rTail) yield { type: "reasoning_delta", text: rTail };
          const tTail = textRestorer.flush();
          if (tTail) yield { type: "text_delta", text: tTail };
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
          self.requests.insert({
            requestId,
            apiKeyId: opts?.apiKeyId ?? null,
            clientKeyId: rawReq.clientKeyId ?? null,
            alias: activeRoute.name,
            profilePreset: activeRoute.toolPolicy,
            backendId: cand.channelId,
            modelRequested: rawReq.model,
            modelActual: cand.negotiation.actualModel,
            statusCode: streamErr ? streamErr.httpStatus : 200,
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
              warnings,
              rejections,
              ...(attempts.length ? { attempts } : {}),
              ...(streamErr ? { errorMessage: scrubSensitiveText(streamErr.message) } : {}),
            },
            privacyHits: privacy.getHitSummary(),
            toolSummary: hostSummary,
            cancelReason: signal.aborted ? "client_aborted" : streamErr?.code === "cancelled" ? "cancelled" : null,
          });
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
