/**
 * Structured, privacy-safe operational error logging for Cortex (`stderr` / `data/service.log`).
 *
 * Security contract:
 * - Never log prompts, assistant text, tool arguments/results, tokens, credentials, or raw upstream error bodies.
 * - Only emit allowlisted metadata, static enum stage/reason codes, and finite numeric diagnostics.
 */

export const FAILURE_STAGES = {
  parse_request: 1,
  route_select: 2,
  tool_ledger: 3,
  preflight: 4,
  queue: 5,
  backend_connect: 6,
  backend_stream: 7,
  tool_parse: 8,
  downstream_write: 9,
} as const;

export type FailureStageName = keyof typeof FAILURE_STAGES;

export const FAILURE_STAGE_NAMES: Record<number, FailureStageName> = {
  1: "parse_request",
  2: "route_select",
  3: "tool_ledger",
  4: "preflight",
  5: "queue",
  6: "backend_connect",
  7: "backend_stream",
  8: "tool_parse",
  9: "downstream_write",
};

export const SSE_CLOSE_CAUSES = {
  none: 0,
  signal_abort: 1,
  target_close: 2,
  target_error: 3,
  write_cb_error: 4,
  drain_timeout: 5,
  queue_limit: 6,
  sync_throw: 7,
} as const;

export const SSE_CLOSE_CAUSE_NAMES: Record<number, string> = {
  0: "none",
  1: "signal_abort",
  2: "target_close",
  3: "target_error",
  4: "write_cb_error",
  5: "drain_timeout",
  6: "queue_limit",
  7: "sync_throw",
};

export const WORKBUDDY_INIT_DETAILS = {
  unknown: 0,
  consent_required: 1,
  unverified_official_runtime: 2,
  unsupported_runtime: 3,
  invalid_signature: 4,
  invalid_config: 5,
  invalid_workspace: 6,
  bootstrap_interface_unavailable: 7,
  bootstrap_unavailable: 8,
  unsafe_keyblob: 9,
  invalid_runtime_mode: 10,
  child_spawn_failed: 11,
  child_exited: 12,
  unsafe_bootstrap_receiver: 13,
  unverified_bootstrap_receiver: 14,
  bootstrap_timeout: 15,
  invalid_bootstrap_ack: 16,
  bootstrap_rejected: 17,
  bootstrap_transport_failed: 18,
  bootstrap_transport_closed: 19,
  bootstrap_receiver_missing: 20,
  ready_timeout: 21,
} as const;

export type WorkBuddyInitDetail = keyof typeof WORKBUDDY_INIT_DETAILS;

export const WORKBUDDY_INIT_DETAIL_NAMES: Record<number, WorkBuddyInitDetail> =
  Object.fromEntries(
    Object.entries(WORKBUDDY_INIT_DETAILS).map(([k, v]) => [
      v,
      k as WorkBuddyInitDetail,
    ]),
  );

export const SSE_DIAGNOSTIC_KEYS = [
  "sse_writes",
  "sse_bytes",
  "sse_pending_writes",
  "sse_queued_bytes",
  "sse_target_buffered_bytes",
  "sse_blocked",
  "sse_drain_waits",
  "sse_drain_wait_ms",
  "sse_close_cause",
  "sse_flushing",
] as const;

export const UPSTREAM_STREAM_DIAGNOSTIC_KEYS = [
  "upstream_sse_frames",
  "upstream_tool_deltas",
  "upstream_done_received",
  "upstream_finish_code",
  "workbuddy_init_detail",
  "workbuddy_exit_code",
] as const;

export type ErrorLogSink = (line: string) => void;

let customSink: ErrorLogSink | null = null;

export function setErrorLogSink(sink: ErrorLogSink | null) {
  customSink = sink;
}

function numericMap(input: Record<string, unknown> | undefined) {
  if (!input) return undefined;
  const out: Record<string, number> = {};
  let has = false;
  for (const [k, v] of Object.entries(input)) {
    if (typeof v === "number" && Number.isFinite(v)) {
      out[k] = v;
      has = true;
    }
  }
  return has ? out : undefined;
}

export type StructuredErrorEvent = {
  event: string;
  request_id?: string;
  endpoint?: string;
  alias?: string;
  backend?: string;
  model?: string;
  status?: string;
  http_status?: number;
  stage?: string;
  error_code?: string;
  error_reason?: string;
  detail?: string;
  duration_ms?: number;
  first_content_ms?: number | null;
  first_reasoning_ms?: number | null;
  stream?: boolean;
  task_id?: string;
  upstream_status?: number;
  exit_code?: number;
  timings?: Record<string, number>;
  sse?: Record<string, number>;
  metrics?: Record<string, number>;
};

export function emitErrorEvent(payload: StructuredErrorEvent) {
  if (process.env.CORTEX_SILENT_ERROR_LOG === "1" && !customSink) return;
  const entry: Record<string, unknown> = {
    ts: new Date().toISOString(),
    event: payload.event,
  };
  if (payload.request_id) entry.request_id = payload.request_id;
  if (payload.endpoint) entry.endpoint = payload.endpoint;
  if (payload.alias) entry.alias = payload.alias;
  if (payload.backend) entry.backend = payload.backend;
  if (payload.model) entry.model = payload.model;
  if (payload.status) entry.status = payload.status;
  if (Number.isFinite(payload.http_status))
    entry.http_status = payload.http_status;
  if (payload.stage) entry.stage = payload.stage;
  if (payload.error_code) entry.error_code = payload.error_code;
  if (payload.error_reason) entry.error_reason = payload.error_reason;
  if (payload.detail) entry.detail = payload.detail;
  if (Number.isFinite(payload.duration_ms))
    entry.duration_ms = Math.max(0, Math.round(payload.duration_ms!));
  if (Number.isFinite(payload.first_content_ms))
    entry.first_content_ms = payload.first_content_ms;
  if (Number.isFinite(payload.first_reasoning_ms))
    entry.first_reasoning_ms = payload.first_reasoning_ms;
  if (typeof payload.stream === "boolean") entry.stream = payload.stream;
  if (payload.task_id) entry.task_id = payload.task_id;
  if (Number.isFinite(payload.upstream_status))
    entry.upstream_status = payload.upstream_status;
  if (Number.isFinite(payload.exit_code)) entry.exit_code = payload.exit_code;
  const timings = numericMap(payload.timings);
  if (timings) entry.timings = timings;
  const sse = numericMap(payload.sse);
  if (sse) entry.sse = sse;
  const metrics = numericMap(payload.metrics);
  if (metrics) entry.metrics = metrics;
  const line = `[cortex-error] ${JSON.stringify(entry)}`;
  if (customSink) {
    customSink(line);
  } else {
    console.error(line);
  }
}
