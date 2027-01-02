import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  assertSafeEffortFieldPath,
  autoMapCellsFromWords,
  decodeOpenAIChatRequest,
  deriveSessionHint,
  encodeOpenAIChatCompletion,
  encodeOpenAIChatSseChunk,
  normalizeEffortInput,
  setBySafePath,
} from "@cortex/protocol";
import { computeAdvertisedLimits, ModelCatalogService } from "@cortex/control-plane";
import { negotiateCandidate, updateEmaCalibration } from "@cortex/orchestrator";
import type { BackendAdmin, ChannelDescriptor, ChannelRegistryReader, ModelDescriptor } from "@cortex/contracts";
import { ConfigStore, openCortexDatabase } from "@cortex/storage";

describe("protocol effort & negotiation", () => {
  it("normalizes external effort words and budget_tokens to 4 gears + off", () => {
    assert.deepEqual(normalizeEffortInput("light"), { effort: "low", thinkingDisabled: false });
    assert.deepEqual(normalizeEffortInput("xhigh"), { effort: "max", thinkingDisabled: false });
    assert.deepEqual(normalizeEffortInput("extra_high"), { effort: "max", thinkingDisabled: false });
    assert.deepEqual(normalizeEffortInput("none"), { thinkingDisabled: true });
    assert.deepEqual(normalizeEffortInput(0), { thinkingDisabled: true });
    assert.deepEqual(normalizeEffortInput(16000), { effort: "high", thinkingDisabled: false });
    assert.deepEqual(normalizeEffortInput(undefined), { thinkingDisabled: false });
  });

  it("decodes reasoning.effort, output_config.effort, thinking, and Chinese effort aliases", () => {
    const msgs = [{ role: "user", content: "hi" }];
    const r1 = decodeOpenAIChatRequest({ model: "m", messages: msgs, reasoning: { effort: "high" } });
    assert.equal(r1.effort, "high");
    assert.equal(r1.thinkingDisabled, false);

    const r2 = decodeOpenAIChatRequest({ model: "m", messages: msgs, output_config: { effort: "max" } });
    assert.equal(r2.effort, "max");
    assert.equal(r2.thinkingDisabled, false);

    const r3 = decodeOpenAIChatRequest({ model: "m", messages: msgs, thinking: { type: "disabled" } });
    assert.equal(r3.effort, undefined);
    assert.equal(r3.thinkingDisabled, true);

    const r4 = decodeOpenAIChatRequest({ model: "m", messages: msgs, thinking: { type: "enabled", budget_tokens: 16000 } });
    assert.equal(r4.effort, "high");
    assert.equal(r4.thinkingDisabled, false);

    assert.deepEqual(normalizeEffortInput("关闭"), { thinkingDisabled: true });
    assert.deepEqual(normalizeEffortInput("默认"), { thinkingDisabled: false });
    assert.deepEqual(normalizeEffortInput("default"), { thinkingDisabled: false });
  });

  it("blocks prototype pollution in effortFieldPath", () => {
    assert.throws(() => assertSafeEffortFieldPath("__proto__.polluted"), /非法/);
    assert.throws(() => assertSafeEffortFieldPath("constructor.prototype"), /非法/);
    const obj: Record<string, unknown> = {};
    setBySafePath(obj, "reasoning.effort", "high");
    assert.equal((obj.reasoning as Record<string, unknown>).effort, "high");
  });

  it("computes conservative Math.min real context and fixed reasoning flag", () => {
    const models: ModelDescriptor[] = [
      {
        id: "m1",
        backendId: "b1",
        context: { contextTokens: 200000, maxOutputTokens: 16384, publishedContextTokens: 1000000, source: "catalog" },
        toolsHttp: true,
        effort: { mode: "none", nativeWords: [], cells: autoMapCellsFromWords([], "none") },
        source: "catalog",
      },
      {
        id: "m2",
        backendId: "b2",
        context: { contextTokens: 128000, maxOutputTokens: 8192, source: "catalog" },
        toolsHttp: true,
        effort: { mode: "mapped", nativeWords: ["low", "high"], cells: autoMapCellsFromWords(["low", "high"], "mapped") },
        source: "catalog",
      },
    ];
    const lim = computeAdvertisedLimits(models);
    assert.equal(lim.context_window, 128000);
    assert.equal(lim.max_output_tokens, 8192);
    assert.equal(lim.reasoning, true);
    assert.deepEqual(lim.reasoning_efforts, ["low", "high"]);

    const nonReasoning = computeAdvertisedLimits([models[0]]);
    assert.equal(nonReasoning.reasoning, false);
  });

  it("enforces Option B explicit effort & raw exact-only rule", () => {
    const ch: ChannelDescriptor = {
      id: "trae-bridge",
      catalogId: "trae-bridge",
      name: "TRAE",
      family: "Bridge",
      singleton: true,
      supportedPresets: ["raw", "enhanced"],
      toolPolicies: ["envelope"],
      hostExec: false,
      nativeHttp: false,
      checkinMode: "auto",
      filterSelfSkills: true,
      icon: "trae-color.svg",
    };
    const model: ModelDescriptor = {
      id: "claude-4.5-sonnet",
      backendId: "trae-bridge",
      context: { contextTokens: 200000, maxOutputTokens: 16384, source: "catalog" },
      toolsHttp: false,
      effort: {
        mode: "mapped",
        nativeWords: ["light", "high", "extra_high", "none"],
        cells: autoMapCellsFromWords(["light", "high", "extra_high", "none"], "mapped"),
      },
      source: "catalog",
    };
    // medium maps to fallback "high" -> rejected in raw, accepted with warning in enhanced
    const rawRes = negotiateCandidate({ channel: ch, model, preset: "raw", targetEffort: "medium", hasTools: false, estimatedInputTokens: 1000 });
    assert.equal(rawRes.ok, false);
    const enhRes = negotiateCandidate({ channel: ch, model, preset: "enhanced", targetEffort: "medium", hasTools: false, estimatedInputTokens: 1000 });
    assert.equal(enhRes.ok, true);
    assert.equal(enhRes.tier, "fallback");
    assert.equal(enhRes.resolvedEffortWord, "high");
    // raw with tools rejects non-nativeHttp channel
    const rawTool = negotiateCandidate({ channel: ch, model, preset: "raw", targetEffort: "high", hasTools: true, estimatedInputTokens: 1000 });
    assert.equal(rawTool.ok, false);
    assert.equal(rawTool.code, "native_tools_unsupported");
  });

  it("skips prompt-cache-heavy turns in EMA calibration and enforces 0.95 floor", () => {
    assert.equal(updateEmaCalibration(1.0, 1000, 1000, 600), 1.0);
    assert.equal(updateEmaCalibration(0.96, 2000, 1000, 0), 0.95);
  });

  it("derives stable session hint across turns and honors explicit header", () => {
    const h1 = deriveSessionHint(
      [{ role: "user", content: "<env>tmp</env>你好，请问今天星期几？" }],
      undefined,
      "/repo/a",
    );
    const h2 = deriveSessionHint(
      [
        { role: "system", content: "sys" },
        { role: "user", content: "<system-reminder>x</system-reminder>你好，请问今天星期几？" },
        { role: "assistant", content: "今天星期二" },
        { role: "user", content: "什么时候过年？" },
      ],
      undefined,
      "/repo/a",
    );
    const hOtherCwd = deriveSessionHint(
      [{ role: "user", content: "你好，请问今天星期几？" }],
      undefined,
      "/repo/b",
    );
    const hExplicit = deriveSessionHint(
      [{ role: "user", content: "你好" }],
      "sess_explicit_123",
      "/repo/a",
    );
    assert.ok(h1 && h1.startsWith("conv_"));
    assert.equal(h1, h2);
    assert.notEqual(h1, hOtherCwd);
    assert.equal(hExplicit, "sess_explicit_123");
  });

  it("forwards cachedTokens as prompt_tokens_details.cached_tokens", () => {
    const ev = {
      type: "usage" as const,
      usage: { promptTokens: 1000, completionTokens: 50, totalTokens: 1050, cachedTokens: 900 },
    };
    const comp = encodeOpenAIChatCompletion("id1", "m1", [ev]) as {
      usage: { prompt_tokens_details?: { cached_tokens: number } };
    };
    assert.deepEqual(comp.usage.prompt_tokens_details, { cached_tokens: 900 });

    const chunk = encodeOpenAIChatSseChunk("id1", "m1", ev, 0);
    assert.ok(chunk && chunk.includes('"prompt_tokens_details":{"cached_tokens":900}'));
  });

  it("ModelCatalogService preserves catalog context/output limits when DB override leaves them null", async () => {
    const db = openCortexDatabase(":memory:");
    try {
      const config = new ConfigStore(db);
      config.upsertChannelSetting("phanthy", { enabled: true });
      const baseModel: ModelDescriptor = {
        id: "deepseek-v4.1-flash-1214",
        backendId: "phanthy",
        context: { contextTokens: 1048576, maxOutputTokens: 16384, source: "catalog" },
        toolsHttp: false,
        effort: {
          mode: "mapped",
          nativeWords: ["low", "high", "max"],
          cells: autoMapCellsFromWords(["low", "high", "max"], "mapped"),
        },
        source: "catalog",
      };
      const admin: BackendAdmin = {
        probe: async () => ({ ok: true, latencyMs: 1 }),
        getAuthStatus: async () => ({ authenticated: true, accountLabel: "test" }),
        getQuota: async () => ({ type: "cycle", windows: [] }),
        listCatalogModels: async () => [baseModel],
      };
      const registry: ChannelRegistryReader = {
        list: () => [],
        get: () => undefined,
        getAdmin: (id) => (id === "phanthy" ? admin : undefined),
      };

      const catalog = new ModelCatalogService(registry, config);
      // Save effort-only override with null contextTokens & maxOutputTokens
      config.upsertModelOverride({
        backendId: "phanthy",
        modelId: "deepseek-v4.1-flash-1214",
        contextTokens: null,
        maxOutputTokens: null,
        effortMapping: {
          mode: "mapped",
          nativeWords: ["none", "low", "high", "max"],
          cells: {
            ...autoMapCellsFromWords(["none", "low", "high", "max"], "mapped"),
            off: { value: "none", exact: true },
          },
        },
      });

      const resolved = await catalog.getModel("phanthy", "deepseek-v4.1-flash-1214");
      assert.ok(resolved);
      assert.equal(resolved.context.contextTokens, 1048576);
      assert.equal(resolved.context.maxOutputTokens, 16384);
      assert.equal(resolved.context.source, "catalog");
      assert.equal(resolved.effort.cells.off.value, "none");

      const local = catalog.getModelLocal("phanthy", "deepseek-v4.1-flash-1214");
      assert.ok(local);
      assert.equal(local.context.contextTokens, 1048576);
      assert.equal(local.context.maxOutputTokens, 16384);
    } finally {
      db.close();
    }
  });
});
