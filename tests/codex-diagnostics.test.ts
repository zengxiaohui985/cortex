import test from "node:test";
import assert from "node:assert/strict";
import {
  CodexDiagnostics,
  codexDiagnosticKeys,
  codexNativeErrorKindCodes,
  codexNativeEventCodes,
  codexNativeThreadStatusCodes,
  codexNativeTurnStatusCodes,
} from "../packages/backend-adapters/codex-diagnostics.ts";
import { GenerationDeadline } from "../packages/backend-adapters/deadline.ts";

test("native retry/lifecycle metadata cannot masquerade as public generation progress", () => {
  let now = 0;
  const collector = new CodexDiagnostics(() => now);
  const deadline = new GenerationDeadline(() => now);
  collector.accept({
    method: "turn/started",
    params: { turn: { status: "inProgress" } },
  });
  collector.accept({
    method: "item/started",
    params: { item: { type: "userMessage" } },
  });
  collector.accept({
    method: "item/completed",
    params: { item: { type: "userMessage" } },
  });
  collector.accept({
    method: "item/started",
    params: { item: { type: "reasoning" } },
  });
  now = 170000;
  collector.accept({
    method: "error",
    params: {
      willRetry: true,
      error: {
        codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 503 } },
      },
    },
  });
  now = 180000;
  assert.throws(
    () => deadline.check("Codex"),
    (e: any) => e.reason === "model_first_progress_timeout",
  );
  assert.equal(deadline.diagnostics().model_progress_events, 0);
  const d = collector.diagnostics();
  assert.equal(d.codex_native_events, 5);
  assert.equal(d.codex_native_user_item_started_events, 1);
  assert.equal(d.codex_native_reasoning_item_started_events, 1);
  assert.equal(d.codex_native_reasoning_item_completed_events, 0);
  assert.equal(d.codex_native_retry_events, 1);
  assert.equal(d.codex_native_last_retry_code, 3);
  assert.equal(
    d.codex_native_last_error_kind_code,
    27, // Persisted numeric contract: responseStreamDisconnected.
  );
  assert.equal(d.codex_native_last_http_status, 503);
  assert.equal(d.codex_native_last_event_age_ms, 10000);
  assert.equal(d.codex_native_last_error_age_ms, 10000);
});

test("payload contents are never read, retained or included in the numeric schema", () => {
  const collector = new CodexDiagnostics(() => 0);
  const forbidden = () => {
    throw new Error("A sensitive field was accessed");
  };
  const reasoning = {
    type: "reasoning",
    get content() {
      return forbidden();
    },
    get summary() {
      return forbidden();
    },
    get encrypted_content() {
      return forbidden();
    },
    get id() {
      return forbidden();
    },
  };
  collector.accept({ method: "item/started", params: { item: reasoning } });
  collector.accept({ method: "item/completed", params: { item: reasoning } });
  collector.accept({
    method: "item/reasoning/textDelta",
    params: {
      get delta() {
        return forbidden();
      },
    },
  });
  collector.accept({
    method: "item/reasoning/summaryTextDelta",
    params: {
      get delta() {
        return forbidden();
      },
    },
  });
  collector.accept({
    method: "item/agentMessage/delta",
    params: {
      get delta() {
        return forbidden();
      },
    },
  });
  collector.accept({
    method: "error",
    params: {
      willRetry: false,
      error: {
        codexErrorInfo: "unauthorized",
        get message() {
          return forbidden();
        },
        get additionalDetails() {
          return forbidden();
        },
      },
      get prompt() {
        return forbidden();
      },
    },
  });
  collector.accept({
    method: "SECRET_PROMPT_OR_TOKEN_IN_UNKNOWN_METHOD",
    params: { secret: "SECRET" },
  });
  const d = collector.diagnostics();
  assert.deepEqual(Object.keys(d).sort(), [...codexDiagnosticKeys].sort());
  assert.ok(
    Object.values(d).every(
      (v) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0,
    ),
  );
  assert.equal(d.codex_native_unknown_events, 2);
  assert.equal(d.codex_native_reasoning_item_completed_events, 1);
  assert.equal(d.codex_native_last_event_code, 1);
  assert.equal(
    d.codex_native_last_error_kind_code,
    codexNativeErrorKindCodes.unauthorized,
  );
  assert.equal(d.codex_native_nonretry_error_events, 1);
  assert.ok(!JSON.stringify(collector).includes("SECRET"));
  assert.ok(!JSON.stringify(d).includes("SECRET"));
  d.codex_native_error_events = 999;
  assert.equal(collector.diagnostics().codex_native_error_events, 1);
});

