import type { Writable } from "node:stream";
import { BackendError } from "../backend-adapters/error.ts";
import { resourceLimits } from "./resource-limits.ts";
import { SSE_CLOSE_CAUSES } from "./error-log.ts";

/** Synchronous producer callbacks, bounded queue, and real Writable backpressure. */
export class SseWriter {
  error?: Error;
  private queue: (Buffer | null)[] = [];
  private head = 0;
  private offset = 0;
  private queuedBytes = 0;
  private blocked = false;
  private pendingWrites = 0;
  private disposed = false;
  private timer?: ReturnType<typeof setTimeout>;
  private writes = 0;
  private bytes = 0;
  private drainWaits = 0;
  private drainWaitStartedAt: number | null = null;
  private drainWaitMs = 0;
  private closeCause: number = SSE_CLOSE_CAUSES.none;
  private flushing = false;
  private waiters: { resolve: () => void; reject: (error: Error) => void }[] =
    [];
  private target: Writable;
  private signal: AbortSignal;
  private onFailure: () => void;
  private limit: number;
  private drainTimeoutMs: number;
  constructor(
    target: Writable,
    signal: AbortSignal,
    onFailure: () => void,
    options: { limit?: number; drainTimeoutMs?: number } = {},
  ) {
    this.target = target;
    this.signal = signal;
    this.onFailure = onFailure;
    this.limit = options.limit ?? resourceLimits.streamQueueBytes;
    this.drainTimeoutMs = options.drainTimeoutMs ?? 120000;
    target.on("drain", this.drain);
    target.on("error", this.errored);
    target.on("close", this.closed);
    signal.addEventListener("abort", this.aborted, { once: true });
    if (signal.aborted) this.aborted();
  }
  snapshot(): Record<string, number> {
    const activeWait =
      this.drainWaitStartedAt !== null
        ? Math.max(0, Date.now() - this.drainWaitStartedAt)
        : 0;
    return {
      sse_writes: this.writes,
      sse_bytes: this.bytes,
      sse_pending_writes: this.pendingWrites,
      sse_queued_bytes: this.queuedBytes,
      sse_target_buffered_bytes: Number.isFinite(this.target.writableLength)
        ? this.target.writableLength
        : 0,
      sse_blocked: this.blocked ? 1 : 0,
      sse_drain_waits: this.drainWaits,
      sse_drain_wait_ms: this.drainWaitMs + activeWait,
      sse_close_cause: this.closeCause,
      sse_flushing: this.flushing ? 1 : 0,
    };
  }
  private finishDrainWait() {
    if (this.drainWaitStartedAt !== null) {
      this.drainWaitMs += Math.max(0, Date.now() - this.drainWaitStartedAt);
      this.drainWaitStartedAt = null;
    }
  }
  private fail(error: Error, cause: number) {
    if (this.error || this.disposed) return;
    this.closeCause = cause;
    this.finishDrainWait();
    if (error instanceof BackendError) {
      error.diagnostics = { ...this.snapshot(), ...error.diagnostics };
    }
    this.error = error;
    for (const waiter of this.waiters.splice(0)) waiter.reject(error);
    this.dispose();
    this.onFailure();
  }
  private aborted = () =>
    this.fail(
      new BackendError("cancelled", "Client disconnected", "downstream_aborted"),
      SSE_CLOSE_CAUSES.signal_abort,
    );
  private closed = () =>
    this.fail(
      new BackendError(
        "cancelled",
        "Client response stream closed",
        "downstream_closed",
      ),
      SSE_CLOSE_CAUSES.target_close,
    );
  private errored = () =>
    this.fail(
      new BackendError(
        "cancelled",
        "Client response stream error",
        "downstream_stream_error",
      ),
      SSE_CLOSE_CAUSES.target_error,
    );
  private drain = () => {
    this.blocked = false;
    this.finishDrainWait();
    clearTimeout(this.timer);
    this.timer = undefined;
    this.pump();
  };
  write(value: string) {
    if (this.error) throw this.error;
    if (this.disposed)
      throw new BackendError(
        "cancelled",
        "Client response stream closed",
        "downstream_closed",
        { diagnostics: this.snapshot() },
      );
    const bytes = Buffer.byteLength(value);
    if (bytes + this.queuedBytes + this.target.writableLength > this.limit) {
      const error = new BackendError(
        "downstream_too_large",
        "Pending response exceeds the local memory protection limit; automatic replay is disabled",
        "stream_queue_limit",
      );
      this.fail(error, SSE_CLOSE_CAUSES.queue_limit);
      throw error;
    }
    this.writes++;
    this.bytes += bytes;
    if (this.head === this.queue.length) {
      this.queue = [];
      this.head = 0;
    }
    this.queue.push(Buffer.from(value));
    this.queuedBytes += bytes;
    this.pump();
    if (this.error) throw this.error;
  }
  private pump() {
    if (this.blocked || this.disposed) return;
    try {
      while (this.head < this.queue.length) {
        const first = this.queue[this.head]!;
        const end = Math.min(first.length, this.offset + 64 * 1024);
        const chunk = first.subarray(this.offset, end);
        this.offset = end;
        this.queuedBytes -= chunk.length;
        if (end === first.length) {
          this.queue[this.head++] = null;
          this.offset = 0;
        }
        this.pendingWrites++;
        if (
          !this.target.write(chunk, (error) => {
            this.pendingWrites--;
            // Writable emits the error event after a failing write callback.
            // Keep the listener until that event; disposing here can make it unhandled.
            if (error && !this.disposed) {
              // Some wrappers never emit error after a failed callback.
              // Reject flush immediately and absorb any later stream error.
              this.target.once("error", () => {});
              this.fail(
                new BackendError(
                  "cancelled",
                  "Client response write failed",
                  "downstream_write_failed",
                ),
                SSE_CLOSE_CAUSES.write_cb_error,
              );
            } else if (!this.disposed) {
              // The timeout bounds inactivity, not the lifetime of a busy queue.
              this.timer?.refresh();
              this.settle();
            }
          })
        ) {
          if (this.disposed) return;
          this.blocked = true;
          this.drainWaits++;
          this.drainWaitStartedAt ??= Date.now();
          this.ensureTimeout();
          return;
        }
      }
      this.settle();
    } catch (error) {
      this.fail(error as Error, SSE_CLOSE_CAUSES.sync_throw);
    }
  }
  private ensureTimeout() {
    if (this.timer || this.disposed) return;
    this.drainWaitStartedAt ??= Date.now();
    this.timer = setTimeout(
      () =>
        this.fail(
          new BackendError(
            "downstream_timeout",
            "Client response stalled for " + this.drainTimeoutMs + " ms; automatic replay is disabled",
            "stream_drain_timeout",
          ),
          SSE_CLOSE_CAUSES.drain_timeout,
        ),
      this.drainTimeoutMs,
    );
    this.timer.unref?.();
  }
  private settle() {
    if (
      !this.blocked &&
      this.head === this.queue.length &&
      !this.pendingWrites
    ) {
      this.finishDrainWait();
      clearTimeout(this.timer);
      this.timer = undefined;
      for (const waiter of this.waiters.splice(0)) waiter.resolve();
    } else this.ensureTimeout();
  }
  async flush() {
    if (this.error) throw this.error;
    if (this.blocked || this.head < this.queue.length || this.pendingWrites) {
      this.flushing = true;
      try {
        await new Promise<void>((resolve, reject) =>
          this.waiters.push({ resolve, reject }),
        );
      } finally {
        this.flushing = false;
      }
    }
    if (this.error) throw this.error;
  }
  dispose() {
    this.disposed = true;
    this.finishDrainWait();
    clearTimeout(this.timer);
    this.timer = undefined;
    const cancel =
      this.error ??
      new BackendError(
        "cancelled",
        "Client response stream closed",
        "downstream_closed",
        { diagnostics: this.snapshot() },
      );
    for (const waiter of this.waiters.splice(0)) waiter.reject(cancel);
    this.target.off("drain", this.drain);
    this.target.off("error", this.errored);
    this.target.off("close", this.closed);
    this.signal.removeEventListener("abort", this.aborted);
    this.queue = [];
    this.queuedBytes = 0;
  }
}
