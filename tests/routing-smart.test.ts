import test from "node:test";
import assert from "node:assert/strict";
import {
  RoutingPool,
  resolveEffortForModel,
  sanitizePublicErrorMessage,
} from "../packages/core/routing-pool.ts";
import { validateConfig } from "../packages/core/config.ts";

test("smart routing ranks candidates by health, TTFT latency, quota, and treats quota-less OpenAI providers fairly", () => {
  let now = 1_700_000_000_000;
  const pool = new RoutingPool({ now: () => now });
  const route = {
    enabled: true,
    adapter: "codex-client",
    model: "m-codex",
    fallbackEnabled: true,
    routingStrategy: "smart" as const,
    stages: [
      { adapter: "codex-client", model: "m-codex" },
      { adapter: "trae-client", model: "m-trae" },
      { adapter: "openai:custom", model: "m-custom" },
    ],
  };

  // Degrade codex (slow + failures), make trae fast & healthy
  pool.recordOutcome("codex-client", "m-codex", { ok: false });
  pool.recordOutcome("codex-client", "m-codex", { ok: false });
  pool.recordOutcome("codex-client", "m-codex", { ok: true, ttftMs: 6500 });

  pool.recordOutcome("trae-client", "m-trae", { ok: true, ttftMs: 700 });
  pool.recordOutcome("trae-client", "m-trae", { ok: true, ttftMs: 800 });

  const quotas = new Map<string, any>([
    [
      "codex-client",
      { status: "available", groups: [{ credits: { remainingPercent: 80 } }] },
    ],
    [
      "trae-client",
      { status: "available", groups: [{ credits: { remainingPercent: 90 } }] },
    ],
  ]);

  const ranked = pool.selectCandidates("alias-smart", route, {
    sessionKey: "owner:alias-smart:s1",
    quotaByBackend: quotas,
  });

  assert.equal(ranked.length, 3);
  assert.equal(ranked[0].adapter, "trae-client");
  // Quota-less OpenAI provider with neutral defaults outranks degraded codex
  assert.equal(ranked[1].adapter, "openai:custom");
  assert.equal(ranked[2].adapter, "codex-client");
  assert.ok((ranked[0].score ?? 0) > (ranked[1].score ?? 0));
  assert.ok((ranked[1].score ?? 0) > (ranked[2].score ?? 0));

  const snap = pool.snapshot();
  const traeSnap = snap.targets.find((t) => t.adapter === "trae-client");
  assert.ok(traeSnap);
  assert.equal(traeSnap.successRate, 100);
  assert.equal(traeSnap.samples, 2);
  assert.ok(traeSnap.ewmaTtftMs !== null && traeSnap.ewmaTtftMs < 1000);
});

test("smart routing spreads 100 simultaneous new sessions across pool targets via synchronous reservation", () => {
  const pool = new RoutingPool();
  const route = {
    enabled: true,
    adapter: "codex-client",
    model: "m1",
    fallbackEnabled: true,
    routingStrategy: "smart" as const,
    stages: [
      { adapter: "codex-client", model: "m1" },
      { adapter: "trae-client", model: "m2" },
      { adapter: "workbuddy-client", model: "m3" },
    ],
  };

  const counts = new Map<string, number>();
  const reserved: { adapter: string; model: string }[] = [];

  for (let i = 0; i < 100; i++) {
    const cands = pool.selectCandidates("pool-concurrent", route, {
      sessionKey: `owner:pool-concurrent:sess-${i}`,
    });
    const chosen = cands[0];
    pool.reserveCandidate(chosen.adapter, chosen.model);
    reserved.push({ adapter: chosen.adapter, model: chosen.model });
    counts.set(chosen.adapter, (counts.get(chosen.adapter) ?? 0) + 1);
  }

  // All 3 targets receive substantial traffic; no single target gets piled on
  assert.equal(counts.size, 3);
  for (const [adapter, count] of counts.entries()) {
    assert.ok(
      count >= 25 && count <= 45,
      `Expected balanced distribution for ${adapter}, got ${count}`,
    );
  }

  for (const r of reserved) {
    pool.releaseCandidate(r.adapter, r.model);
  }
  const snap = pool.snapshot();
  for (const t of snap.targets) {
    assert.equal(t.inFlight, 0);
  }
});

