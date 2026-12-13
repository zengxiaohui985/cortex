import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ToolLedger } from "../packages/core/runtime.ts";
import { RequestStore } from "../packages/core/store.ts";
import { normalizeMessages } from "../packages/core/protocol.ts";
const user = { role: "user", content: "PRIVATE_PROMPT_SHOULD_NOT_PERSIST" };
const calls = [
  {
    id: "call_owned_fixture",
    type: "function",
    function: { name: "lookup", arguments: '{"secret":"PRIVATE_ARGS"}' },
  },
];
const history = [
  user,
  { role: "assistant", content: "", tool_calls: calls },
  { role: "tool", tool_call_id: calls[0].id, content: "PRIVATE_RESULT" },
];
test("tool rounds survive restart, persist only hashes and IDs, and stay single-use after restart", async () => {
  const root = await mkdtemp(join(tmpdir(), "ledger-test-"));
  const path = join(root, "requests.sqlite");
  try {
    let store = new RequestStore(path);
    let ledger = new ToolLedger(store.db);
    ledger.register("scope", "defs", [user], "", calls);
    store.close();
    const bytes = await readFile(path);
    for (const s of ["PRIVATE_PROMPT", "PRIVATE_ARGS", "PRIVATE_RESULT"])
      assert.ok(!bytes.includes(Buffer.from(s)));
    store = new RequestStore(path);
    ledger = new ToolLedger(store.db);
    const round = ledger.consume("scope", "defs", history);
    assert.ok(round);
    ledger.finish(round);
    store.close();
    store = new RequestStore(path);
    ledger = new ToolLedger(store.db);
    assert.throws(
      () => ledger.consume("scope", "defs", history),
      (e: any) => e.code === "tool_conflict" && e.reason === "already_consumed",
    );
    store.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
test("interrupted backend dispatch recovers to pending after restart for identical results", async () => {
  const root = await mkdtemp(join(tmpdir(), "ledger-interrupt-"));
  const path = join(root, "requests.sqlite");
  try {
    let store = new RequestStore(path);
    let ledger = new ToolLedger(store.db);
    ledger.register("scope", "defs", [user], "", calls);
    ledger.consume("scope", "defs", history);
    store.close();
    store = new RequestStore(path);
    ledger = new ToolLedger(store.db);
    // Modified results must still be rejected
    const modified = structuredClone(history);
    (modified.at(-1) as any).content = "TAMPERED";
    assert.throws(
      () => ledger.consume("scope", "defs", modified),
      (e: any) => e.reason === "results_changed",
    );
    // Identical results recover cleanly
    const round = ledger.consume("scope", "defs", history);
    assert.ok(round);
    ledger.finish(round);
    store.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
test("conflicts identify changed route, tool schema, context, missing or duplicate results", () => {
  const ledger = new ToolLedger();
  ledger.register("scope", "defs", [user], "", calls);
  for (const [scope, defs, msgs, reason] of [
    ["other", "defs", history, "route_changed"],
    ["scope", "other", history, "tools_changed"],
    [
      "scope",
      "defs",
      [{ ...user, content: "changed" }, ...history.slice(1)],
      "context_changed",
    ],
    ["scope", "defs", [...history, history.at(-1)], "duplicate_results"],
  ] as const)
    assert.throws(
      () => ledger.consume(scope, defs, msgs as any[]),
      (e: any) => e.reason === reason,
    );
  // Unknown/external/expired tool rounds pass through statelessly instead of 409 deadlocking
  assert.equal(new ToolLedger().consume("scope", "defs", history), null);
});

test("an expired round does not block a complete history after Windows service restart", () => {
  const ledger = new ToolLedger();
  ledger.register("scope", "defs", [user], "", calls);
  ledger.rounds.get(calls[0].id).expires = Date.now() - 1;
  assert.equal(ledger.consume("scope", "defs", history), null);
  assert.equal(ledger.calls.has(calls[0].id), false);
});

test("tool continuations tolerate omitted padding but preserve actual assistant text", () => {
  const ledger = new ToolLedger();
  ledger.register("scope", "defs", [user], "\n\n", calls);
  const { messages } = normalizeMessages([
    user,
    { role: "assistant", tool_calls: calls },
    history[2],
  ]);
  assert.throws(
    () =>
      ledger.consume("scope", "defs", [
        user,
        { ...messages[1], content: "changed" },
        messages[2],
      ]),
    { reason: "context_changed" },
  );
  assert.equal(ledger.consume("scope", "defs", messages), calls[0].id);
});
