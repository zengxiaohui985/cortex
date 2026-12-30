import type { CanonicalMessage } from "@cortex/contracts";

function fnv1aHex(input: string, seed: number): string {
  let h = seed >>> 0;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

function stableHash24(input: string): string {
  return (
    fnv1aHex(input, 0x811c9dc5) +
    fnv1aHex(`${input.length}\0${input}`, 0x9e3779b1) +
    fnv1aHex(input.split("").reverse().join(""), 0x85ebca6b)
  );
}

function extractSeedFromFirstUserMessage(messages: CanonicalMessage[]): string {
  for (const m of messages) {
    if (m.role !== "user") continue;
    let rawText = "";
    let firstImageUrl = "";
    if (typeof m.content === "string") {
      rawText = m.content;
    } else if (Array.isArray(m.content)) {
      const textParts: string[] = [];
      for (const p of m.content) {
        if (p.type === "text" && p.text) textParts.push(p.text);
        else if (p.type === "image_url" && p.imageUrl && !firstImageUrl) {
          firstImageUrl = p.imageUrl;
        }
      }
      rawText = textParts.join(" ");
    }
    const cleaned = rawText
      .replace(/<env>[\s\S]*?<\/env>/gi, "")
      .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 400);
    if (cleaned) return cleaned;
    if (firstImageUrl) return `img:${firstImageUrl.slice(0, 256)}`;
  }
  return "";
}

export function deriveSessionHint(
  messages: CanonicalMessage[],
  explicitHeader?: string,
  cwd?: string,
): string | undefined {
  const header = explicitHeader?.trim();
  if (header) return header.slice(0, 128);
  const seed = extractSeedFromFirstUserMessage(messages);
  if (!seed) return undefined;
  return `conv_${stableHash24(`${cwd ?? ""}\0${seed}`)}`;
}
