import { scrubSensitiveText } from "@cortex/contracts";

export function redactCommandPreview(cmd: string | undefined, maxLen: number = 80): string {
  if (!cmd) return "";
  const cleaned = scrubSensitiveText(cmd).replace(/\s+/g, " ").trim();
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen)}…` : cleaned;
}
