import type { IncomingMessage, ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { BackendError } from "../../packages/backend-adapters/error.ts";
import { codexDiagnosticKeys } from "../../packages/backend-adapters/codex-diagnostics.ts";
import {
  toolJsonDiagnosticKeys,
  toolJsonCorrectionHint,
} from "../../packages/core/tool-json.ts";
import { schedulingIdentity } from "../../packages/core/workloads.ts";
import { SseWriter } from "../../packages/core/sse-writer.ts";
import {
  emitErrorEvent,
  FAILURE_STAGES,
  FAILURE_STAGE_NAMES,
  SSE_DIAGNOSTIC_KEYS,
  UPSTREAM_STREAM_DIAGNOSTIC_KEYS,
  WORKBUDDY_INIT_DETAIL_NAMES,
} from "../../packages/core/error-log.ts";
import {
  isFailoverEligibleError,
  sanitizePublicErrorMessage,
  type DecisionCandidateTrace,
} from "../../packages/core/routing-pool.ts";
import { hasSelfHop } from "../../packages/core/loop-guard.ts";
import {
  privacyMaskingMiddleware,
  runOnStreamChunk,
  type GatewayMiddlewareContext,
} from "../../packages/core/middleware.ts";
import {
  maskRequestPayload,
  openPrivacy,
  privacyConfigured,
  privacyCounts,
  restorePrivacyText,
  restorePrivacyToolArguments,
  type PrivacySession,
} from "../../packages/core/privacy-pipeline.ts";
import type { ConversationTracker } from "../../packages/core/conversation-tracker.ts";
import { failureAdvice } from "../../packages/core/failure-advice.ts";
import {
  normalizeUsage,
  openAIUsage,
  sumKnownUsage,
  type TokenUsage,
} from "../../packages/core/usage.ts";
import { resourceLimits } from "../../packages/core/resource-limits.ts";
import type { Scheduler, ToolLedger } from "../../packages/core/runtime.ts";
import type { KeyIdentity } from "../../packages/core/key-registry.ts";
import {
  compatibilityFields,
  negotiateParameters,
} from "../../packages/core/parameters.ts";
import {
  normalizeMessages,
  nativeToolResult,
  DelimitedTextStream,
  requestProfile,
  compileTools,
  toolProtocol,
  digest,
  fail,
} from "../../packages/core/protocol.ts";
import { body, json, sendGatewayError } from "./http-utils.ts";

export type ChatPipelineDeps = {
  bridgeProtocol?: "anthropic" | "openai-responses";
  id: string;
  started: number;
  config: any;
  requestKey: KeyIdentity;
  authenticatedOwner: string;
  execution: ReturnType<typeof schedulingIdentity>;
  adapters: Record<string, any>;
  store: any;
  ledger: ToolLedger;
  scheduler: Scheduler;
  progress: any;
  readiness: any;
  quotas: any;
  routingPool: any;
  conversations: ConversationTracker;
  requestBudgetMs: number;
};

export async function handleChatCompletions(
  req: IncomingMessage,
  res: ServerResponse,
  deps: ChatPipelineDeps,
) {
  const {
    id,
    started,
    config,
    requestKey,
    authenticatedOwner,
    execution,
    adapters,
    store,
    ledger,
    scheduler,
    progress,
    readiness,
    quotas,
    routingPool,
    conversations,
    requestBudgetMs,
  } = deps;
    let selected: any,
      alias: string | undefined,
      recorded = false;
    let firstContentMs: number | null = null;
    let firstReasoningMs: number | null = null;
    let reasoningText = "";
    let usage: TokenUsage | null = null;
    let attemptsStarted = 0;
    const previousAttempts: { usage: TokenUsage | null; complete: boolean }[] =
      [];
    let executorId: string | null = null;
    let ignoredParameters: string[] = [];
    let reasoningEnabled: boolean | undefined;
    let progressId: string | null = null;
    let releaseReservation = () => {};
    const backendTimings: Record<string, number> = {};
    const requestShape: Record<string, number> = {
      wire_protocol: deps.bridgeProtocol === "anthropic" ? 1 : deps.bridgeProtocol === "openai-responses" ? 2 : 0,
    };
    let privacySession: PrivacySession | null = null;
    let privacyEnabled = false;
    let privacyBlockedFlag = false;
    let privacyMs = 0;
    let consumed: string | null = null,
      dispatched = false,
      backendCompleted = false;
    let currentStage: number = FAILURE_STAGES.parse_request;
    let streamRequested = false;
    let lastHttpStatus: number | undefined;
    const record = (
      status: string,
      errorCode?: string,
      errorReason?: string,
    ) => {
      if (recorded) return;
      recorded = true;
      if (sse) {
        for (const [k, v] of Object.entries(sse.snapshot())) {
          if (Number.isFinite(v) && requestShape[k] === undefined) {
            requestShape[k] = v;
          }
        }
      }
      if (status !== "succeeded") {
        requestShape.failure_stage ??= currentStage;
        if (lastHttpStatus !== undefined)
          requestShape.http_status = lastHttpStatus;
      }
      progress.update(
        progressId,
        status === "succeeded"
          ? "succeeded"
          : status === "cancelled"
            ? "cancelled"
            : "failed",
        errorCode,
      );
      Object.assign(requestShape, {
        backend_dispatched: dispatched ? 1 : 0,
        backend_completed: backendCompleted ? 1 : 0,
        client_content_exposed: firstContentMs === null ? 0 : 1,
      });
      requestShape.privacy_enabled = privacyEnabled ? 1 : 0;
      requestShape.privacy_blocked = privacyBlockedFlag ? 1 : 0;
      requestShape.privacy_ms = Math.max(0, Math.round(privacyMs));
      const privacyHits = privacyCounts(privacySession);
      for (const [rule, hits] of Object.entries(privacyHits.byRule))
        requestShape[`privacy_${rule}`] = hits;
      requestShape.privacy_hits = privacyHits.hits;
      const meteredUsage = sumKnownUsage([
        ...previousAttempts.map((a) => a.usage),
        usage,
      ]);
      const meteringComplete =
        backendCompleted &&
        !!usage &&
        previousAttempts.every((a) => a.complete && a.usage);
      const extraUsage = sumKnownUsage(previousAttempts.map((a) => a.usage));
      requestShape.model_attempts = attemptsStarted;
      if (previousAttempts.length) {
        requestShape.additional_model_calls = previousAttempts.length;
        requestShape.additional_usage_missing = previousAttempts.filter(
          (a) => !a.usage || !a.complete,
        ).length;
        if (extraUsage)
          requestShape.additional_total_tokens = extraUsage.totalTokens;
      }
      const durationMs = Date.now() - started;
      store.record({
        id,
        alias,
        keyId: requestKey?.id,
        keyName: requestKey?.name,
        backend: selected?.adapter,
        model: selected?.model,
        status,
        errorCode,
        errorReason,
        durationMs,
        ignoredParameters,
        usage: meteredUsage,
        usageStatus: meteredUsage
          ? meteringComplete
            ? "reported"
            : "partial"
          : "unavailable",
        firstContentMs,
        firstReasoningMs,
        reasoningChars: Array.from(reasoningText).length,
        reasoningStatus: reasoningText
          ? "provided"
          : reasoningEnabled === false
            ? "disabled"
            : status === "succeeded" && reasoningEnabled === true
              ? "not_provided"
              : "unknown",
        backendTimings,
        requestShape,
        toolRoundId: consumed,
        executorId,
        taskId: execution?.task,
        workload: execution?.kind,
        workloadSource: execution?.source,
      });
      if (status !== "succeeded") {
        const endpoint =
          deps.bridgeProtocol === "anthropic"
            ? "/v1/messages"
            : deps.bridgeProtocol === "openai-responses"
              ? "/v1/responses"
              : "/v1/chat/completions";
        const sseMetrics: Record<string, number> = {};
        for (const k of SSE_DIAGNOSTIC_KEYS) {
          if (Number.isFinite(requestShape[k])) sseMetrics[k] = requestShape[k];
        }
        const extraMetrics: Record<string, number> = {};
        for (const k of [
          "model_attempts",
          "fallback_attempts",
          "format_repairs",
          "backend_dispatched",
          "backend_completed",
          "client_content_exposed",
          "upstream_response_bytes",
          "upstream_sse_frames",
          "upstream_tool_deltas",
          "upstream_done_received",
          "upstream_finish_code",
          "model_elapsed_ms",
          "model_idle_ms",
          "model_progress_events",
          "model_body_chars",
          "model_summary_chars",
          "tool_json_error_category",
        ]) {
          if (Number.isFinite(requestShape[k]))
            extraMetrics[k] = requestShape[k];
        }
        const wbDetail =
          Number.isFinite(requestShape.workbuddy_init_detail) &&
          requestShape.workbuddy_init_detail > 0
            ? WORKBUDDY_INIT_DETAIL_NAMES[requestShape.workbuddy_init_detail]
            : undefined;
        emitErrorEvent({
          event: status === "cancelled" ? "request_cancelled" : "request_failed",
          request_id: id,
          endpoint,
          alias,
          backend: selected?.adapter,
          model: selected?.model,
          status,
          http_status: lastHttpStatus,
          stage: FAILURE_STAGE_NAMES[requestShape.failure_stage] ?? "unknown",
          error_code: errorCode,
          error_reason: errorReason,
          detail: wbDetail,
          duration_ms: durationMs,
          first_content_ms: firstContentMs,
          first_reasoning_ms: firstReasoningMs,
          stream: streamRequested,
          task_id: execution?.task,
          upstream_status: requestShape.upstream_status,
          exit_code: requestShape.workbuddy_exit_code,
          timings: backendTimings,
          sse: sseMetrics,
          metrics: extraMetrics,
        });
      }
    };
    const cancel = new AbortController();
    const responseCancel = new AbortController();
    let sse: SseWriter | undefined;
    let requestTimer: ReturnType<typeof setTimeout> | undefined;
    res.on("close", () => {
      if (!res.writableEnded) {
        cancel.abort();
        responseCancel.abort();
        if (alias) {
          const sseErr = sse?.error instanceof BackendError ? sse.error : null;
          if (sseErr) {
            for (const key of SSE_DIAGNOSTIC_KEYS)
              if (Number.isFinite(sseErr.diagnostics[key]))
                requestShape[key] = sseErr.diagnostics[key];
            currentStage = FAILURE_STAGES.downstream_write;
            record(
              sseErr.code === "cancelled" ? "cancelled" : "failed",
              sseErr.code,
              sseErr.reason,
            );
          } else {
            record("cancelled", "cancelled", "downstream_closed");
          }
        }
      }
    });
  Object.assign(requestShape, execution.numeric);
  try {
      requestTimer = setTimeout(
        () =>
          cancel.abort(
            new BackendError(
              "upstream_timeout",
              "Local end-to-end request budget exceeded; automatic replay is disabled",
              "request_total_timeout",
              {
                diagnostics: {
                  request_elapsed_ms: Date.now() - started,
                  request_timeout_ms: requestBudgetMs,
                },
              },
            ),
          ),
        Math.max(1, requestBudgetMs - (Date.now() - started)),
      );
      requestTimer.unref();
      let value = await body(req, (size) => {
        requestShape.body_bytes = size;
      });
      Object.assign(requestShape, requestProfile(value));
      if (
        !value ||
        typeof value !== "object" ||
        Array.isArray(value) ||
        typeof value.model !== "string"
      )
        fail("invalid_request", "Expected an object with model");
      alias = value.model;
      streamRequested = Boolean(value.stream);
      currentStage = FAILURE_STAGES.route_select;
      selected = Object.hasOwn(config.aliases, alias!)
        ? config.aliases[alias!]
        : null;
      if (!selected?.enabled)
        fail("model_unavailable", "Alias is disabled or unknown");
      const allowed = new Set([
        "model",
        "messages",
        "stream",
        "stream_options",
        "tools",
        "tool_choice",
        "parallel_tool_calls",
        "reasoning_effort",
        "reasoning_summary",
        ...compatibilityFields,
      ]);
      for (const field of Object.keys(value))
        if (!allowed.has(field))
          fail("unsupported_parameter", `Unsupported parameter: ${field}`);
      ignoredParameters = negotiateParameters(
        value,
        config.parameterPolicy ?? "strict",
      );
      if (ignoredParameters.length) {
        res.setHeader(
          "x-gateway-ignored-parameters",
          ignoredParameters.join(","),
        );
        res.setHeader("x-gateway-parameter-policy", "compatible");
      }
      if (value.stream !== undefined && typeof value.stream !== "boolean")
        fail("invalid_request", "stream must be boolean");
      if (
        value.stream_options !== undefined &&
        (!value.stream_options ||
          Object.keys(value.stream_options).some(
            (k) => k !== "include_usage",
          ) ||
          typeof value.stream_options.include_usage !== "boolean")
      )
        fail(
          "unsupported_parameter",
          "Unsupported stream_options",
          "unsupported_stream_options",
        );
      if (
        value.parallel_tool_calls !== undefined &&
        typeof value.parallel_tool_calls !== "boolean"
      )
        fail("invalid_request", "parallel_tool_calls must be boolean");
      privacyEnabled = privacyConfigured(config);
      const privacyStartedAt = privacyEnabled ? Date.now() : 0;
      const privacy = await openPrivacy(config, authenticatedOwner);
      privacyEnabled = privacy.enabled;
      privacySession = privacy.session;
      if (privacy.enabled && privacy.session)
        value = maskRequestPayload(value, privacy.session);
      if (privacyStartedAt)
        privacyMs += Math.max(0, Date.now() - privacyStartedAt);
      const normalized = normalizeMessages(value.messages);
      if (
        privacy.enabled &&
        (normalized.images.length > 0 || normalized.media.length > 0)
      )
        fail(
          "privacy_blocked",
          "Privacy protection blocked this request",
          "privacy_binary_attachment",
        );
      const routeBase = selected;
      const conversationId = conversations.resolve(
        authenticatedOwner,
        normalized.messages,
      );
      const poolSessionKey = `${authenticatedOwner}:${alias}:${conversationId}`;
      const activeMiddlewares = [privacyMaskingMiddleware];
      const mwCtx: GatewayMiddlewareContext = {
        alias: alias!,
        sessionKey: poolSessionKey,
        stream: Boolean(value.stream),
        privacyMasking: privacy.enabled,
        privacySession: privacy.session ?? undefined,
        state: {},
      };
      const runChunk = (
        chunk: string,
        flush: boolean,
        channel: string,
      ): string => {
        if (!mwCtx.privacyMasking)
          return runOnStreamChunk(activeMiddlewares, chunk, mwCtx, flush, channel);
        const startedAt = Date.now();
        try {
          return runOnStreamChunk(activeMiddlewares, chunk, mwCtx, flush, channel);
        } finally {
          privacyMs += Math.max(0, Date.now() - startedAt);
        }
      };
      if (routeBase.fallbackEnabled) {
        void quotas.report(false).catch(() => {});
      }
      const totalTextChars = normalized.messages.reduce(
        (n, m) => n + m.content.length,
        0,
      );
      const quotaSnap =
        typeof quotas.cachedSnapshot === "function"
          ? quotas.cachedSnapshot()
          : undefined;
      const decisionTrace: {
        candidates: DecisionCandidateTrace[];
        stickyHit: boolean;
      } = { candidates: [], stickyHit: false };
      if (hasSelfHop(req.headers)) {
        fail(
          "routing_loop_blocked",
          "已拦截循环转发请求：检测到上游代理将请求重新发回了本机 Cortex",
          "self_hop_detected",
        );
      }
      const candidates = routingPool.selectCandidates(
        alias!,
        routeBase,
        {
          sessionKey: poolSessionKey,
          hasImages: normalized.images.length > 0,
          hasMedia: normalized.media.length > 0,
          hasTools: Array.isArray(value.tools) && value.tools.length > 0,
          preferReasoning:
            routeBase.capabilities?.reasoning !== false &&
            value.reasoning_summary !== "none",
          estimatedTokens: Math.ceil(totalTextChars / 3),
          quotaByBackend: quotaSnap,
          inFlightByBackend: scheduler.perBackend,
          adapters,
        },
        decisionTrace,
      );
      const failoverTrail: string[] = [];
      const decisionId =
        typeof routingPool.recordDecision === "function"
          ? routingPool.recordDecision({
              alias: alias!,
              sessionKey: conversationId,
              strategy:
                routeBase.routingStrategy === "ordered" ? "ordered" : "smart",
              stickyMode: routeBase.stickyMode ?? "auto",
              stickyHit: decisionTrace.stickyHit,
              chosen: candidates[0]
                ? {
                    adapter: candidates[0].adapter,
                    model: candidates[0].model,
                    effort: candidates[0].effort,
                  }
                : null,
              candidates: decisionTrace.candidates,
              effortRequested: value.reasoning_effort ?? routeBase.effort,
              failoverTrail,
              ttftMs: null,
              emittedReasoning: null,
              cachedInputTokens: null,
              outcome: "pending",
            }).id
          : undefined;
      let reservedTarget: { adapter: string; model: string } | null = null;
      const acquireReservation = (adapter: string, model: string) => {
        if (
          reservedTarget &&
          reservedTarget.adapter === adapter &&
          reservedTarget.model === model
        )
          return;
        if (reservedTarget && typeof routingPool.releaseCandidate === "function") {
          routingPool.releaseCandidate(
            reservedTarget.adapter,
            reservedTarget.model,
          );
        }
        if (typeof routingPool.reserveCandidate === "function") {
          routingPool.reserveCandidate(adapter, model);
          reservedTarget = { adapter, model };
        }
      };
      releaseReservation = () => {
        if (reservedTarget && typeof routingPool.releaseCandidate === "function") {
          routingPool.releaseCandidate(
            reservedTarget.adapter,
            reservedTarget.model,
          );
        }
        reservedTarget = null;
      };
      if (routeBase.fallbackEnabled && candidates[0]) {
        acquireReservation(candidates[0].adapter, candidates[0].model);
      }
      selected = {
        ...routeBase,
        adapter: candidates[0].adapter,
        model: candidates[0].model,
        effort: candidates[0].effort,
      };
      let nativeTools = adapters[selected.adapter]?.toolCallMode === "native";
      const tools = compileTools(value.tools);
      Object.assign(requestShape, {
        messages: normalized.messages.length,
        tools: tools.size,
        text_chars: normalized.messages.reduce(
          (n, m) => n + m.content.length,
          0,
        ),
      });
      if (
        normalized.images.length &&
        (!selected.capabilities?.images ||
          adapters[selected.adapter]?.supportsImages === false)
      )
        fail("unsupported_image", "Image input is disabled for this alias", "alias_image_disabled");
      if (
        selected.adapter === "antigravity-client" &&
        normalized.images.some(
          (image) => image.detail && image.detail !== "auto",
        )
      )
        fail(
          "unsupported_parameter",
          "Antigravity image detail control is unavailable; omit detail or use auto.",
          "image_detail_unsupported",
        );
      if (
        tools.size &&
        (!selected.capabilities?.tools ||
          (!nativeTools && config.experimentalToolProtocol !== true))
      )
        fail(
          "unsupported_tools",
          "Client tools require explicit text protocol capability",
        );
      if (
        value.reasoning_summary !== undefined &&
        !["auto", "none"].includes(value.reasoning_summary)
      )
        fail(
          "unsupported_parameter",
          "reasoning_summary must be auto or none",
          "invalid_reasoning_summary",
        );
      const reasoningSupported =
        adapters[selected.adapter]?.supportsReasoningSummary !== false;
      if (value.reasoning_summary === "auto" && !reasoningSupported)
        res.setHeader(
          "x-gateway-reasoning-status",
          "unavailable-for-client-transport",
        );
      const includeReasoning =
        reasoningSupported &&
        selected.capabilities?.reasoning !== false &&
        value.reasoning_summary !== "none";
      reasoningEnabled = includeReasoning;
      const supportsReasoningEffort = (adapter: string) =>
        [
          "codex-client",
          "phanthy-client",
          "trae-client",
          "trae-direct-client",
          "minimax-client",
          "lobsterai-client",
          "doubao-client",
        ].includes(adapter) || adapter.startsWith("openai:");
      let effort = value.reasoning_effort ?? selected.effort;
      if (
        effort !== undefined &&
        !routeBase.fallbackEnabled &&
        !supportsReasoningEffort(selected.adapter)
      )
        fail(
          "unsupported_parameter",
          "This route selects reasoning intensity by model tier; omit reasoning_effort for this model",
          "reasoning_effort_fixed_by_model",
        );
      if (
        effort !== undefined &&
        ![
          "none",
          "minimal",
          "low",
          "medium",
          "high",
          "xhigh",
          "max",
          "ultra",
        ].includes(effort)
      )
        fail(
          "unsupported_parameter",
          "Unsupported reasoning effort",
          "invalid_reasoning_effort",
        );
      let protocol = toolProtocol(
        tools,
        value.tool_choice ?? "auto",
        value.parallel_tool_calls ?? true,
      );
      const definitions = digest(
        [...tools.values()]
          .map((t) => t.spec)
          .sort((a, b) => a.function.name.localeCompare(b.function.name)),
      );
      const scopeData = routeBase.fallbackEnabled
        ? {
            owner: authenticatedOwner,
            alias,
            pool: true,
            capabilities: routeBase.capabilities,
          }
        : {
            owner: authenticatedOwner,
            alias,
            adapter: selected.adapter,
            model: selected.model,
            capabilities: selected.capabilities,
          };
      const scope = digest(scopeData);
      // Display-summary visibility does not change client tool authorization.
      // Keep key, alias, real model and executable/image capabilities bound.
      const displayEquivalentScopes = [true, false, undefined].map(
        (reasoning) =>
          digest({
            ...scopeData,
            capabilities: { ...selected.capabilities, reasoning },
          }),
      );
      currentStage = FAILURE_STAGES.tool_ledger;
      consumed = ledger.consume(
        scope,
        definitions,
        normalized.messages,
        displayEquivalentScopes,
      );
      // Tool output is buffered until the entire negotiated protocol has been validated.
      const liveStream =
        !!value.stream &&
        (!protocol || (!nativeTools && protocol.canStreamText));
      const warnings: any[] = [];
      if (ignoredParameters.length)
        warnings.push({
          code: "parameters_not_applied",
          parameters: ignoredParameters,
        });
      if (value.reasoning_summary === "auto" && !reasoningSupported)
        warnings.push({
          code: "reasoning_summary_unavailable",
          reason: "client_transport_does_not_expose_summary",
        });
      const base = {
        id,
        created: Math.floor(Date.now() / 1000),
        model: alias,
        ...(warnings.length ? { gateway_warnings: warnings } : {}),
      };
      let streaming = false;
      const event = (delta: any, finish: any = null) => {
        if (res.destroyed) return;
        if (delta.content || delta.tool_calls?.length)
          firstContentMs ??= Date.now() - started;
        if (!streaming) {
          streaming = true;
          res.writeHead(200, {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-cache, no-transform",
            connection: "keep-alive",
            "x-gateway-stream-mode":
              selected.adapter === "antigravity-client" &&
              !normalized.images.length &&
              !normalized.media.length &&
              !includeReasoning
                ? "buffered"
                : protocol
                  ? "incremental-text-buffered-tools"
                  : "incremental",
          });
        }
        sse ??= new SseWriter(res, responseCancel.signal, () => cancel.abort());
        sse.write(
          "data: " +
            JSON.stringify({
              ...base,
              object: "chat.completion.chunk",
              choices: [{ index: 0, delta, finish_reason: finish }],
            }) +
            "\n\n",
        );
      };
      let emitted = false;
      let reasoningClosed = false;
      let textStream: DelimitedTextStream | undefined;
      let reasoningSent = 0;
      let receivedBodyBytes = 0;
      const flushReasoning = (final = false) => {
        if (!value.stream || reasoningClosed) return;
        const hasNew = reasoningSent < reasoningText.length;
        if (!hasNew && !final) return;
        const raw = hasNew ? reasoningText.slice(reasoningSent) : "";
        if (hasNew) {
          reasoningSent = reasoningText.length;
        }
        const outText = mwCtx.privacyMasking
          ? runChunk(raw, final, "reasoning")
          : raw;
        if (outText) {
          event({ role: "assistant", reasoning_content: outText });
          firstReasoningMs ??= Date.now() - started;
        }
        if (final) reasoningClosed = true;
      };
      const receiveReasoning = (text: string) => {
        if (cancel.signal.aborted) return;
        if (typeof text !== "string")
          fail("invalid_upstream_response", "Invalid display summary delta");
        if (!text) return;
        if (
          Buffer.byteLength(reasoningText) + Buffer.byteLength(text) >
          resourceLimits.summaryBytes
        )
          fail(
            "upstream_too_large",
            "Display summary exceeds the local memory protection limit",
            "summary_size_limit",
          );
        reasoningText += text;
        // Stream reasoning immediately by default; only buffer until text/tool
        // envelope validation when streamToolReasoning is explicitly set to false.
        if (!protocol || emitted || config.streamToolReasoning !== false)
          flushReasoning();
      };
      progressId = progress.begin(
        authenticatedOwner,
        req.headers["x-gateway-trace-id"],
        alias!,
      );
      const captureQueue = (stats: Record<string, number>) => {
        backendTimings.queue_ms = stats.queue_ms;
        for (const [key, value] of Object.entries(stats))
          if (Number.isFinite(value)) requestShape["scheduler_" + key] = value;
      };
      let correctionHint = "";
      const queuedAt = Date.now();
      let output!: { content: string; usage: unknown; reasoning?: string };
      let parsed!: { content: string; toolCalls: any[] };
      let ledgerReply: { content: string; toolCalls: any[] } | null = null;
      try {
      for (let candIdx = 0; candIdx < candidates.length; candIdx++) {
        const cand = candidates[candIdx];
        const candStarted = Date.now();
        if (routeBase.fallbackEnabled) {
          acquireReservation(cand.adapter, cand.model);
        }
        selected = {
          ...routeBase,
          adapter: cand.adapter,
          model: cand.model,
          effort: cand.effort,
        };
        correctionHint = "";
        nativeTools = adapters[selected.adapter]?.toolCallMode === "native";
        effort = supportsReasoningEffort(selected.adapter)
          ? (value.reasoning_effort ?? selected.effort)
          : undefined;
        try {
          if (readiness) {
            currentStage = FAILURE_STAGES.preflight;
            const checking = Date.now();
            const checked = await readiness.assertRoute(selected, {
              images: normalized.images.length > 0,
              effort,
              adaptEffort: !!routeBase.fallbackEnabled,
            });
            if (routeBase.fallbackEnabled && checked && "effort" in checked) {
              effort = checked.effort;
            }
            backendTimings.preflight_ms = Date.now() - checking;
            requestShape.preflight_passed = 1;
          }
          currentStage = FAILURE_STAGES.queue;
          const runResult = await scheduler.run<{
            output: { content: string; usage: unknown; reasoning?: string };
            parsed: { content: string; toolCalls: any[] };
          }>(
            selected.adapter,
            cancel.signal,
            async () => {
              dispatched = true;
              backendTimings.queue_ms = Date.now() - queuedAt;
              for (let attempt = 0; attempt < 2; attempt++) {
                backendCompleted = false;
                usage = null;
                reasoningText = "";
                reasoningSent = 0;
                receivedBodyBytes = 0;
                firstReasoningMs = null;
                emitted = false;
                reasoningClosed = false;
                if (privacyEnabled && privacySession)
                  privacySession.resetStreamState();
                textStream = protocol?.textStream((text: string) => {
                  emitted = true;
                  flushReasoning(true);
                  const outText = mwCtx.privacyMasking
                    ? runChunk(text, false, "content")
                    : text;
                  if (outText) event({ role: "assistant", content: outText });
                });
                const messages = protocol
                  ? [
                      { role: "system", content: protocol.prefixInstruction },
                      ...normalized.messages,
                      {
                        role: "system",
                        content:
                          (attempt
                            ? "The previous model attempt failed before releasing any answer or function request. Return the intended answer using the exact current response-format control. Do not execute any function yourself. " +
                              correctionHint +
                              "\n"
                            : "") + protocol.instruction,
                      },
                    ]
                  : normalized.messages;
                try {
                  currentStage = FAILURE_STAGES.backend_connect;
                  progress.update(progressId, "connecting_client");
                  backendTimings.backend_started_ms ??= Date.now() - started;
                  attemptsStarted++;
                  const output: {
                    content: string;
                    usage: unknown;
                    reasoning?: string;
                    nativeToolCalls?: any[];
                  } = await adapters[selected.adapter].complete(
                    selected.model,
                    messages,
                    cancel.signal,
                    {
                      ...(nativeTools
                        ? {
                            nativeChat: {
                              ...value,
                              messages: [
                                ...value.messages.map((m: any) => ({
                                  role: m.role,
                                  content: m.content,
                                  ...(m.tool_calls
                                    ? { tool_calls: m.tool_calls }
                                    : {}),
                                  ...(m.tool_call_id
                                    ? { tool_call_id: m.tool_call_id }
                                    : {}),
                                  ...(typeof m.reasoning_content === "string"
                                    ? { reasoning_content: m.reasoning_content }
                                    : {}),
                                })),
                                ...(attempt && correctionHint
                                  ? [
                                      {
                                        role: "system",
                                        content:
                                          "The previous model attempt failed tool validation before any tool was executed. " +
                                          correctionHint,
                                      },
                                    ]
                                  : []),
                              ],
                              tools: [...tools.values()].map((t) => t.spec),
                            },
                          }
                        : {}),
                      execution: {
                        executorId,
                        sessionId: conversationId,
                        taskId: execution!.task,
                        kind: execution!.kind,
                        workload: execution!.workload,
                      },
                      images: normalized.images,
                      media: normalized.media,
                      responseProtocol: protocol
                        ? {
                            resultOpen: protocol.resultOpen,
                            textOpen: protocol.textOpen,
                            contextOpen: `<gateway_context_${digest(protocol.prefixInstruction).slice(0, 12)}>`,
                            prefixInstruction: protocol.prefixInstruction,
                            instruction: protocol.instruction,
                            repair: attempt > 0,
                          }
                        : undefined,
                      onUsage: (value: any) => {
                        const measured = normalizeUsage(
                          value,
                          selected.adapter,
                        );
                        if (measured) usage = measured;
                      },
                      onStage: (stage: string) => {
                        const states: Record<string, any> = {
                          client_ready_ms: "preparing_request",
                          model_ready_ms: "waiting_model",
                          session_ready_ms: "waiting_model",
                          turn_ack_ms: "waiting_model",
                          first_summary_ms: "receiving_summary",
                          first_body_ms: "receiving_answer",
                        };
                        if (states[stage]) {
                          progress.update(progressId, states[stage]);
                          backendTimings[stage] ??= Date.now() - started;
                          if (
                            stage === "turn_ack_ms" ||
                            stage === "first_summary_ms" ||
                            stage === "first_body_ms"
                          ) {
                            currentStage = FAILURE_STAGES.backend_stream;
                          }
                        }
                      },
                      onInputStats: (stats: Record<string, number>) => {
                        for (const key of [
                          ...codexDiagnosticKeys,
                          "images_received",
                          "images_forwarded",
                          "image_bytes_received",
                          "image_bytes_forwarded",
                          "codex_frame_peak_bytes",
                          "codex_frame_limit",
                          "codex_received_bytes",
                          "model_context_window",
                          "serialized_prompt_bytes",
                          "input_step_token_limit",
                          "model_elapsed_ms",
                          "model_idle_ms",
                          "model_progress_events",
                          "model_summary_chars",
                          "model_body_chars",
                          "timeout_first_progress_ms",
                          "timeout_idle_ms",
                          "timeout_total_ms",
                          "upstream_response_bytes",
                          "upstream_response_limit",
                          "raw_response_chars",
                          "modified_response_chars",
                          "raw_frame_present",
                          "modified_frame_present",
                          "upstream_status",
                          ...UPSTREAM_STREAM_DIAGNOSTIC_KEYS,
                        ])
                          if (Number.isFinite(stats[key]) && stats[key] >= 0)
                            requestShape[key] =
                              key === "upstream_response_bytes"
                                ? Math.max(requestShape[key] ?? 0, stats[key])
                                : stats[key];
                      },
                      effort,
                      ...(routeBase.fallbackEnabled ? { adaptEffort: true } : {}),
                      reasoningSummary: includeReasoning ? "auto" : "none",
                      onReasoning: includeReasoning
                        ? receiveReasoning
                        : undefined,
                      onDelta: liveStream
                        ? (text: string) => {
                            receivedBodyBytes += Buffer.byteLength(text);
                            if (receivedBodyBytes > resourceLimits.outputBytes)
                              fail(
                                "upstream_too_large",
                                "Answer exceeds the local memory protection limit",
                                "output_size_limit",
                              );
                            if (protocol) textStream?.push(text);
                            else {
                              emitted = true;
                              flushReasoning(true);
                              const outText = mwCtx.privacyMasking
                                ? runChunk(text, false, "content")
                                : text;
                              if (outText) event({ role: "assistant", content: outText });
                            }
                          }
                        : undefined,
                    },
                  );
                  backendCompleted = true;
                  usage = normalizeUsage(output.usage, selected.adapter);
                  cancel.signal.throwIfAborted();
                  if (includeReasoning && output.reasoning !== undefined) {
                    if (
                      typeof output.reasoning !== "string" ||
                      !output.reasoning.startsWith(reasoningText)
                    )
                      fail(
                        "invalid_upstream_response",
                        "Display summary does not match the completed response",
                      );
                    receiveReasoning(
                      output.reasoning.slice(reasoningText.length),
                    );
                  }
                  if (
                    Buffer.byteLength(output.content) >
                    resourceLimits.outputBytes
                  )
                    fail(
                      "upstream_too_large",
                      "Answer exceeds the local memory protection limit",
                      "output_size_limit",
                    );
                  currentStage = FAILURE_STAGES.tool_parse;
                  const parsed = nativeTools
                    ? nativeToolResult(
                        output,
                        tools,
                        value.tool_choice ?? "auto",
                        value.parallel_tool_calls ?? true,
                      )
                    : protocol
                      ? protocol.parse(output.content)
                      : { content: output.content, toolCalls: [] };
                  if (
                    emitted &&
                    protocol &&
                    !parsed.toolCalls.length &&
                    textStream &&
                    parsed.content.startsWith(textStream.emitted) &&
                    parsed.content.length > textStream.emitted.length
                  ) {
                    textStream.output(
                      parsed.content.slice(textStream.emitted.length),
                    );
                  }
                  if (
                    emitted &&
                    protocol &&
                    (parsed.toolCalls.length ||
                      textStream?.emitted !== parsed.content)
                  )
                    fail(
                      "invalid_tool_response",
                      "Streamed text does not match the completed response",
                    );
                  return { output, parsed };
                } catch (error) {
                  if (error instanceof BackendError) {
                    for (const key of toolJsonDiagnosticKeys)
                      if (
                        Number.isFinite(error.diagnostics[key]) &&
                        error.diagnostics[key] >= 0
                      )
                        requestShape[key] = error.diagnostics[key];
                    if (
                      error.reason === "invalid_json" ||
                      error.reason === "native_invalid_json"
                    )
                      requestShape.tool_json_failures =
                        (requestShape.tool_json_failures ?? 0) + 1;
                  }
                  const formatFailure =
                    backendCompleted &&
                    error instanceof BackendError &&
                    error.code === "invalid_tool_response" &&
                    [
                      "unframed_tool_call",
                      "frame_mismatch",
                      "text_frame_invalid",
                      "invalid_json",
                      "invalid_structure",
                      "invalid_arguments",
                      "unknown_tool",
                      "native_invalid_json",
                      "native_invalid_arguments",
                      "native_invalid_structure",
                      "call_required",
                      "wrong_tool",
                    ].includes(error.reason ?? "");
                  const terminalTransient =
                    error instanceof BackendError &&
                    error.code === "codex_turn_failed" &&
                    error.completionKnown &&
                    error.retryable;
                  const elapsedMs = Date.now() - started;
                  const remainingMs = requestBudgetMs - elapsedMs;
                  const correctionDelayMs = 250;
                  const hasRepairBudget =
                    elapsedMs + correctionDelayMs < requestBudgetMs &&
                    (elapsedMs < 120_000 || remainingMs >= elapsedMs * 1.25);
                  const canRepair =
                    attempt === 0 &&
                    selected.adapter !== "doubao-client" &&
                    protocol &&
                    (!res.headersSent ||
                      (!!value.stream && firstContentMs === null)) &&
                    firstContentMs === null &&
                    !res.destroyed &&
                    !cancel.signal.aborted &&
                    hasRepairBudget &&
                    (formatFailure || (!nativeTools && elapsedMs < 45000));
                  if (!canRepair || (!formatFailure && !terminalTransient))
                    throw error;
                  correctionHint =
                    formatFailure && error instanceof BackendError
                      ? error.repairHint ||
                        toolJsonCorrectionHint(error.diagnostics) ||
                        (error.reason === "frame_mismatch" ||
                        error.reason === "text_frame_invalid" ||
                        error.reason === "unframed_tool_call"
                          ? "Your previous output did not use the exact required envelope (or mixed in <tool_call>, </arg_value>, or Markdown fences). Return ONLY the exact <gateway_result_...>JSON</gateway_result_...> envelope with valid JSON and no extra XML tags or prose outside it."
                          : error.reason === "invalid_structure"
                            ? error.diagnostics.tool_structure_error === 4
                              ? "Your previous response exceeded the maximum parallel tool calls limit (64). Split into fewer tool calls inside {\"text\":\"\",\"calls\":[...]}."
                              : "Your previous JSON object had an invalid top-level structure. Return ONLY <gateway_result_...>{\"text\":\"\",\"calls\":[{\"name\":\"...\",\"arguments\":{}}]}</gateway_result_...> with ONLY the keys \"text\" (string) and \"calls\" (array)."
                            : "Return valid tool call JSON matching the declared tool schema.")
                      : "";
                  if (formatFailure) {
                    requestShape.format_repair_started_ms = elapsedMs;
                    requestShape.format_repair_remaining_ms = remainingMs;
                  }
                  try {
                    await delay(correctionDelayMs, undefined, {
                      signal: cancel.signal,
                    });
                    cancel.signal.throwIfAborted();
                  } catch {
                    throw error;
                  } // Keep the known completed failure if cancelled before a second dispatch.
                  previousAttempts.push({ usage, complete: backendCompleted });
                  requestShape[
                    formatFailure ? "format_repairs" : "terminal_retries"
                  ] = 1;
                  if (!nativeTools) {
                    protocol = toolProtocol(
                      tools,
                      value.tool_choice ?? "auto",
                      value.parallel_tool_calls ?? true,
                    );
                  }
                }
              }
              throw new BackendError(
                "internal_error",
                "Model attempt budget exhausted",
              );
            },
            {
              workload: execution!.workload,
              owner: execution!.owner,
              task: execution!.task,
              onWait: captureQueue,
              onDispatch: (stats) => {
                executorId = "exec_" + randomUUID();
                captureQueue(stats);
              },
            },
          );
          output = runResult.output;
          parsed = runResult.parsed;
          // Restore and validate the client-visible reply before the ledger
          // or conversation state records the turn. A blocked tool ciphertext
          // must not leave committed state behind. The masked form stays the
          // fingerprint so a client that echoes the restored form re-masks to
          // the same bytes on the next request.
          let restoredReply:
            | { content: string; reasoningText: string; toolCalls: any[] }
            | null = null;
          if (privacyEnabled && privacySession) {
            const restoreStartedAt = Date.now();
            const session = privacySession;
            try {
              const content = parsed.content
                ? restorePrivacyText(parsed.content, session)
                : parsed.content;
              const restoredReasoning = reasoningText
                ? restorePrivacyText(reasoningText, session)
                : reasoningText;
              const toolCalls = Array.isArray(parsed.toolCalls)
                ? parsed.toolCalls.map((tc: any) => {
                    if (
                      tc?.function &&
                      typeof tc.function.arguments === "string"
                    )
                      return {
                        ...tc,
                        function: {
                          ...tc.function,
                          arguments: restorePrivacyToolArguments(
                            tc.function.arguments,
                            session,
                          ),
                        },
                      };
                    return tc;
                  })
                : parsed.toolCalls;
              restoredReply = {
                content,
                reasoningText: restoredReasoning,
                toolCalls,
              };
            } finally {
              privacyMs += Math.max(0, Date.now() - restoreStartedAt);
            }
          }
          ledgerReply = {
            content: parsed.content,
            toolCalls: parsed.toolCalls,
          };
          conversations.record(
            authenticatedOwner,
            normalized.messages,
            { content: parsed.content, toolCalls: parsed.toolCalls },
            conversationId,
          );
          if (typeof adapters[selected.adapter]?.commitSessionHistory === "function") {
            const canonicalAssistant: any = {
              role: "assistant",
              content: parsed.content,
              ...(parsed.toolCalls.length ? { tool_calls: parsed.toolCalls } : {}),
            };
            adapters[selected.adapter].commitSessionHistory(
              {
                sessionId: conversationId,
                kind: execution!.kind,
              },
              canonicalAssistant,
            );
          }
          if (restoredReply) {
            parsed = {
              content: restoredReply.content,
              toolCalls: restoredReply.toolCalls,
            };
            reasoningText = restoredReply.reasoningText;
          }
          const observedTtft =
            firstContentMs ?? Math.max(1, Date.now() - candStarted);
          const observedReasoning = Boolean(reasoningText || output.reasoning);
          if (routeBase.fallbackEnabled) {
            if (typeof routingPool.recordOutcome === "function") {
              routingPool.recordOutcome(cand.adapter, cand.model, {
                ok: true,
                ttftMs: observedTtft,
                emittedReasoning: observedReasoning,
              });
            }
            routingPool.recordSessionStage(
              poolSessionKey,
              cand.stageIndex,
              { adapter: cand.adapter, model: cand.model },
              alias,
            );
            if (typeof routingPool.recordCacheUsage === "function") {
              routingPool.recordCacheUsage(
                poolSessionKey,
                (usage as TokenUsage | null)?.cachedInputTokens ?? null,
                alias,
              );
            }
            if (candIdx > 0 || cand.switchedFrom) {
              requestShape.fallback_switched = 1;
            }
          }
          if (typeof routingPool.updateDecision === "function") {
            routingPool.updateDecision(decisionId, {
              chosen: {
                adapter: cand.adapter,
                model: cand.model,
                effort: cand.effort,
              },
              effortResolved: effort,
              failoverTrail: [...failoverTrail],
              ttftMs: observedTtft,
              emittedReasoning: observedReasoning,
              cachedInputTokens: (usage as TokenUsage | null)?.cachedInputTokens ?? null,
              outcome: "ok",
            });
          }
          break;
        } catch (candError) {
          const fo =
            typeof routingPool.classifyFailure === "function"
              ? routingPool.classifyFailure(
                  candError,
                  cand.adapter,
                  cand.model,
                  quotaSnap?.get(cand.adapter),
                )
              : isFailoverEligibleError(candError);
          failoverTrail.push(
            `${cand.adapter}:${fo.reason || (candError as any)?.code || "error"}`,
          );
          if (
            routeBase.fallbackEnabled &&
            fo.eligible &&
            typeof routingPool.recordOutcome === "function"
          ) {
            routingPool.recordOutcome(cand.adapter, cand.model, { ok: false });
          }
          const canSwitch = routeBase.fallbackEnabled && fo.eligible &&
            firstContentMs === null && !cancel.signal.aborted;
          if (canSwitch && fo.cooldownMs > 0) {
            routingPool.markCooldown(
              cand.adapter,
              cand.model,
              fo.reason,
              fo.cooldownMs,
              fo.tier,
            );
          }
          if (canSwitch && firstReasoningMs === null && candIdx + 1 < candidates.length) {
            routingPool.clearSession(poolSessionKey, alias);
            requestShape.fallback_attempts =
              (requestShape.fallback_attempts ?? 0) + 1;
            continue;
          }
          if (typeof routingPool.updateDecision === "function") {
            routingPool.updateDecision(decisionId, {
              failoverTrail: [...failoverTrail],
              outcome: "error",
              errorReason: fo.reason || (candError as any)?.code || "error",
            });
          }
          throw candError;
        }
      }
      } finally {
        releaseReservation();
      }
      if (res.destroyed) {
        ledger.finish(consumed);
        return;
      }
      ledger.register(
        scope,
        definitions,
        normalized.messages,
        ledgerReply?.content ?? parsed.content,
        ledgerReply?.toolCalls ?? parsed.toolCalls,
      );
      ledger.finish(consumed);
      flushReasoning();
      if (!value.stream && reasoningText)
        firstReasoningMs ??= Date.now() - started;
      const extraUsage = sumKnownUsage(previousAttempts.map((a) => a.usage));
      const extraFields = previousAttempts.length
        ? {
            gateway_usage_scope: "final_attempt",
            gateway_additional_usage: {
              attempts: previousAttempts.length,
              usage: openAIUsage(extraUsage),
              status: extraUsage
                ? previousAttempts.every((a) => a.complete && a.usage)
                  ? "reported"
                  : "partial"
                : "unavailable",
            },
          }
        : {};
      const finish = parsed.toolCalls.length ? "tool_calls" : "stop";
      currentStage = FAILURE_STAGES.downstream_write;
      if (value.stream) {
        flushReasoning(true);
        if (mwCtx.privacyMasking && emitted) {
          const tail = runChunk("", true, "content");
          if (tail) event({ role: "assistant", content: tail });
        }
        if (parsed.toolCalls.length)
          event({
            role: "assistant",
            content: parsed.content || null,
            tool_calls: parsed.toolCalls.map((c: any, index: number) => ({
              index,
              ...c,
            })),
          });
        else if (!emitted)
          event({ role: "assistant", content: parsed.content });
        event({}, finish);
        if (value.stream_options?.include_usage === true && !res.destroyed)
          sse!.write(
            "data: " +
              JSON.stringify({
                ...base,
                object: "chat.completion.chunk",
                choices: [],
                usage: openAIUsage(usage),
                gateway_usage_status: usage ? "reported" : "unavailable",
                ...extraFields,
              }) +
              "\n\n",
          );
        sse!.write("data: [DONE]\n\n");
        await sse!.flush();
        sse!.dispose();
        res.end();
      } else {
        firstContentMs = Date.now() - started;
        json(res, 200, {
          ...base,
          object: "chat.completion",
          usage: openAIUsage(usage),
          gateway_usage_status: usage ? "reported" : "unavailable",
          ...extraFields,
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: parsed.content || null,
                ...(reasoningText ? { reasoning_content: reasoningText } : {}),
                ...(parsed.toolCalls.length
                  ? { tool_calls: parsed.toolCalls }
                  : {}),
              },
              finish_reason: finish,
            },
          ],
        });
      }
      record("succeeded");
    } catch (error: any) {
      if (
        error instanceof BackendError &&
        error.code === "codex_cleanup_failed"
      ) {
        requestShape.executor_cleanup_unconfirmed = 1;
      } else if (
        cancel.signal.reason instanceof BackendError &&
        cancel.signal.reason.reason === "request_total_timeout"
      )
        error = cancel.signal.reason;
      else if (sse?.error) {
        error = sse.error;
        currentStage = FAILURE_STAGES.downstream_write;
      }
      // Display summaries are not executable output. A known-completed invalid
      // response may release an identical continuation even after a summary.
      // Body/tool output or an uncertain backend outcome still blocks replay.
      const completedInvalidBeforeContent =
        backendCompleted &&
        firstContentMs === null &&
        error instanceof BackendError &&
        error.code === "invalid_tool_response";
      const completedTerminalBeforeContent =
        firstContentMs === null &&
        error instanceof BackendError &&
        error.code === "codex_turn_failed" &&
        error.completionKnown;
      if (error instanceof BackendError) {
        if (
          readiness &&
          selected?.adapter &&
          [
            "codex_unavailable",
            "local_rpc_unavailable",
            "local_auth_unavailable",
            "client_not_found",
            "phanthy_unavailable",
            "model_unavailable",
          ].includes(error.code)
        )
          readiness.invalidate(selected.adapter);
        requestShape.backend_terminal_failure = error.completionKnown ? 1 : 0;
        for (const key of [
          ...codexDiagnosticKeys,
          ...toolJsonDiagnosticKeys,
          "request_elapsed_ms",
          "request_timeout_ms",
          "codex_frame_bytes",
          "codex_frame_limit",
          "codex_exit_code",
          "codex_exit_signal",
          "upstream_status",
          "upstream_response_bytes",
          "upstream_response_limit",
          "model_elapsed_ms",
          "model_idle_ms",
          "model_progress_events",
          "model_summary_chars",
          "model_body_chars",
          "timeout_first_progress_ms",
          "timeout_idle_ms",
          "timeout_total_ms",
          ...SSE_DIAGNOSTIC_KEYS,
          ...UPSTREAM_STREAM_DIAGNOSTIC_KEYS,
        ])
          if (Number.isFinite(error.diagnostics[key]))
            requestShape[key] = error.diagnostics[key];
      }
      if (
        !dispatched ||
        completedInvalidBeforeContent ||
        completedTerminalBeforeContent
      )
        ledger.release(consumed);
      else ledger.interrupt(consumed);
      const code =
        error instanceof BackendError
          ? error.code
          : cancel.signal.aborted
            ? "cancelled"
            : "internal_error";
      if (code === "privacy_blocked") privacyBlockedFlag = true;
      const status =
        code === "privacy_blocked" ? 422 : ["quota_exceeded", "phanthy_plan_required", "phanthy_payment_required"].includes(code) ? 402 : code === "request_too_large"
          ? 400
          : [
                "invalid_tool_response",
                "phanthy_stream_error",
                "phanthy_rejected",
                "workbuddy_initialization_failed",
                "codex_turn_failed",
                "backend_not_ready",
                "upstream_too_large",
                "downstream_too_large",
                "downstream_timeout",
                "queue_timeout",
                "codex_cleanup_failed",
                "upstream_timeout",
                "codex_disconnected",
              ].includes(code)
            ? 422
            : code === "model_unavailable" || code === "key_not_found"
              ? 404
              : code.endsWith("_conflict")
                ? 409
                : code === "queue_full" || code === "resource_limit" || code === "rate_limited"
                  ? 429
                  : ["upstream_timeout", "queue_timeout"].includes(code)
                    ? 504
                    : /^(invalid_request|invalid_config|unsupported_)/.test(
                          code,
                        )
                      ? 400
                      : 502;
      lastHttpStatus = res.headersSent ? 200 : status;
      record(
        code === "cancelled" ? "cancelled" : "failed",
        code,
        error instanceof BackendError ? error.reason : undefined,
      );
      if (res.destroyed) return;
      const recovery = failureAdvice(
        code,
        error instanceof BackendError ? error.reason : undefined,
        { backendCompleted, clientContentExposed: firstContentMs !== null },
      );
      if (res.headersSent) {
        if (error instanceof BackendError && code !== "cancelled" && sse) {
          try {
            sse.write(
              "data: " +
                JSON.stringify({
                  error: {
                    code,
                    type: code,
                    reason: error.reason,
                    recovery,
                    message: completedInvalidBeforeContent
                      ? "Model returned an invalid client-tool envelope. No new client tool was dispatched. Retry the same turn manually."
                      : completedTerminalBeforeContent
                        ? "Upstream model turn failed. No new client tool was dispatched. Retry the same turn manually."
                        : sanitizePublicErrorMessage(error.message),
                  },
                  request_id: id,
                }) +
                "\n\n",
            );
            await sse.flush();
            sse.dispose();
            res.end();
          } catch {
            sse.dispose();
            res.destroy();
          }
          return;
        }
        sse?.dispose();
        res.destroy();
        return;
      }
      sse?.dispose();
      // OpenCode v1 treats every HTTP 413 as model context overflow and compacts.
      // These are local transport/media limits, not model token-window failures.
      json(res, status, {
        error: {
          code,
          ...(error instanceof BackendError && error.reason
            ? { reason: error.reason }
            : {}),
          recovery,
          message:
            error instanceof BackendError
              ? code === "invalid_tool_response"
                ? "Model returned an invalid client-tool envelope. No new client tool was dispatched. Retry the same turn manually."
                : error.message
              : "Gateway request failed",
        },
        request_id: id,
      });
    } finally {
      releaseReservation();
      clearTimeout(requestTimer);
    }
}
