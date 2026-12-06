import { BackendError } from "./error.ts";

/** Generation is allowed to continue while measured display/body deltas arrive.
 * Repeated snapshots and transport acknowledgements do not count as progress. */
export const generationTimeouts = {
  firstProgressMs: 180000,
  idleMs: 120000,
  totalMs: 600000,
};
// Codex's documented native SSE idle default is 300000ms. Public summaries are
// optional; this is a separate proxy display-progress guard, not a native setting.
export const codexGenerationTimeouts = {
  firstProgressMs: 300000,
  idleMs: 300000,
  totalMs: 600000,
};
export const requestTimeoutMs = 700000;
export const clientTimeoutMs = 720000; // Covers queueing, cleanup and the bounded format correction.
export class GenerationDeadline {
  private started: number;
  private lastProgress: number | null = null;
  private events = 0;
  private summaryChars = 0;
  private bodyChars = 0;
  private now: () => number;
  private budgets: typeof generationTimeouts;
  constructor(now = () => performance.now(), budgets = generationTimeouts) {
    this.now = now;
    this.started = now();
    this.budgets = { ...budgets };
  }
  progress(kind: "summary" | "body", chars: number) {
    if (!Number.isSafeInteger(chars) || chars <= 0) return;
    this.lastProgress = this.now();
    this.events++;
    if (kind === "summary") this.summaryChars += chars;
    else this.bodyChars += chars;
  }
  remainingMs() {
    const now = this.now();
    return Math.min(
      this.started + this.budgets.totalMs - now,
      (this.lastProgress === null
        ? this.started + this.budgets.firstProgressMs
        : this.lastProgress + this.budgets.idleMs) - now,
    );
  }
  diagnostics() {
    return {
      model_elapsed_ms: Math.max(0, Math.floor(this.now() - this.started)),
      model_idle_ms: Math.max(
        0,
        Math.floor(this.now() - (this.lastProgress ?? this.started)),
      ),
      model_progress_events: this.events,
      model_summary_chars: this.summaryChars,
      model_body_chars: this.bodyChars,
      timeout_first_progress_ms: this.budgets.firstProgressMs,
      timeout_idle_ms: this.budgets.idleMs,
      timeout_total_ms: this.budgets.totalMs,
    };
  }
  check(backend: string) {
    if (this.remainingMs() > 0) return;
    const total = this.now() - this.started >= this.budgets.totalMs;
    const reason = total
      ? "model_total_timeout"
      : this.lastProgress === null
        ? "model_first_progress_timeout"
        : "model_idle_timeout";
    throw new BackendError(
      "upstream_timeout",
      `${backend} ${reason === "model_total_timeout" ? `exceeded the ${this.budgets.totalMs / 1000}-second local generation limit` : reason === "model_first_progress_timeout" ? `produced no display summary or answer for ${this.budgets.firstProgressMs / 1000} seconds` : `produced no new display summary or answer for ${this.budgets.idleMs / 1000} seconds`}. Automatic replay is disabled. Start a new message to continue; do not rerun completed client tools.`,
      reason,
      { diagnostics: this.diagnostics() },
    );
  }
}