test("missing, unknown and malformed error metadata has explicit numeric categories", () => {
  const collector = new CodexDiagnostics(() => 0);
  const cases = [
    { info: undefined, kind: 1, status: 0 },
    { info: null, kind: 1, status: 0 },
    { info: "FUTURE_SECRET_CATEGORY", kind: 2, status: 0 },
    { info: { unknown: { httpStatusCode: 502 } }, kind: 2, status: 0 },
    { info: { unauthorized: { httpStatusCode: 503 } }, kind: 2, status: 0 },
    {
      info: { httpConnectionFailed: {}, unknown: "SECRET" },
      kind: 2,
      status: 0,
    },
    { info: ["unauthorized"], kind: 2, status: 0 },
    { info: 503, kind: 2, status: 0 },
    { info: "other", kind: codexNativeErrorKindCodes.other, status: 0 },
    {
      info: { httpConnectionFailed: { httpStatusCode: "503" } },
      kind: codexNativeErrorKindCodes.httpConnectionFailed,
      status: 0,
    },
    {
      info: { httpConnectionFailed: { httpStatusCode: Infinity } },
      kind: codexNativeErrorKindCodes.httpConnectionFailed,
      status: 0,
    },
    {
      info: { httpConnectionFailed: { httpStatusCode: 99 } },
      kind: codexNativeErrorKindCodes.httpConnectionFailed,
      status: 0,
    },
    {
      info: { httpConnectionFailed: { httpStatusCode: 600 } },
      kind: codexNativeErrorKindCodes.httpConnectionFailed,
      status: 0,
    },
    {
      info: { httpConnectionFailed: { httpStatusCode: 502 } },
      kind: codexNativeErrorKindCodes.httpConnectionFailed,
      status: 502,
    },
    {
      info: { httpConnectionFailed: {}, responseStreamDisconnected: {} },
      kind: 2,
      status: 0,
    },
  ];
  for (const c of cases) {
    collector.accept({
      method: "error",
      params: { willRetry: "true", error: { codexErrorInfo: c.info } },
    });
    const d = collector.diagnostics();
    assert.equal(d.codex_native_last_error_kind_code, c.kind);
    assert.equal(d.codex_native_last_http_status, c.status);
    assert.equal(d.codex_native_last_retry_code, 1);
  }
  assert.equal(
    collector.diagnostics().codex_native_unknown_retry_events,
    cases.length,
  );
});

test("known statuses, flags and terminal states are measured without retaining IDs", () => {
  let now = 50;
  const collector = new CodexDiagnostics(() => now);
  collector.accept({
    method: "thread/status/changed",
    params: {
      threadId: "PRIVATE_ID",
      status: {
        type: "active",
        activeFlags: [
          "waitingOnApproval",
          "waitingOnUserInput",
          "PRIVATE_FLAG",
        ],
      },
    },
  });
  let d = collector.diagnostics();
  assert.equal(
    d.codex_native_last_thread_status_code,
    codexNativeThreadStatusCodes.active,
  );
  assert.equal(d.codex_native_waiting_on_approval, 1);
  assert.equal(d.codex_native_waiting_on_user_input, 1);
  collector.accept({
    method: "thread/status/changed",
    params: { status: { type: "idle" } },
  });
  collector.accept({
    method: "turn/completed",
    params: {
      turn: {
        id: "PRIVATE_ID",
        status: "interrupted",
        get items() {
          throw new Error("Do not inspect items");
        },
      },
    },
  });
  d = collector.diagnostics();
  assert.equal(d.codex_native_thread_status_events, 2);
  assert.equal(d.codex_native_waiting_on_approval, 0);
  assert.equal(d.codex_native_waiting_on_user_input, 0);
  assert.equal(
    d.codex_native_last_turn_status_code,
    codexNativeTurnStatusCodes.interrupted,
  );
  assert.equal(
    d.codex_native_last_event_code,
    codexNativeEventCodes["turn/completed"],
  );
  now = 49;
  assert.equal(collector.diagnostics().codex_native_last_event_age_ms, 0);
  assert.ok(!JSON.stringify(collector).includes("PRIVATE"));
});

test("RPC requests/replies and invalid inputs are excluded; unknown notifications remain numeric", () => {
  const collector = new CodexDiagnostics(() => 0);
  for (const message of [
    null,
    [],
    3,
    "payload",
    {},
    { id: 1, result: {} },
    { method: "error", id: 2, params: {} },
    { method: 7 },
  ])
    collector.accept(message);
  assert.equal(collector.diagnostics().codex_native_events, 0);
  collector.accept({ method: "future/event", params: null });
  collector.accept({
    method: "thread/status/changed",
    params: { status: "future-status" },
  });
  collector.accept({
    method: "turn/completed",
    params: { turn: { status: "future-status" } },
  });
  const d = collector.diagnostics();
  assert.equal(d.codex_native_unknown_events, 1);
  assert.equal(d.codex_native_last_thread_status_code, 1);
  assert.equal(d.codex_native_last_turn_status_code, 1);
});
