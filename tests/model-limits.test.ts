import test from "node:test";
import assert from "node:assert/strict";
import {
  aliasModelLimits,
  modelLimits,
  codexContextConfig,
} from "../packages/core/model-limits.ts";
import { validateConfig } from "../packages/core/config.ts";
test("context follows the real backend model when the public alias is misleading or remapped", () => {
  const aliases = {
    "deepseek-4.1-pro": { adapter: "codex-client", model: "gpt-6-astra" },
    "glm-5.3": { adapter: "antigravity-client", model: "gemini-4-neon-high" },
    "unknown-model": { adapter: "codex-client", model: "new-unverified-model" },
  };
  const limits = aliasModelLimits(aliases);
  assert.equal(limits["deepseek-4.1-pro"].limit.context, 828400);
  assert.equal(limits["glm-5.3"].limit.context, 512000);
  assert.ok(!Object.hasOwn(limits, "unknown-model"));
  assert.equal(modelLimits("antigravity-client", "gpt-6-astra"), null);
  assert.deepEqual(codexContextConfig("new-unverified-model"), {});
});
test("explicit alias limits override backend defaults and are validated by validateConfig", () => {
  const cfg = validateConfig({
    port: 18870,
    aliases: {
      "Qwen4-Max": {
        enabled: true,
        adapter: "codex-client",
        model: "gpt-6.1-sol",
        limits: { context: 524288, output: 65536 },
      },
      "GLM-5.4": {
        enabled: true,
        adapter: "qoder-client",
        model: "gmodel_latest",
        fallbackEnabled: true,
        limits: { context: 262144, output: 32768 },
      },
    },
  });
  const limits = aliasModelLimits(cfg.aliases);
  assert.deepEqual(limits["Qwen4-Max"].limit, { context: 524288, output: 65536 });
  assert.deepEqual(limits["GLM-5.4"].limit, { context: 262144, output: 32768 });
  assert.throws(
    () =>
      validateConfig({
        port: 18870,
        aliases: {
          bad: {
            enabled: true,
            adapter: "codex-client",
            model: "gpt-6.1-sol",
            limits: { context: 100, output: 65536 },
          },
        },
      }),
    /Model limits require integer/,
  );
  assert.throws(
    () =>
      validateConfig({
        port: 18870,
        aliases: {
          bad: {
            enabled: true,
            adapter: "codex-client",
            model: "gpt-6.1-sol",
            limits: { context: 524288, output: -1 },
          },
        },
      }),
    /Model limits require integer/,
  );
});
