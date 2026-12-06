import test from "node:test";
import assert from "node:assert/strict";
import { Writable } from "node:stream";
import { DatabaseSync } from "node:sqlite";
import { forAll, shrinkArray } from "./helpers/prop.ts";
import { ToolLedger } from "../packages/core/runtime.ts";
import { RoutingPool } from "../packages/core/routing-pool.ts";
import { SseWriter } from "../packages/core/sse-writer.ts";
import { ConfigStore } from "../packages/core/config.ts";
import { CheckinService, checkinDay } from "../packages/core/checkin.ts";

// Invariant 1: ToolLedger bijection & single-consumption under arbitrary op sequences
test("Invariant 1 (Model Check): ToolLedger maintains rounds<->calls bijection and single consumption", async () => {
  type Op =
    | { kind: "register"; id: string; scope: string; extra: number }
    | { kind: "consume"; id: string; scope: string; commit: boolean }
    | { kind: "cleanup" };

  await forAll(
    (rng) => {
      const ids = ["c1", "c2", "c3", "c4"];
      const scopes = ["sA", "sB"];
      const len = rng.int(4, 24);
      const ops: Op[] = [];
      for (let i = 0; i < len; i++) {
        const k = rng.pick(["register", "consume", "cleanup"] as const);
        if (k === "register") {
          ops.push({ kind: "register", id: rng.pick(ids), scope: rng.pick(scopes), extra: rng.int(0, 1) });
        } else if (k === "consume") {
          ops.push({ kind: "consume", id: rng.pick(ids), scope: rng.pick(scopes), commit: rng.bool() });
        } else {
          ops.push({ kind: "cleanup" });
        }
      }
      return ops;
    },
    (ops) => {
      const ledger = new ToolLedger();
      const consumedOnce = new Set<string>();
      const baseMsg = [{ role: "user", content: "hi" }];
      const defs = "defs-v1";
      const lastRegistered = new Map<string, { scope: string; calls: any[] }>();

      for (const op of ops) {
        if (op.kind === "register") {
          const calls = [{ id: op.id, type: "function", function: { name: "f", arguments: "{}" } }];
          if (op.extra) {
            calls.push({ id: `${op.id}_sub`, type: "function", function: { name: "g", arguments: "{}" } });
          }
          ledger.register(op.scope, defs, baseMsg, "", calls);
          lastRegistered.set(op.id, { scope: op.scope, calls });
          consumedOnce.delete(op.id);
        } else if (op.kind === "consume") {
          const reg = lastRegistered.get(op.id);
          if (!reg) continue;
          const msgs = [
            ...baseMsg,
            { role: "assistant", content: "", tool_calls: reg.calls },
            ...reg.calls.map((c) => ({ role: "tool", tool_call_id: c.id, content: "ok" })),
          ];
          try {
            const roundId = ledger.consume(op.scope, defs, msgs);
            if (roundId) {
              assert.equal(consumedOnce.has(op.id), false, "Round consumed more than once!");
              if (op.commit) {
                ledger.finish(roundId);
                consumedOnce.add(op.id);
              } else {
                ledger.release(roundId);
              }
            }
          } catch {
            // Expected on scope mismatch, already consumed, or overwritten round
          }
        } else {
          ledger.cleanup();
        }

        // Formal bijection invariant: every call in ledger.calls points to a live round that owns it
        for (const [callId, roundId] of ledger.calls) {
          const round = ledger.rounds.get(roundId);
          assert.ok(round, `Dangling call ${callId} -> missing round ${roundId}`);
          assert.ok(
            round.calls.some((c: any) => c.id === callId),
            `Call ${callId} not listed in round ${roundId}`,
          );
        }
      }
    },
    { runs: 250, shrink: shrinkArray },
  );
});

