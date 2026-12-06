#!/usr/bin/env node
import { performance } from "node:perf_hooks";
import { RequestStore } from "../packages/core/store.ts";
import { digest, DelimitedTextStream } from "../packages/core/protocol.ts";

function bench(name: string, iters: number, fn: () => void) {
  const t0 = performance.now();
  for (let i = 0; i < iters; i++) fn();
  const ms = performance.now() - t0;
  console.log(
    `${name.padEnd(42)} ${(ms / iters).toFixed(3).padStart(9)} ms/op  (${iters} ops, total ${ms.toFixed(1)} ms)`,
  );
  return ms / iters;
}

// 1. SQLite RequestStore benchmark (2,000 rows)
const store = new RequestStore(":memory:");
for (let i = 0; i < 2000; i++) {
  const ts = new Date(Date.now() - (i % 90) * 86400_000).toISOString();
  store.record({
    id: `bench-${i}`,
    timestamp: ts,
    alias: i % 2 === 0 ? "glm-5.4" : "DeepSeek-Flash",
    backend: i % 2 === 0 ? "codex-client" : "trae-client",
    model: "m",
    status: i % 10 === 0 ? "failed" : "succeeded",
    durationMs: 500 + (i % 3000),
    usage: {
      inputTokens: 4000,
      outputTokens: 300,
      totalTokens: 4300,
      cachedInputTokens: 3200,
      status: "complete",
      source: "upstream",
    },
  });
}

console.log("=== Cortex Controllable Path Benchmarks ===");
const todayIso = new Date(new Date().setHours(0, 0, 0, 0)).toISOString();
bench("SQLite stats(today)", 100, () => store.stats({ from: todayIso }));
bench("SQLite stats(default 30d)", 100, () => store.stats());
bench("SQLite recent()", 100, () => store.recent());
bench("SQLite usageAnalytics(365)", 100, () => store.usageAnalytics(365));
bench("SQLite todayTokensByAliasBackend", 100, () =>
  store.todayTokensByAliasBackend("glm-5.4"),
);
store.close();

// 2. Large conversation digest (60 turns, ~120 KB)
const bigConv = Array.from({ length: 60 }, (_, i) => ({
  role: i % 2 === 0 ? "user" : "assistant",
  content: `turn ${i}: ` + "x".repeat(2000),
}));
bench("digest(60-turn 120KB conversation)", 200, () => digest(bigConv));

// 3. DelimitedTextStream throughput (256 KB in 64-char chunks)
const open = "<gateway_text_bench0001>";
const close = "</gateway_text_bench0001>";
const payload = open + "a".repeat(256 * 1024) + close;
const chunks: string[] = [];
for (let i = 0; i < payload.length; i += 64) chunks.push(payload.slice(i, i + 64));
bench("DelimitedTextStream 256KB (4096 chunks)", 20, () => {
  const s = new DelimitedTextStream(open, close, () => {});
  for (const c of chunks) s.push(c);
});
