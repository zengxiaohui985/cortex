import type { SchedulingStrategy } from "@cortex/contracts";
import type { NegotiationResult } from "./negotiate.ts";

export interface RankedCandidate {
  channelId: string;
  modelId: string;
  index: number;
  quotaScore: number;
  negotiation: NegotiationResult;
}

/**
 * Only 2 strategies: `smart` and `order` (rotate/usage/pace removed by spec).
 */
export function rankCandidates(
  candidates: RankedCandidate[],
  strategy: SchedulingStrategy,
): RankedCandidate[] {
  if (strategy === "order") {
    return [...candidates].sort((a, b) => a.index - b.index);
  }
  return [...candidates].sort((a, b) => {
    // 1. Exact effort match beats fallback/fixed
    const tierScore = (t: NegotiationResult["tier"]) => (t === "exact" ? 2 : t === "fallback" ? 1 : 0);
    const ts = tierScore(b.negotiation.tier) - tierScore(a.negotiation.tier);
    if (ts !== 0) return ts;

    // 2. Known window beats unknown window
    const ak = a.negotiation.windowTokens !== null ? 1 : 0;
    const bk = b.negotiation.windowTokens !== null ? 1 : 0;
    if (bk !== ak) return bk - ak;

    // 3. Quota score (exhausted 0, unknown 0.5, remaining ratio)
    if (b.quotaScore !== a.quotaScore) return b.quotaScore - a.quotaScore;

    // 4. Preserve original order as tie-breaker
    return a.index - b.index;
  });
}
