/** Stable numeric codes for persisted diagnostics. Append codes; never renumber.
 * Error info: 0 = no observation, 1 = absent/null, 2 = unknown shape/kind. */
export const codexNativeErrorKindCodes = Object.freeze({
  contextWindowExceeded: 10,
  sessionBudgetExceeded: 11,
  usageLimitExceeded: 12,
  rateLimitExceeded: 13,
  flexUnavailable: 14,
  serverOverloaded: 15,
  modelNotFound: 16,
  cyberPolicy: 17,
  misalignmentPolicyViolation: 18,
  tooManyDenials: 19,
  httpConnectionFailed: 20,
  responseStreamConnectionFailed: 21,
  internalServerError: 22,
  unauthorized: 23,
  badRequest: 24,
  threadRollbackFailed: 25,
  sandboxError: 26,
  responseStreamDisconnected: 27,
  responseTooManyFailedAttempts: 28,
  activeTurnNotSteerable: 29,
  other: 30,
});

/** Event code 0 = none, 1 = unknown notification. */
export const codexNativeEventCodes = Object.freeze({
  error: 2,
  "thread/started": 3,
  "thread/status/changed": 4,
  "thread/closed": 5,
  "turn/started": 6,
  "turn/completed": 7,
  "item/started": 8,
  "item/completed": 9,
  "item/reasoning/summaryTextDelta": 10,
  "item/reasoning/summaryPartAdded": 11,
  "item/agentMessage/delta": 12,
  "thread/tokenUsage/updated": 13,
});

/** Status code 0 = none, 1 = unknown/missing. */
export const codexNativeTurnStatusCodes = Object.freeze({
  inProgress: 2,
  completed: 3,
  failed: 4,
  interrupted: 5,
});
export const codexNativeThreadStatusCodes = Object.freeze({
  notLoaded: 2,
  idle: 3,
  systemError: 4,
  active: 5,
});

function initialCounts() {
  return {
    codex_native_events: 0,
    codex_native_unknown_events: 0,
    codex_native_last_event_code: 0,
    codex_native_error_events: 0,
    codex_native_retry_events: 0,
    codex_native_nonretry_error_events: 0,
    codex_native_unknown_retry_events: 0,
    // Retry code: 0 = no observation, 1 = unknown/missing, 2 = false, 3 = true.
    codex_native_last_retry_code: 0,
    codex_native_last_error_kind_code: 0,
    // HTTP status 0 = unavailable/invalid. Never preserve free-form error text.
    codex_native_last_http_status: 0,
    codex_native_turn_started_events: 0,
    codex_native_turn_completed_events: 0,
    codex_native_last_turn_status_code: 0,
    codex_native_thread_status_events: 0,
    codex_native_last_thread_status_code: 0,
    codex_native_waiting_on_approval: 0,
    codex_native_waiting_on_user_input: 0,
    codex_native_item_started_events: 0,
    codex_native_item_completed_events: 0,
    codex_native_user_item_started_events: 0,
    codex_native_user_item_completed_events: 0,
    codex_native_reasoning_item_started_events: 0,
    codex_native_reasoning_item_completed_events: 0,
    codex_native_agent_item_started_events: 0,
    codex_native_agent_item_completed_events: 0,
    codex_native_summary_delta_events: 0,
    codex_native_summary_part_events: 0,
    codex_native_body_delta_events: 0,
    codex_native_usage_events: 0,
  };
}

export const codexDiagnosticKeys = Object.freeze([
  ...Object.keys(initialCounts()),
  "codex_native_last_event_age_ms",
  "codex_native_last_error_age_ms",
]);

type JsonObject = Record<string, unknown>;
function object(value: unknown): JsonObject | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonObject)
    : undefined;
}
function code(codes: object, value: unknown, fallback: number): number {
  return typeof value === "string" && Object.hasOwn(codes, value)
    ? (codes as Record<string, number>)[value]!
    : fallback;
}
function errorInfo(error: unknown): { kind: number; status: number } {
  const info = object(error)?.codexErrorInfo;
  if (info == null) return { kind: 1, status: 0 };
  if (typeof info === "string")
    return { kind: code(codexNativeErrorKindCodes, info, 2), status: 0 };
  const details = object(info);
  if (!details) return { kind: 2, status: 0 };
  const kinds = Object.keys(details);
  if (kinds.length !== 1) return { kind: 2, status: 0 };
  const kind = kinds[0]!;
  // The installed protocol uses objects only for these tagged variants.
  // Never reinterpret a changed shape as a previously known native category.
  if (
    ![
      "httpConnectionFailed",
      "responseStreamConnectionFailed",
      "responseStreamDisconnected",
      "responseTooManyFailedAttempts",
      "activeTurnNotSteerable",
    ].includes(kind)
  )
    return { kind: 2, status: 0 };
  const status = object(details[kind])?.httpStatusCode;
  return {
    kind: code(codexNativeErrorKindCodes, kind, 2),
    status:
      typeof status === "number" &&
      Number.isInteger(status) &&
      status >= 100 &&
      status <= 599
        ? status
        : 0,
  };
}

