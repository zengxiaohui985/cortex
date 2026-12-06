import { BackendError } from "./error.ts";
import { resourceLimits } from "../core/resource-limits.ts";
const MAX_BYTES = resourceLimits.summaryBytes;
/** Append-only display summaries; never reads raw reasoning or encrypted blocks. */
export class SummaryBuffer {
  parts = new Map<string, string>();
  text = "";
  emitted = "";
  private retainedBytes = 0;
  onDelta?: (text: string) => void;
  constructor(onDelta?: (text: string) => void) {
    this.onDelta = onDelta;
  }
  snapshot(key: string, value: unknown) {
    if (typeof value !== "string")
      throw new BackendError(
        "invalid_upstream_response",
        "Invalid display summary",
      );
    if (!value.startsWith(this.parts.get(key) ?? ""))
      throw new BackendError(
        "invalid_upstream_response",
        "Upstream rewrote a display summary; not retried",
      );
    const previous = this.parts.get(key);
    const retained =
      this.retainedBytes +
      Buffer.byteLength(value) -
      Buffer.byteLength(previous ?? "") +
      (previous === undefined ? Buffer.byteLength(key) : 0);
    if (retained > MAX_BYTES)
      throw new BackendError(
        "upstream_too_large",
        "Display summary exceeds the local memory protection limit",
        "summary_size_limit",
      );
    this.retainedBytes = retained;
    this.parts.set(key, value);
    const next = [...this.parts.values()].filter(Boolean).join("\n\n");
    if (Buffer.byteLength(next) > MAX_BYTES)
      throw new BackendError(
        "upstream_too_large",
        "Display summary exceeds the local memory protection limit",
        "summary_size_limit",
      );
    if (!next.startsWith(this.text))
      throw new BackendError(
        "invalid_upstream_response",
        "Upstream reordered a display summary; not retried",
      );
    this.text = next;
    const safe = /[\uD800-\uDBFF]$/.test(next) ? next.slice(0, -1) : next;
    const delta = safe.slice(this.emitted.length);
    this.emitted = safe;
    if (delta) this.onDelta?.(delta);
  }
  finish() {
    if (
      this.emitted !== this.text ||
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(
        this.text,
      )
    )
      throw new BackendError(
        "invalid_upstream_response",
        "Invalid Unicode in display summary",
      );
    return this.text;
  }
}
export class CodexSummaries extends SummaryBuffer {
  handle(message: any) {
    const p = message.params ?? {};
    if (message.method === "item/reasoning/summaryTextDelta") {
      if (
        typeof p.itemId !== "string" ||
        p.itemId.length > 256 ||
        !Number.isInteger(p.summaryIndex) ||
        p.summaryIndex < 0 ||
        typeof p.delta !== "string"
      )
        throw new BackendError(
          "invalid_upstream_response",
          "Invalid Codex summary event",
        );
      const key = JSON.stringify([p.itemId, p.summaryIndex]);
      this.snapshot(key, (this.parts.get(key) ?? "") + p.delta);
    }
    if (
      message.method === "item/completed" &&
      p.item?.type === "reasoning" &&
      Array.isArray(p.item.summary)
    ) {
      const id = p.item.id;
      if (
        typeof id !== "string" ||
        p.item.summary.some((s: unknown) => typeof s !== "string")
      )
        throw new BackendError(
          "invalid_upstream_response",
          "Invalid Codex summary snapshot",
        );
      for (const key of this.parts.keys()) {
        const [item, index] = JSON.parse(key);
        if (item === id && index >= p.item.summary.length)
          throw new BackendError(
            "invalid_upstream_response",
            "Incomplete Codex summary snapshot",
          );
      }
      p.item.summary.forEach((text: string, index: number) =>
        this.snapshot(JSON.stringify([id, index]), text),
      );
    }
  }
}

/** Antigravity's display field is distinct from rawThinking and signatures. */
export class AntigravitySummaries extends SummaryBuffer {
  handle(steps: any[]) {
    for (let index = 0; index < steps.length; index++) {
      const response = steps[index]?.plannerResponse;
      if (!response || response.thinkingRedacted === true) continue;
      if (response.thinking !== undefined)
        this.snapshot(String(index), response.thinking);
    }
  }
}
