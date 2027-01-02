import type { CanonicalRequest } from "@cortex/contracts";

function weightedTokenUnits(text: string): number {
  let cjk = 0;
  let total = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0x3000 && code <= 0x9fff) {
      cjk += 1;
    }
    total += 1;
  }
  const nonCjk = total - cjk;
  return cjk / 1.6 + nonCjk / 3.5;
}

export function estimateInputTokens(req: CanonicalRequest, calibrationFactor: number = 1.0): number {
  let baseTokens = 0;
  if (req.systemText) {
    baseTokens += weightedTokenUnits(req.systemText);
  }
  for (const m of req.messages) {
    if (typeof m.content === "string") {
      baseTokens += weightedTokenUnits(m.content);
    } else if (Array.isArray(m.content)) {
      for (const p of m.content) {
        if (p.type === "text" && p.text) baseTokens += weightedTokenUnits(p.text);
        else if (p.type === "image_url") baseTokens += 460; // ~1600 / 3.5 image token estimate
      }
    }
    if (m.reasoningContent) {
      baseTokens += weightedTokenUnits(m.reasoningContent);
    }
    if (m.toolCalls) {
      for (const tc of m.toolCalls) {
        baseTokens += weightedTokenUnits(tc.name) + weightedTokenUnits(tc.arguments) + 5;
      }
    }
  }
  if (req.tools) {
    baseTokens += JSON.stringify(req.tools).length / 3.5;
  }
  const raw = Math.ceil(baseTokens) + req.messages.length * 4;
  return Math.max(1, Math.ceil(raw * Math.max(0.95, calibrationFactor)));
}

/**
 * Updates EMA calibration factor, skipping prompt-cache-heavy turns to avoid downward distortion
 * and enforcing a strict floor of 0.95 (H-06 / D-07).
 */
export function updateEmaCalibration(
  currentFactor: number,
  estimatedTokens: number,
  actualPromptTokens: number,
  cachedTokens: number = 0,
): number {
  if (actualPromptTokens <= 0 || estimatedTokens <= 0) return Math.max(0.95, currentFactor);
  if (cachedTokens / actualPromptTokens > 0.5) return Math.max(0.95, currentFactor);
  const ratio = Math.min(2.0, Math.max(0.5, actualPromptTokens / estimatedTokens));
  const next = currentFactor * 0.8 + ratio * 0.2;
  return Math.max(0.95, Number(next.toFixed(4)));
}