/** Numeric metadata only. Caller must scope events to its owned thread/turn.
 * Lifecycle/retry observations are not public model progress. This collector
 * never reads item bodies, raw/encrypted reasoning, deltas or error messages,
 * retains no event payloads/IDs, and cannot reset a generation deadline. */
export class CodexDiagnostics {
  private counts = initialCounts();
  private lastEventAt: number | undefined;
  private lastErrorAt: number | undefined;
  private now: () => number;
  constructor(now = () => performance.now()) {
    this.now = now;
  }
  accept(message: unknown) {
    const m = object(message);
    if (typeof m?.method !== "string" || m.id !== undefined) return;
    const method = m.method;
    const params = object(m.params);
    this.lastEventAt = this.now();
    this.counts.codex_native_events++;
    const eventCode = code(codexNativeEventCodes, method, 1);
    this.counts.codex_native_last_event_code = eventCode;
    if (eventCode === 1) this.counts.codex_native_unknown_events++;
    if (method === "error") {
      this.lastErrorAt = this.lastEventAt;
      this.counts.codex_native_error_events++;
      const retry = params?.willRetry;
      this.counts.codex_native_last_retry_code =
        retry === true ? 3 : retry === false ? 2 : 1;
      if (retry === true) this.counts.codex_native_retry_events++;
      else if (retry === false)
        this.counts.codex_native_nonretry_error_events++;
      else this.counts.codex_native_unknown_retry_events++;
      const info = errorInfo(params?.error);
      this.counts.codex_native_last_error_kind_code = info.kind;
      this.counts.codex_native_last_http_status = info.status;
    } else if (method === "turn/started" || method === "turn/completed") {
      if (method === "turn/started")
        this.counts.codex_native_turn_started_events++;
      else this.counts.codex_native_turn_completed_events++;
      this.counts.codex_native_last_turn_status_code = code(
        codexNativeTurnStatusCodes,
        object(params?.turn)?.status,
        1,
      );
    } else if (method === "thread/status/changed") {
      this.counts.codex_native_thread_status_events++;
      const status = object(params?.status);
      this.counts.codex_native_last_thread_status_code = code(
        codexNativeThreadStatusCodes,
        status?.type,
        1,
      );
      // Flags are booleans only; unknown flags are neither copied nor inferred.
      const flags = status?.type === "active" ? status.activeFlags : undefined;
      this.counts.codex_native_waiting_on_approval =
        Array.isArray(flags) && flags.includes("waitingOnApproval") ? 1 : 0;
      this.counts.codex_native_waiting_on_user_input =
        Array.isArray(flags) && flags.includes("waitingOnUserInput") ? 1 : 0;
    } else if (method === "item/started" || method === "item/completed") {
      const started = method === "item/started";
      if (started) this.counts.codex_native_item_started_events++;
      else this.counts.codex_native_item_completed_events++;
      const type = object(params?.item)?.type;
      if (type === "reasoning") {
        if (started) this.counts.codex_native_reasoning_item_started_events++;
        else this.counts.codex_native_reasoning_item_completed_events++;
      } else if (type === "userMessage") {
        if (started) this.counts.codex_native_user_item_started_events++;
        else this.counts.codex_native_user_item_completed_events++;
      } else if (type === "agentMessage") {
        if (started) this.counts.codex_native_agent_item_started_events++;
        else this.counts.codex_native_agent_item_completed_events++;
      }
    } else if (method === "item/reasoning/summaryTextDelta")
      this.counts.codex_native_summary_delta_events++;
    else if (method === "item/reasoning/summaryPartAdded")
      this.counts.codex_native_summary_part_events++;
    else if (method === "item/agentMessage/delta")
      this.counts.codex_native_body_delta_events++;
    else if (method === "thread/tokenUsage/updated")
      this.counts.codex_native_usage_events++;
  }
  diagnostics(): Record<string, number> {
    const now = this.now();
    const age = (at: number | undefined) =>
      at === undefined ? 0 : Math.max(0, Math.floor(now - at));
    return {
      ...this.counts,
      codex_native_last_event_age_ms: age(this.lastEventAt),
      codex_native_last_error_age_ms: age(this.lastErrorAt),
    };
  }
}