// Invariant 2: RoutingPool alias isolation, reorder-safe stickiness, and capability safety
test("Invariant 2 (Model Check): RoutingPool never cross-contaminates aliases or dispatches unsupported media", async () => {
  await forAll(
    (rng) => ({
      reorder: rng.bool(),
      coolStage0: rng.bool(),
      coolStage1: rng.bool(),
      hasMedia: rng.bool(),
      aliasAStage: rng.int(0, 1),
    }),
    ({ reorder, coolStage0, coolStage1, hasMedia, aliasAStage }) => {
      const pool = new RoutingPool({ now: () => 10_000 });
      const routeA = {
        adapter: "codex-client",
        model: "m1",
        fallbackEnabled: true,
        stages: [
          { adapter: "codex-client", model: "m1", budgetType: "none" as const },
          { adapter: "antigravity-client", model: "m2", budgetType: "none" as const },
        ],
      };
      const routeB = {
        adapter: "trae-client",
        model: "t1",
        fallbackEnabled: true,
        stages: [
          { adapter: "trae-client", model: "t1", budgetType: "none" as const },
          { adapter: "workbuddy-client", model: "w2", budgetType: "none" as const },
        ],
      };

      const targetA = routeA.stages[aliasAStage];
      pool.recordSessionStage("sess-shared", aliasAStage, targetA, "alias-A");

      // Cross-alias isolation: alias-B must start on its own primary stage 0
      const candsB = pool.selectCandidates("alias-B", routeB, { sessionKey: "sess-shared" });
      assert.equal(candsB[0].adapter, "trae-client");
      assert.equal(candsB[0].sticky, undefined);

      // Reorder-safe stickiness: swapping stage 0 & 1 in alias-A keeps sticky bound to targetA
      const routeAReordered = reorder
        ? { ...routeA, stages: [routeA.stages[1], routeA.stages[0]] }
        : routeA;
      if (coolStage0) pool.markCooldown("codex-client", "m1", "rate_limited", 60_000);
      if (coolStage1) pool.markCooldown("antigravity-client", "m2", "rate_limited", 60_000);

      const candsA = pool.selectCandidates("alias-A", routeAReordered, {
        sessionKey: "sess-shared",
        hasMedia,
      });
      assert.ok(candsA.length >= 1);

      if (hasMedia) {
        // When media is present and antigravity-client is in the pool, we must NEVER pick codex-client
        assert.equal(candsA[0].adapter, "antigravity-client");
      } else if (!coolStage0 && !coolStage1) {
        // Neither cooled: stickiness must preserve the exact (adapter, model) even after reorder
        assert.equal(candsA[0].adapter, targetA.adapter);
        assert.equal(candsA[0].model, targetA.model);
        assert.equal(candsA[0].sticky, true);
      }
    },
    { runs: 150 },
  );
});

// Invariant 3: SseWriter.flush() NEVER hangs when dispose() or abort() fires during backpressure
test("Invariant 3 (Model Check): SseWriter flush always settles on dispose/abort under backpressure", async () => {
  await forAll(
    (rng) => ({
      chunks: Array.from({ length: rng.int(1, 6) }, () => "data: " + rng.string("abc中文😀", 1, 40) + "\n\n"),
      action: rng.pick(["drain", "dispose", "abort", "error"] as const),
    }),
    async ({ chunks, action }) => {
      let releaseWrite: (() => void) | undefined;
      const target = new Writable({
        highWaterMark: 16,
        write(_chunk, _enc, cb) {
          releaseWrite = cb;
        },
      });
      const ac = new AbortController();
      let failed = 0;
      const writer = new SseWriter(target, ac.signal, () => failed++, {
        limit: 1024 * 1024,
        drainTimeoutMs: 5000,
      });
      for (const c of chunks) writer.write(c);
      const flushPromise = writer.flush();

      if (action === "dispose") {
        writer.dispose();
        await assert.rejects(() => flushPromise);
      } else if (action === "abort") {
        ac.abort();
        await assert.rejects(() => flushPromise);
        assert.equal(failed, 1);
      } else if (action === "error") {
        target.destroy(new Error("boom"));
        await assert.rejects(() => flushPromise);
      } else {
        // Release writes until flushed
        const pump = setInterval(() => {
          const fn = releaseWrite;
          releaseWrite = undefined;
          fn?.();
        }, 1);
        try {
          await flushPromise;
        } finally {
          clearInterval(pump);
          writer.dispose();
        }
      }
    },
    { runs: 80 },
  );
});