test("smart routing spreads 100 staggered sessions across pool targets via active sticky penalty", () => {
  const pool = new RoutingPool({ maxStickySessions: 256 });
  const route = {
    enabled: true,
    adapter: "codex-client",
    model: "m1",
    fallbackEnabled: true,
    routingStrategy: "smart" as const,
    stages: [
      { adapter: "codex-client", model: "m1" },
      { adapter: "trae-client", model: "m2" },
      { adapter: "workbuddy-client", model: "m3" },
    ],
  };

  const counts = new Map<string, number>();
  for (let i = 0; i < 100; i++) {
    const sessKey = `owner:pool-staggered:sess-${i}`;
    const cands = pool.selectCandidates("pool-staggered", route, {
      sessionKey: sessKey,
    });
    const chosen = cands[0];
    // Simulate quick turn completion (inFlight returns to 0), but session remains sticky
    pool.recordSessionStage(
      sessKey,
      chosen.stageIndex,
      { adapter: chosen.adapter, model: chosen.model },
      "pool-staggered",
    );
    counts.set(chosen.adapter, (counts.get(chosen.adapter) ?? 0) + 1);
  }

  assert.equal(counts.size, 3);
  for (const [adapter, count] of counts.entries()) {
    assert.ok(
      count >= 25 && count <= 45,
      `Expected balanced staggered sticky distribution for ${adapter}, got ${count}`,
    );
  }
});

test("sticky session re-routes on capability or context-window hard upgrade and ordered strategy preserves fixed order", () => {
  const pool = new RoutingPool();
  const route = {
    enabled: true,
    adapter: "trae-client",
    model: "m-text",
    fallbackEnabled: true,
    routingStrategy: "smart" as const,
    stages: [
      { adapter: "trae-client", model: "m-text" },
      { adapter: "antigravity-client", model: "gemini-4-neon-high" },
      { adapter: "codex-client", model: "gpt-6-astra" },
    ],
  };

  // Bind session to trae-client (no image support)
  pool.recordSessionStage(
    "u:alias:s1",
    0,
    { adapter: "trae-client", model: "m-text" },
    "alias",
  );

  const adapters = {
    "trae-client": { supportsImages: false },
    "antigravity-client": { supportsImages: true },
    "codex-client": { supportsImages: true },
  };

  // Normal text turn stays sticky on trae-client
  const cText = pool.selectCandidates("alias", route, {
    sessionKey: "u:alias:s1",
    hasImages: false,
    adapters,
  });
  assert.equal(cText[0].adapter, "trae-client");
  assert.equal(cText[0].sticky, true);

  // Hard upgrade: image arrives -> skips trae-client and upgrades to image-capable backend
  const cImg = pool.selectCandidates("alias", route, {
    sessionKey: "u:alias:s1",
    hasImages: true,
    adapters,
  });
  assert.notEqual(cImg[0].adapter, "trae-client");

  // Hard upgrade: estimatedTokens > 512k * 0.92 -> skips antigravity (512k) and selects codex (828k)
  pool.recordSessionStage(
    "u:alias:s2",
    1,
    { adapter: "antigravity-client", model: "gemini-4-neon-high" },
    "alias",
  );
  const cLong = pool.selectCandidates("alias", route, {
    sessionKey: "u:alias:s2",
    estimatedTokens: 600_000,
    adapters,
  });
  assert.equal(cLong[0].adapter, "codex-client");

  // Ordered strategy strictly preserves configured stage order even if stage 1 is faster
  pool.recordOutcome("codex-client", "gpt-6-astra", { ok: true, ttftMs: 500 });
  pool.recordOutcome("trae-client", "m-text", { ok: true, ttftMs: 7000 });
  const cOrdered = pool.selectCandidates(
    "alias",
    { ...route, routingStrategy: "ordered" },
    { sessionKey: "u:alias:s3", adapters },
  );
  assert.equal(cOrdered[0].adapter, "trae-client");
  assert.equal(cOrdered[1].adapter, "antigravity-client");
  assert.equal(cOrdered[2].adapter, "codex-client");
});

