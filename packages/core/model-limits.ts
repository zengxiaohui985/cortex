/** Verified 2026-11-30. API specifications and desktop-client windows are distinct. */
export type ModelLimits = {
  limit: { context: number; output: number };
  publishedContext: number;
  publishedSource: string;
  runtimeSource: string;
  verifiedAt: string;
};
const codexModels = new Set(["gpt-6-astra", "gpt-6.1-sol", "gpt-6.1-terra"]);
export function modelLimits(
  adapter: string,
  model: string,
): ModelLimits | null {
  if (adapter === "codex-client" && codexModels.has(model))
    return {
      limit: { context: 828400, output: 128000 },
      publishedContext: 1050000,
      publishedSource: `https://developers.openai.com/api/docs/models/${model}`,
      runtimeSource:
        "Codex 0.165.0-alpha.1.2 thread/tokenUsage/updated.modelContextWindow after per-thread expansion; not an API capacity claim",
      verifiedAt: "2026-11-30",
    };
  if (
    adapter === "antigravity-client" &&
    /^gemini-4-(neon|hydrogen)-(low|medium|high|xhigh)$/.test(model)
  )
    return {
      // Both high routes report 512000. Other effort tiers use the same model family/window.
      limit: { context: 512000, output: 65536 },
      publishedContext: 1048576,
      publishedSource: `https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/gemini/4-${model.includes("neon") ? "neon" : "hydrogen"}`,
      runtimeSource:
        "Antigravity chatStartMetadata.contextWindowMetadata.maxContextTokens; Gemini 4 Neon Antigravity documentation also lists up to 512K",
      verifiedAt: "2026-11-30",
    };
  return null; // An unfamiliar model must not inherit a guessed window from its public alias.
}
export function aliasModelLimits(aliases: Record<string, any>) {
  return Object.fromEntries(
    Object.entries(aliases).flatMap(([alias, route]) => {
      if (
        route?.limits &&
        Number.isSafeInteger(route.limits.context) &&
        Number.isSafeInteger(route.limits.output)
      ) {
        return [
          [
            alias,
            {
              limit: {
                context: route.limits.context,
                output: route.limits.output,
              },
              publishedContext: route.limits.context,
              publishedSource: "",
              runtimeSource: "Configured in Cortex model settings",
              verifiedAt: "",
            },
          ],
        ];
      }
      const limits = modelLimits(route.adapter, route.model);
      return limits ? [[alias, limits]] : [];
    }),
  );
}
export function codexContextConfig(model: string) {
  const limits = modelLimits("codex-client", model);
  return limits
    ? {
        model_context_window: limits.publishedContext,
        model_auto_compact_token_limit: limits.limit.context,
      }
    : {};
}
