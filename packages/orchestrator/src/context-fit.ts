import type { CanonicalRequest } from "@cortex/contracts";

export function estimateInputTokens(req: CanonicalRequest, calibrationFactor: number = 1.0): number {
  let chars = 0;
  for (const m of req.messages) {
    if (typeof m.content === "string") {
      chars += m.content.length;
    } else if (Array.isArray(m.content)) {
      for (const p of m.content) {
        if (p.type === "text" && p.text) chars += p.text.length;
        else if (p.type === "image_url") chars += 1600; // conservative image token estimate
      }
    }
    if (m.toolCalls) {
      for (const tc of m.toolCalls) {
        chars += tc.name.length + tc.arguments.length + 16;
      }
    }
  }
  if (req.tools) {
    chars += JSON.stringify(req.tools).length;
  }
  // Rough 3.5 chars/token heuristic multiplied by EMA calibration factor
  const raw = Math.ceil(chars / 3.5) + req.messages.length * 4;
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