test("validateConfig accepts smart/ordered routingStrategy and rejects invalid values", () => {
  validateConfig({
    port: 18870,
    aliases: {
      a: {
        enabled: true,
        adapter: "codex-client",
        model: "gpt-6-astra",
        fallbackEnabled: true,
        routingStrategy: "smart",
        stages: [
          { adapter: "codex-client", model: "gpt-6-astra" },
          { adapter: "trae-client", model: "m2" },
        ],
      },
    },
  });

  assert.throws(
    () =>
      validateConfig({
        port: 18870,
        aliases: {
          a: {
            enabled: true,
            adapter: "codex-client",
            model: "gpt-6-astra",
            fallbackEnabled: true,
            routingStrategy: "random_bad",
            stages: [{ adapter: "codex-client", model: "gpt-6-astra" }],
          },
        },
      }),
    /routingStrategy must be smart or ordered/,
  );
});

test("resolveEffortForModel maps unsupported effort to nearest supported tier or omits when none supported", () => {
  assert.equal(resolveEffortForModel(undefined, ["low", "high"]), undefined);
  assert.equal(resolveEffortForModel("high", []), undefined);
  assert.equal(resolveEffortForModel("high", undefined), undefined);
  assert.equal(resolveEffortForModel("medium", ["low", "medium", "high"]), "medium");
  assert.equal(resolveEffortForModel("xhigh", ["low", "medium", "high"]), "high");
  assert.equal(resolveEffortForModel("ultra", ["low", "medium", "high"]), "high");
  assert.equal(resolveEffortForModel("minimal", ["low", "medium", "high"]), "low");
});

test("sanitizePublicErrorMessage removes internal local client names from public API errors", () => {
  assert.equal(
    sanitizePublicErrorMessage("当前 Trae 模型不支持所选思考强度。"),
    "当前模型不支持所选思考强度。",
  );
  assert.equal(
    sanitizePublicErrorMessage("WorkBuddy 未返回正文。"),
    "上游后端 未返回正文。",
  );
  assert.ok(
    !sanitizePublicErrorMessage("Codex / MiniMax CLI / Qoder / Antigravity unavailable").match(
      /Trae|WorkBuddy|Codex|MiniMax|Qoder|Antigravity/i,
    ),
  );
});

test("smart routing prefers candidates observed to emit reasoning when preferReasoning is enabled", () => {
  const pool = new RoutingPool();
  const route = {
    enabled: true,
    adapter: "workbuddy-client",
    model: "m-wb",
    fallbackEnabled: true,
    routingStrategy: "smart" as const,
    stages: [
      { adapter: "workbuddy-client", model: "m-wb" },
      { adapter: "trae-client", model: "m-trae" },
    ],
  };

  // Both healthy and similar latency, but workbuddy didn't emit reasoning while trae did
  pool.recordOutcome("workbuddy-client", "m-wb", {
    ok: true,
    ttftMs: 1000,
    emittedReasoning: false,
  });
  pool.recordOutcome("workbuddy-client", "m-wb", {
    ok: true,
    ttftMs: 1000,
    emittedReasoning: false,
  });
  pool.recordOutcome("trae-client", "m-trae", {
    ok: true,
    ttftMs: 1000,
    emittedReasoning: true,
  });

  const cands = pool.selectCandidates("alias-reason", route, {
    sessionKey: "owner:alias-reason:s-new",
    preferReasoning: true,
  });
  assert.equal(cands[0].adapter, "trae-client");
});