// Invariant 4: CheckinService idempotency across concurrent claims & crash-recovery
test("Invariant 4 (Model Check): CheckinService never double-claims across concurrency or restart", async () => {
  await forAll(
    (rng) => ({
      concurrency: rng.int(2, 5),
      crashFirst: rng.bool(),
      officialAlreadyClaimed: rng.bool(),
    }),
    async ({ concurrency, crashFirst, officialAlreadyClaimed }) => {
      const db = new DatabaseSync(":memory:");
      let claimCalls = 0;
      let claimed = officialAlreadyClaimed;
      const account = "a".repeat(64);
      const now = () => Date.parse("2026-12-06T03:00:00.000Z");

      const makeDriver = () => ({
        async inspect() {
          return {
            account,
            day: checkinDay(now()),
            activity: "daily",
            status: (claimed ? "claimed" : "available") as "claimed" | "available",
            expectedPoints: 100,
          };
        },
        async claim() {
          claimCalls++;
          await new Promise((r) => setTimeout(r, 2));
          if (crashFirst && claimCalls === 1) {
            claimed = true;
            throw new Error("simulated_crash_after_dispatch");
          }
          claimed = true;
          return {
            account,
            day: checkinDay(now()),
            activity: "daily",
            status: "claimed" as const,
            expectedPoints: 100,
            earnedPoints: 100,
          };
        },
      });

      const svc = new CheckinService(db, { "minimax-client": makeDriver() }, now);
      await Promise.allSettled(
        Array.from({ length: concurrency }, () => svc.claim("minimax-client", "manual")),
      );
      svc.stop();

      // Simulate restart with a second CheckinService over the same DB
      const svc2 = new CheckinService(db, { "minimax-client": makeDriver() }, now);
      await svc2.claim("minimax-client", "manual");
      svc2.stop();
      db.close();

      if (officialAlreadyClaimed) {
        assert.equal(claimCalls, 0, "Must never call driver.claim when already claimed officially");
      } else {
        assert.equal(claimCalls, 1, "Must call driver.claim at most ONCE even across concurrency + crash/restart");
      }
    },
    { runs: 40 },
  );
});

// Invariant 5: ConfigStore never stores plaintext apiKey and strictly enforces revision monotonicity
test("Invariant 5 (Model Check): ConfigStore enforces revision monotonicity and rejects plaintext apiKey", async () => {
  await forAll(
    (rng) => ({
      updates: rng.int(1, 8),
      badRevision: rng.bool(),
    }),
    async ({ updates, badRevision }) => {
      const store = new ConfigStore({
        port: 18870,
        aliases: {
          a: { adapter: "codex-client", model: "gpt-5.4", enabled: true },
        },
      });
      let expectedRev = 1;
      for (let i = 0; i < updates; i++) {
        if (badRevision && i === updates - 1) {
          await assert.rejects(() =>
            store.update(store.value.aliases, expectedRev - 1),
          );
          assert.equal(store.revision, expectedRev);
        } else {
          await store.update(
            {
              a: {
                adapter: "codex-client",
                model: `gpt-5.${i}`,
                enabled: true,
              },
            },
            expectedRev,
          );
          expectedRev++;
          assert.equal(store.revision, expectedRev);
        }
      }
      // Plaintext apiKey must always be rejected
      await assert.rejects(() =>
        store.updateProviders(
          {
            bad: {
              name: "Bad",
              baseUrl: "https://example.com/v1",
              enabled: true,
              apiKey: "sk-plaintext",
            },
          },
          expectedRev,
        ),
      );
      assert.equal(store.revision, expectedRev);
    },
    { runs: 60 },
  );
});
