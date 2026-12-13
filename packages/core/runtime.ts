import type { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { BackendError } from "../backend-adapters/antigravity.ts";
import { digest, fail } from "./protocol.ts";
// Display summaries may be echoed, omitted, or merged by clients. They are not
// executable context and do not authorize or invalidate a tool continuation.
const conversationDigest = (messages: any[]) =>
  digest(
    messages.map(({ reasoning_content: _displayOnly, ...message }) =>
      message.role === "assistant" && message.tool_calls?.length && typeof message.content === "string" && !message.content.trim()
        ? { ...message, content: "" }
        : message,
    ),
  );
export class ToolLedger {
  rounds = new Map<string, any>();
  calls = new Map<string, string>();
  ttl = 24 * 60 * 60 * 1000;
  private db?: DatabaseSync;
  constructor(db?: DatabaseSync) {
    this.db = db;
    db?.exec(
      "CREATE TABLE IF NOT EXISTS tool_rounds (id TEXT PRIMARY KEY, metadata TEXT NOT NULL, expires INTEGER NOT NULL)",
    );
    if (db)
      for (const row of db
        .prepare("SELECT id,metadata FROM tool_rounds WHERE expires > ?")
        .all(Date.now())) {
        const round = JSON.parse(String(row.metadata));
        // An interrupted/restarted dispatch never finished for the client; allow
        // retrying the exact same tool results (round.results still guards tampering).
        if (round.state === "consuming" || round.state === "interrupted") {
          round.state = "pending";
          db.prepare(
            "INSERT OR REPLACE INTO tool_rounds (id,metadata,expires) VALUES (?,?,?)",
          ).run(String(row.id), JSON.stringify(round), round.expires);
        }
        this.rounds.set(String(row.id), round);
        for (const call of round.calls) this.calls.set(call.id, String(row.id));
      }
    this.cleanup();
  }
  persist(id: string) {
    const round = this.rounds.get(id);
    if (round)
      this.db
        ?.prepare(
          "INSERT OR REPLACE INTO tool_rounds (id,metadata,expires) VALUES (?,?,?)",
        )
        .run(id, JSON.stringify(round), round.expires);
  }
  cleanup() {
    const now = Date.now();
    this.db?.prepare("DELETE FROM tool_rounds WHERE expires <= ?").run(now);
    for (const [id, r] of this.rounds)
      if (r.expires <= now) {
        this.rounds.delete(id);
        for (const c of r.calls) this.calls.delete(c.id);
      }
  }
  register(
    scope: string,
    definitions: string,
    messages: any[],
    content: string,
    calls: any[],
  ) {
    if (!calls.length) return;
    this.cleanup();
    if (
      [...this.rounds.values()].filter(
        (r) => r.state === "pending" || r.state === "consuming",
      ).length >= 512
    )
      fail("resource_limit", "Too many pending tool rounds");
    if (this.rounds.size >= 8192) {
      const retired = [...this.rounds].find(
        ([, r]) => r.state !== "pending" && r.state !== "consuming",
      );
      if (!retired) fail("resource_limit", "Tool ledger is full");
      this.rounds.delete(retired![0]);
      for (const c of retired![1].calls) this.calls.delete(c.id);
      this.db?.prepare("DELETE FROM tool_rounds WHERE id = ?").run(retired![0]);
    }
    let roundId = calls[0].id;
    const prev = this.rounds.get(roundId);
    if (prev) {
      if (prev.state === "pending" || prev.state === "consuming") {
        // Avoid clobbering an active round when an upstream model reuses short IDs like call_0.
        roundId = `${roundId}#${randomUUID().slice(0, 8)}`;
      } else {
        for (const c of prev.calls) this.calls.delete(c.id);
      }
    }
    const prefix = [
      ...messages,
      { role: "assistant", content, tool_calls: calls },
    ];
    this.rounds.set(roundId, {
      scope,
      definitions,
      calls: calls.map((c) => ({ id: c.id })),
      prefix: conversationDigest(prefix),
      state: "pending",
      expires: Date.now() + this.ttl,
    });
    for (const c of calls) this.calls.set(c.id, roundId);
    this.persist(roundId);
  }
  consume(
    scope: string,
    definitions: string,
    messages: any[],
    displayEquivalentScopes: string[] = [],
  ) {
    this.cleanup();
    let start = messages.length;
    while (start > 0 && messages[start - 1].role === "tool") start--;
    if (start === messages.length) return null;
    const values = messages.slice(start);
    const ids = values.map((v) => v.tool_call_id);
    const conflict = (reason: string, message: string): never => {
      throw new BackendError("tool_conflict", message, reason);
    };
    if (new Set(ids).size !== ids.length)
      conflict("duplicate_results", "Duplicate results for one tool call");
    const roundId = this.calls.get(ids[0]);
    const round = roundId ? this.rounds.get(roundId) : null;
    if (!round) return null;
    if (round.scope !== scope && !displayEquivalentScopes.includes(round.scope))
      conflict(
        "route_changed",
        "Tool result belongs to a different API key, alias, backend model, or capability mapping.",
      );
    if (round.definitions !== definitions)
      conflict("tools_changed", "Tool definitions changed during this round.");
    if (round.state !== "pending")
      conflict(
        round.state === "consumed"
          ? "already_consumed"
          : round.state === "interrupted"
            ? "dispatch_interrupted"
            : "in_progress",
        "This tool result was already submitted or its backend dispatch was interrupted; do not replay it.",
      );
    if (
      round.calls.length !== ids.length ||
      ids.some((id) => this.calls.get(id) !== roundId)
    )
      conflict(
        "result_set_mismatch",
        "Tool results do not match all calls in this round.",
      );
    if (round.prefix !== conversationDigest(messages.slice(0, start)))
      conflict(
        "context_changed",
        "Conversation context changed before the tool results were submitted.",
      );
    const resultDigest = digest(values);
    if (round.results && round.results !== resultDigest)
      conflict(
        "results_changed",
        "Tool results changed after the first submission; retry the original results.",
      );
    round.results = resultDigest;
    // Atomic in this single Node event loop: transition before asynchronous dispatch.
    round.state = "consuming";
    this.persist(roundId!);
    return roundId!;
  }
  release(id: string | null) {
    if (id && this.rounds.get(id)?.state === "consuming") {
      this.rounds.get(id).state = "pending";
      this.persist(id);
    }
  }
  interrupt(id: string | null) {
    if (id && this.rounds.get(id)?.state === "consuming") {
      this.rounds.get(id).state = "pending";
      this.persist(id);
    }
  }
  finish(id: string | null) {
    if (id && this.rounds.has(id)) {
      this.rounds.get(id).state = "consumed";
      this.persist(id);
    }
  }
}
export type SchedulerWorkload = "interactive" | "background";
export type SchedulerWaitStats = {
  queue_ms: number;
  backend_active: number;
  backend_limit: number;
  total_active: number;
  total_limit: number;
  queue_length: number;
  queue_timeout_ms: number;
  workload_code: number;
  background_active: number;
  background_limit: number;
};
export type SchedulerOptions = {
  backendLimits?: Record<string, number>;
  queueTimeoutMs?: number;
};
export type SchedulerObserver = {
  workload?: SchedulerWorkload;
  owner?: string;
  task?: string;
  onWait?: (stats: SchedulerWaitStats) => void;
  onDispatch?: (stats: SchedulerWaitStats) => void;
};
type SchedulerItem = {
  backend: string;
  workload: SchedulerWorkload;
  owner: string;
  task: string;
  work: () => Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  signal: AbortSignal;
  observer: SchedulerObserver;
  queuedAt: number;
  timer?: ReturnType<typeof setTimeout>;
  abort: () => void;
  cleanup: () => void;
};
type FairOwner = { turn: number; tasks: Map<string, number> };
export class Scheduler {
  active = 0;
  perBackend = new Map<string, number>();
  queue: SchedulerItem[] = [];
  private backgroundActive = 0;
  private quarantinedExecutors = 0;
  private interactiveAdmissions = 0;
  private nextTurn = 0;
  private owners: Record<SchedulerWorkload, Map<string, FairOwner>> = {
    interactive: new Map(),
    background: new Map(),
  };
  readonly unlimited: boolean;
  private backendLimits: Map<string, number>;
  readonly queueTimeoutMs: number;
  readonly backgroundLimit: number;
  readonly backgroundQueueLimit: number;
  constructor(
    publicLimit: number | null = null,
    queueLimit = 24,
    options: SchedulerOptions = {},
  ) {
    if (
      publicLimit !== null &&
      (!Number.isSafeInteger(publicLimit) || publicLimit < 1)
    )
      throw new RangeError("Scheduler concurrency must be a positive integer");
    if (!Number.isSafeInteger(queueLimit) || queueLimit < 0)
      throw new RangeError(
        "Scheduler queue limit must be a nonnegative integer",
      );
    this.queueTimeoutMs = options.queueTimeoutMs ?? 30000;
    if (
      !Number.isSafeInteger(this.queueTimeoutMs) ||
      this.queueTimeoutMs < 1 ||
      this.queueTimeoutMs > 2147483647
    )
      throw new RangeError(
        "Scheduler queue timeout must be a bounded positive integer",
      );
    this.backendLimits = new Map(Object.entries(options.backendLimits ?? {}));
    for (const value of this.backendLimits.values())
      if (!Number.isSafeInteger(value) || value < 1)
        throw new RangeError("Backend concurrency must be a positive integer");
    this.unlimited = publicLimit === null;
    this.limit = publicLimit ?? Infinity;
    this.queueLimit = queueLimit;
    this.backgroundLimit = this.unlimited
      ? Infinity
      : Math.max(1, this.limit - 1);
    this.backgroundQueueLimit = this.unlimited
      ? Infinity
      : Math.max(0, queueLimit - 1);
  }
  limit: number;
  queueLimit: number;
  private backendLimit(backend: string) {
    return this.unlimited
      ? Infinity
      : Math.min(this.limit, this.backendLimits.get(backend) ?? this.limit);
  }
  snapshot() {
    const backgroundQueued = this.queue.filter(
      (item) => item.workload === "background",
    ).length;
    // Only aggregate counts and caps leave the scheduler. Fairness identities
    // are opaque caller metadata and never appear in diagnostics.
    return {
      total_active: this.active,
      total_limit: this.unlimited ? null : this.limit,
      concurrency_mode: this.unlimited ? "unlimited" : "bounded",
      queue_length: this.queue.length,
      queue_limit: this.unlimited ? null : this.queueLimit,
      interactive_active: this.active - this.backgroundActive,
      interactive_queued: this.queue.length - backgroundQueued,
      background_active: this.backgroundActive,
      background_queued: backgroundQueued,
      background_limit: this.unlimited ? null : this.backgroundLimit,
      background_queue_limit: this.unlimited ? null : this.backgroundQueueLimit,
      queue_timeout_ms: this.unlimited ? 0 : this.queueTimeoutMs,
      quarantined_executors: this.quarantinedExecutors,
    };
  }
  private stats(
    backend: string,
    queuedAt: number,
    workload: SchedulerWorkload,
  ): SchedulerWaitStats {
    return {
      queue_ms: Math.max(0, Date.now() - queuedAt),
      backend_active: this.perBackend.get(backend) ?? 0,
      backend_limit: this.unlimited ? 0 : this.backendLimit(backend),
      total_active: this.active,
      total_limit: this.unlimited ? 0 : this.limit,
      queue_length: this.queue.length,
      queue_timeout_ms: this.unlimited ? 0 : this.queueTimeoutMs,
      workload_code: workload === "background" ? 1 : 0,
      background_active: this.backgroundActive,
      background_limit: this.unlimited ? 0 : this.backgroundLimit,
    };
  }
  private observe(
    callback: ((stats: SchedulerWaitStats) => void) | undefined,
    stats: SchedulerWaitStats,
  ) {
    // Diagnostics must not change admission, cancellation or dispatch outcomes.
    try {
      callback?.(stats);
    } catch {}
  }
  private eligible(backend: string, workload: SchedulerWorkload) {
    return (
      this.active < this.limit &&
      (this.perBackend.get(backend) ?? 0) < this.backendLimit(backend) &&
      (this.unlimited ||
        workload === "interactive" ||
        (this.backgroundActive < this.backgroundLimit &&
          (this.limit > 1 ||
            !this.queue.some((item) => item.workload === "interactive"))))
    );
  }
  private register(item: SchedulerItem) {
    const owners = this.owners[item.workload];
    let owner = owners.get(item.owner);
    if (!owner) {
      owner = { turn: this.nextTurn++, tasks: new Map() };
      owners.set(item.owner, owner);
    }
    if (!owner.tasks.has(item.task))
      owner.tasks.set(item.task, this.nextTurn++);
  }
  private prune(item: SchedulerItem) {
    const owners = this.owners[item.workload];
    const owner = owners.get(item.owner);
    if (!owner) return;
    const queued = this.queue.filter(
      (other) => other.workload === item.workload && other.owner === item.owner,
    );
    if (!queued.some((other) => other.task === item.task))
      owner.tasks.delete(item.task);
    if (!queued.length) owners.delete(item.owner);
  }
  private candidate(workload: SchedulerWorkload) {
    let chosen = -1;
    let ownerTurn = Infinity;
    let taskTurn = Infinity;
    const seen = new Map<string, Set<string>>();
    for (const [index, item] of this.queue.entries()) {
      if (item.workload !== workload) continue;
      let tasks = seen.get(item.owner);
      if (!tasks) seen.set(item.owner, (tasks = new Set()));
      if (tasks.has(item.task)) continue;
      tasks.add(item.task);
      // Each task is FIFO. A task waiting for a constrained backend does not
      // block another task, owner or backend with available capacity.
      if (!this.eligible(item.backend, workload)) continue;
      const owner = this.owners[workload].get(item.owner)!;
      const task = owner.tasks.get(item.task)!;
      if (
        owner.turn < ownerTurn ||
        (owner.turn === ownerTurn && task < taskTurn)
      ) {
        chosen = index;
        ownerTurn = owner.turn;
        taskTurn = task;
      }
    }
    return chosen;
  }
  run<T>(
    backend: string,
    signal: AbortSignal,
    work: () => Promise<T>,
    observer: SchedulerObserver = {},
  ): Promise<T> {
    if (signal.aborted) return Promise.reject(signal.reason);
    this.drain();
    const queuedAt = Date.now();
    const workload = observer.workload ?? "interactive";
    const owner = observer.owner ?? "default";
    // Legacy callers retain FIFO per backend; explicit task IDs retain FIFO
    // across their requests even when those requests use different backends.
    const task = observer.task ?? backend;
    const direct =
      this.eligible(backend, workload) &&
      !this.queue.some(
        (item) =>
          item.workload === workload &&
          item.owner === owner &&
          item.task === task,
      );
    if (
      !direct &&
      (this.queue.length >= this.queueLimit ||
        (workload === "background" &&
          this.queue.filter((item) => item.workload === "background").length >=
            this.backgroundQueueLimit))
    ) {
      this.observe(observer.onWait, this.stats(backend, queuedAt, workload));
      fail("queue_full", "Gateway queue is full");
    }
    return new Promise((resolve, reject) => {
      const item: SchedulerItem = {
        backend,
        workload,
        owner,
        task,
        work,
        resolve: (value) => resolve(value as T),
        reject,
        signal,
        observer,
        queuedAt,
        abort: () => {},
        cleanup: () => {},
      };
      item.cleanup = () => {
        clearTimeout(item.timer);
        signal.removeEventListener("abort", item.abort);
      };
      if (direct) {
        this.start(item, true);
        return;
      }
      item.abort = () => {
        const i = this.queue.indexOf(item);
        if (i >= 0) {
          this.queue.splice(i, 1);
          item.cleanup();
          this.prune(item);
          this.observe(
            observer.onWait,
            this.stats(backend, queuedAt, workload),
          );
          reject(signal.reason);
          this.drain();
        }
      };
      item.timer = setTimeout(() => {
        const i = this.queue.indexOf(item);
        if (i < 0) return;
        this.queue.splice(i, 1);
        item.cleanup();
        this.prune(item);
        const stats = this.stats(backend, queuedAt, workload);
        this.observe(observer.onWait, stats);
        reject(
          new BackendError(
            "queue_timeout",
            "Queue deadline exceeded",
            undefined,
            { diagnostics: stats },
          ),
        );
        this.drain();
      }, this.queueTimeoutMs);
      signal.addEventListener("abort", item.abort, { once: true });
      this.queue.push(item);
      this.register(item);
      this.observe(observer.onWait, this.stats(backend, queuedAt, workload));
      this.drain();
    });
  }
  private start(item: SchedulerItem, notifyWait = false) {
    item.cleanup();
    const owner = this.owners[item.workload].get(item.owner);
    if (owner) {
      owner.turn = this.nextTurn++;
      if (owner.tasks.has(item.task))
        owner.tasks.set(item.task, this.nextTurn++);
    }
    this.prune(item);
    this.active++;
    if (item.workload === "background") {
      this.backgroundActive++;
      this.interactiveAdmissions = 0;
    } else {
      this.interactiveAdmissions = this.queue.some(
        (queued) => queued.workload === "background",
      )
        ? Math.min(8, this.interactiveAdmissions + 1)
        : 0;
    }
    this.perBackend.set(
      item.backend,
      (this.perBackend.get(item.backend) ?? 0) + 1,
    );
    if (notifyWait)
      this.observe(
        item.observer.onWait,
        this.stats(item.backend, item.queuedAt, item.workload),
      );
    this.observe(
      item.observer.onDispatch,
      this.stats(item.backend, item.queuedAt, item.workload),
    );
    Promise.resolve()
      .then(() => {
        item.signal.throwIfAborted();
        return item.work();
      })
      .then(
        (value) => {
          item.resolve(value);
          this.release(item);
        },
        (error) => {
          item.reject(error);
          if (
            ["codex_cleanup_failed", "workbuddy_cleanup_failed"].includes(
              error?.code,
            )
          ) {
            // A failed cleanup has not proved that the isolated executor is
            // gone. Report failure now, but keep its permit until exit is
            // positively confirmed. Missing/rejected confirmation stays held.
            this.quarantinedExecutors++;
            if (
              error.cleanupPending &&
              typeof error.cleanupPending.then === "function"
            )
              Promise.resolve(error.cleanupPending).then(
                () => {
                  this.quarantinedExecutors--;
                  this.release(item);
                },
                () => {},
              );
          } else this.release(item);
        },
      );
  }
  private release(item: SchedulerItem) {
    // Abort does not settle adapter work. Its lease remains held until work
    // settles and, when necessary, the isolated executor exit is confirmed.
    this.active--;
    if (item.workload === "background") this.backgroundActive--;
    this.perBackend.set(
      item.backend,
      (this.perBackend.get(item.backend) ?? 1) - 1,
    );
    this.drain();
  }
  drain() {
    while (this.active < this.limit) {
      const interactive = this.candidate("interactive");
      const background = this.candidate("background");
      // Reserve a running slot for foreground work, and after eight foreground
      // admissions give eligible background work one turn. At limit one an
      // already queued foreground request always retains priority.
      const index =
        background >= 0 && (interactive < 0 || this.interactiveAdmissions >= 8)
          ? background
          : interactive;
      if (index < 0) return;
      this.start(this.queue.splice(index, 1)[0]);
    }
  }
}
