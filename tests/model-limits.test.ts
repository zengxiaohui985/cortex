import test from "node:test";
import assert from "node:assert/strict";
import {
  aliasModelLimits,
  modelLimits,
  codexContextConfig,
} from "../packages/core/model-limits.ts";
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
