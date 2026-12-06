import { failureAdvice } from "../packages/core/failure-advice.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { schedulingIdentity } from "../packages/core/workloads.ts";
import {
  executionBackendLimits,
  executionPolicies,
} from "../packages/core/execution-policy.ts";
const salt = Buffer.alloc(32, 7);
test("only explicit title/summary metadata selects background; compaction stays on the critical path", () => {
  for (const kind of ["title", "summary", "normal", "compaction"])
    assert.equal(
      schedulingIdentity({ "x-gateway-workload": kind }, "owner", "req", salt)
        .workload,
      kind === "title" || kind === "summary" ? "background" : "interactive",
    );
  for (const value of [
    undefined,
    "unknown",
    "title, normal",
    ["title", "normal"],
  ])
    assert.equal(
      schedulingIdentity({ "x-gateway-workload": value }, "owner", "req", salt)
        .workload,
      "interactive",
    );
});
test("stock and plugin session metadata gives owner-scoped opaque tasks, never reusable executors", () => {
  const headers = {
    "x-session-id": "ses_owned",
    "x-gateway-client-session-id": "ses_owned",
    "x-gateway-client-turn-id": "msg_owned",
  };
  const one = schedulingIdentity(headers, "private-owner", "request1", salt);
  const two = schedulingIdentity(headers, "private-owner", "request2", salt);
  assert.equal(one.task, two.task);
  assert.notEqual(
    one.task,
    schedulingIdentity(headers, "other-owner", "request2", salt).task,
  );
  assert.notEqual(
    one.task,
    schedulingIdentity(
      { ...headers, "x-gateway-client-turn-id": "msg_other" },
      "private-owner",
      "request2",
      salt,
    ).task,
  );
  assert.notEqual(
    one.task,
    schedulingIdentity(
      headers,
      "private-owner",
      "request2",
      Buffer.alloc(32, 8),
    ).task,
  );
  const persisted = JSON.stringify({
    owner: one.owner,
    task: one.task,
    numeric: one.numeric,
  });
  for (const raw of ["ses_owned", "msg_owned", "private-owner"])
    assert.ok(!persisted.includes(raw));
});
test("invalid or conflicting identities cannot merge unrelated requests", () => {
  const bad = {
    "x-session-id": "ses_a",
    "x-gateway-client-session-id": "ses_b",
  };
  const a = schedulingIdentity(bad, "owner", "request1", salt);
  const b = schedulingIdentity(bad, "owner", "request2", salt);
  assert.equal(a.numeric.task_identity_conflict, 1);
  assert.equal(a.numeric.task_session_linked, 0);
  assert.notEqual(a.task, b.task);
  for (const id of ["bad space", "x".repeat(129), ["a", "b"]])
    assert.equal(
      schedulingIdentity({ "x-session-id": id }, "owner", "req", salt).numeric
        .task_session_linked,
      0,
    );
});
test("both backend registrations share configured global capacity without a hidden cap", () => {
  assert.equal(executionPolicies["codex-client"].concurrency, "global");
  assert.equal(executionBackendLimits()["codex-client"], undefined);
  assert.equal(executionBackendLimits()["antigravity-client"], undefined);
});

test("native usage limits are actionable without changing model or suggesting automatic replay", () => {
  const advice = failureAdvice(
    "codex_turn_failed",
    "codex_usage_limit_exceeded",
  );
  assert.equal(advice.action, "check_client_quota");
  assert.ok(advice.message.includes("不会自动切换模型"));
});
