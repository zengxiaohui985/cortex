import { createHash } from "node:crypto";
import type { Image, MediaAttachment } from "../core/protocol.ts";
/** Deduplicate bytes sent upstream without changing caller history or attachment IDs. */
export function prepareImages(input: Image[] = []) {
  const images: Image[] = [],
    groups: number[][] = [];
  const indices = new Map<string, number>();
  let originalBytes = 0,
    forwardedBytes = 0;
  for (let index = 0; index < input.length; index++) {
    const value = input[index];
    const bytes = Buffer.byteLength(value.base64, "base64");
    originalBytes += bytes;
    const key = createHash("sha256")
      .update(value.dataUrl)
      .update("\0" + (value.detail ?? "unspecified"))
      .digest("hex");
    let target = indices.get(key);
    if (target === undefined) {
      target = images.length;
      indices.set(key, target);
      images.push(value);
      groups.push([]);
      forwardedBytes += bytes;
    }
    groups[target].push(index + 1);
  }
  const referenceNote =
    images.length === input.length
      ? ""
      : "\nImage attachment mapping: identical attachments are sent once. " +
        groups
          .map(
            (ids, index) =>
              `Image input ${index + 1} corresponds to attachment reference${ids.length > 1 ? "s" : ""} ${ids.join(", ")}.`,
          )
          .join(" ");
  return {
    images,
    referenceNote,
    stats: {
      images_received: input.length,
      images_forwarded: images.length,
      image_bytes_received: originalBytes,
      image_bytes_forwarded: forwardedBytes,
    },
  };
}
/** Deduplicate non-image binary media (PDF, audio, video) in first-seen order. */
export function prepareMedia(input: MediaAttachment[] = []) {
  const items: MediaAttachment[] = [];
  const seen = new Set<string>();
  let originalBytes = 0,
    forwardedBytes = 0;
  for (const value of input) {
    const bytes = Buffer.byteLength(value.base64, "base64");
    originalBytes += bytes;
    const key = createHash("sha256")
      .update(value.mimeType)
      .update("\0")
      .update(value.base64)
      .digest("hex");
    if (!seen.has(key)) {
      seen.add(key);
      items.push(value);
      forwardedBytes += bytes;
    }
  }
  return {
    items,
    stats: input.length
      ? {
          media_received: input.length,
          media_forwarded: items.length,
          media_bytes_received: originalBytes,
          media_bytes_forwarded: forwardedBytes,
        }
      : {},
  };
}
