import { BackendError } from "./error.ts";
import { resourceLimits } from "../core/resource-limits.ts";
export const MAX_CODEX_FRAME_BYTES = resourceLimits.upstreamBytes;
/** Bound each NDJSON frame, not a combined chunk of several complete frames.
 * Accumulate bytes once and decode only complete lines, preserving split UTF-8. */
export class JsonLineReader {
  private parts: Buffer[] = [];
  private bytes = 0;
  private decoder = new TextDecoder("utf-8", { fatal: true });
  private limit: number;
  constructor(limit = MAX_CODEX_FRAME_BYTES) {
    this.limit = limit;
  }
  push(chunk: Buffer, onLine: (line: string, bytes: number) => boolean | void) {
    let from = 0;
    while (from < chunk.length) {
      const newline = chunk.indexOf(10, from);
      const end = newline < 0 ? chunk.length : newline;
      const part = chunk.subarray(from, end);
      const bytes = this.bytes + part.length;
      if (bytes > this.limit)
        throw new BackendError(
          "upstream_too_large",
          "Codex protocol frame exceeds the bounded local transport limit.",
          "codex_frame_limit",
          {
            diagnostics: {
              codex_frame_bytes: bytes,
              codex_frame_limit: this.limit,
            },
          },
        );
      if (part.length) this.parts.push(part);
      this.bytes = bytes;
      if (newline < 0) return;
      const size = this.bytes;
      const data =
        this.parts.length === 1
          ? this.parts[0]
          : Buffer.concat(this.parts, size);
      this.clear();
      let line: string;
      try {
        line = this.decoder.decode(data);
      } catch {
        throw new BackendError(
          "invalid_upstream_response",
          "Invalid UTF-8 in Codex protocol frame.",
          "codex_frame_encoding",
        );
      }
      if (line.trim() && onLine(line, size) === false) return;
      from = end + 1;
    }
  }
  clear() {
    this.parts = [];
    this.bytes = 0;
  }
}
