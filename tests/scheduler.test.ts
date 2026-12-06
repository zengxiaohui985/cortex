import test from "node:test";
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import {
  Scheduler,
  type SchedulerWaitStats,
} from "../packages/core/runtime.ts";

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
const signal = () => new AbortController().signal;

test("two isolated Codex jobs run while later jobs wait in FIFO order", async () => {
  const scheduler = new Scheduler(2, 8, {
    backendLimits: { "codex-client": 2, "antigravity-client": 1 },
    queueTimeoutMs: 120000,
  });
  const background = barrier(),
    main = barrier(),
    thirdRelease = barrier(),
    backgroundStarted = barrier(),
    mainStarted = barrier(),
    thirdStarted = barrier(),
    fourthStarted = barrier();
  const order: number[] = [];
  const dispatched: SchedulerWaitStats[] = [];
  const first = scheduler.run("codex-client", signal(), async () => {
    backgroundStarted.resolve();
    await background.promise;
  });
  await backgroundStarted.promise;
  const second = scheduler.run(
    "codex-client",
    signal(),
    async () => {
      mainStarted.resolve();
      await main.promise;
    },
    { onDispatch: (stats) => dispatched.push(stats) },
  );
  await mainStarted.promise;
  const third = scheduler.run("codex-client", signal(), async () => {
    order.push(3);
    thirdStarted.resolve();
    await thirdRelease.promise;
  });
  const fourth = scheduler.run("codex-client", signal(), async () => {
    order.push(4);
    fourthStarted.resolve();
  });
  assert.equal(scheduler.active, 2);
  assert.equal(scheduler.queue.length, 2);
  assert.equal(dispatched[0].backend_active, 2);
  assert.equal(dispatched[0].backend_limit, 2);
  main.resolve();
  await thirdStarted.promise;
  assert.deepEqual(order, [3]);
  assert.equal(scheduler.perBackend.get("codex-client"), 2);
  thirdRelease.resolve();
  await fourthStarted.promise;
  assert.deepEqual(order, [3, 4]);
  background.resolve();
  await Promise.all([first, second, third, fourth]);
  await turn();
  assert.equal(scheduler.active, 0);
});

test("global bound and the Antigravity single lane hold while eligible Codex work passes it", async () => {
  const scheduler = new Scheduler(2, 8, {
    backendLimits: { "codex-client": 2, "antigravity-client": 1 },
  });
  const order: string[] = [];
  const jobs = new Map<
    string,
    { started: ReturnType<typeof barrier>; release: ReturnType<typeof barrier> }
  >();
  const start = (name: string, backend: string) => {
    const started = barrier(),
      release = barrier();
    jobs.set(name, { started, release });
    return scheduler.run(backend, signal(), async () => {
      order.push(name);
      started.resolve();
      assert.ok(scheduler.active <= 2);
      assert.ok((scheduler.perBackend.get("antigravity-client") ?? 0) <= 1);
      await release.promise;
    });
  };
  const ag1 = start("ag1", "antigravity-client");
  await jobs.get("ag1")!.started.promise;
  const ag2 = start("ag2", "antigravity-client");
  const codex1 = start("codex1", "codex-client");
  await jobs.get("codex1")!.started.promise;
  const codex2 = start("codex2", "codex-client");
  assert.deepEqual(order, ["ag1", "codex1"]);
  jobs.get("codex1")!.release.resolve();
  await jobs.get("codex2")!.started.promise;
  assert.deepEqual(order, ["ag1", "codex1", "codex2"]);
  jobs.get("ag1")!.release.resolve();
  await jobs.get("ag2")!.started.promise;
  assert.deepEqual(order, ["ag1", "codex1", "codex2", "ag2"]);
  jobs.get("ag2")!.release.resolve();
  jobs.get("codex2")!.release.resolve();
  await Promise.all([ag1, ag2, codex1, codex2]);
  await turn();
  assert.equal(scheduler.active, 0);
});

test("an explicit backend lane retains the default 30 second queue deadline", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  const scheduler = new Scheduler(2, 4, { backendLimits: { backend: 1 } });
  const release = barrier(),
    started = barrier();
  const running = scheduler.run("backend", signal(), async () => {
    started.resolve();
    await release.promise;
  });
  await started.promise;
  const waitingSignal = new AbortController();
  const waits: SchedulerWaitStats[] = [];
  let calls = 0;
  const waiting = scheduler.run(
    "backend",
    waitingSignal.signal,
    async () => {
      calls++;
    },
    { onWait: (stats) => waits.push(stats) },
  );
  const rejected = assert.rejects(waiting, (error: any) => {
    assert.equal(error.code, "queue_timeout");
    assert.deepEqual(error.diagnostics, {
      queue_ms: 30000,
      backend_active: 1,
      backend_limit: 1,
      total_active: 1,
      total_limit: 2,
      queue_length: 0,
      queue_timeout_ms: 30000,
      workload_code: 0,
      background_active: 0,
      background_limit: 1,
    });
    return true;
  });
  t.mock.timers.tick(29999);
  assert.equal(scheduler.queue.length, 1);
  assert.equal(calls, 0);
  t.mock.timers.tick(1);
  await rejected;
  assert.equal(waits.at(-1)!.queue_ms, 30000);
  assert.equal(getEventListeners(waitingSignal.signal, "abort").length, 0);
  release.resolve();
  await running;
  await turn();
  assert.equal(calls, 0);
  assert.equal(scheduler.active, 0);
});

test("a configured queue deadline reports exact wait without dispatching or leaking listeners", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  const scheduler = new Scheduler(1, 4, { queueTimeoutMs: 120000 });
  const release = barrier(),
    started = barrier();
  const running = scheduler.run("backend", signal(), async () => {
    started.resolve();
    await release.promise;
  });
  await started.promise;
  const controller = new AbortController();
  let calls = 0;
  const waiting = scheduler.run("backend", controller.signal, async () => {
    calls++;
  });
  const rejected = assert.rejects(waiting, (error: any) => {
    assert.equal(error.code, "queue_timeout");
    assert.equal(error.diagnostics.queue_ms, 120000);
    assert.equal(error.diagnostics.queue_timeout_ms, 120000);
    return true;
  });
  t.mock.timers.tick(119999);
  assert.equal(scheduler.queue.length, 1);
  t.mock.timers.tick(1);
  await rejected;
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  controller.abort();
  release.resolve();
  await running;
  await turn();
  assert.equal(calls, 0);
  assert.equal(scheduler.queue.length, 0);
});

test("queued cancellation removes its timer and listener and never dispatches", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  const scheduler = new Scheduler(1, 4);
  const release = barrier(),
    started = barrier();
  const running = scheduler.run("backend", signal(), async () => {
    started.resolve();
    await release.promise;
  });
  await started.promise;
  const controller = new AbortController();
  const waits: SchedulerWaitStats[] = [];
  let calls = 0;
  const waiting = scheduler.run(
    "backend",
    controller.signal,
    async () => {
      calls++;
    },
    { onWait: (stats) => waits.push(stats) },
  );
  const rejected = assert.rejects(waiting, { name: "AbortError" });
  t.mock.timers.tick(125);
  controller.abort();
  await rejected;
  assert.equal(waits.at(-1)!.queue_ms, 125);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  assert.equal(scheduler.queue.length, 0);
  t.mock.timers.tick(30000);
  assert.equal(waits.length, 2);
  release.resolve();
  await running;
  await turn();
  assert.equal(calls, 0);
});

test("dispatch removes its listener and abort before the work microtask still prevents work", async () => {
  const scheduler = new Scheduler(1, 4);
  const controller = new AbortController();
  let calls = 0;
  const running = scheduler.run("backend", controller.signal, async () => {
    calls++;
  });
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  const rejected = assert.rejects(running, { name: "AbortError" });
  controller.abort();
  await rejected;
  await turn();
  assert.equal(calls, 0);
  assert.equal(scheduler.active, 0);
});

test("cancellation never releases a running slot before its adapter settles", async () => {
  const scheduler = new Scheduler(1, 4);
  const controller = new AbortController();
  const release = barrier(),
    started = barrier(),
    nextStarted = barrier();
  const running = scheduler.run("backend", controller.signal, async () => {
    started.resolve();
    await release.promise;
  });
  await started.promise;
  const waiting = scheduler.run("backend", signal(), async () => {
    nextStarted.resolve();
  });
  controller.abort();
  await turn();
  assert.equal(scheduler.active, 1);
  assert.equal(scheduler.queue.length, 1);
  release.resolve();
  await nextStarted.promise;
  await Promise.all([running, waiting]);
  await turn();
  assert.equal(scheduler.active, 0);
});

test("backend capacity clamps to the global bound and diagnostic callbacks cannot leak slots", async () => {
  const scheduler = new Scheduler(1, 4, { backendLimits: { backend: 2 } });
  const dispatched: SchedulerWaitStats[] = [];
  await scheduler.run("backend", signal(), async () => {}, {
    onWait: () => {
      throw new Error("diagnostics failure");
    },
    onDispatch: (stats) => {
      dispatched.push(stats);
      throw new Error("diagnostics failure");
    },
  });
  await turn();
  assert.equal(dispatched[0].backend_limit, 1);
  assert.equal(scheduler.active, 0);
});

test("a full queue rejects without adding a listener or dispatching rejected work", async () => {
  const scheduler = new Scheduler(1, 1);
  const release = barrier(),
    started = barrier();
  const running = scheduler.run("backend", signal(), async () => {
    started.resolve();
    await release.promise;
  });
  await started.promise;
  const waiting = scheduler.run("backend", signal(), async () => {});
  const controller = new AbortController();
  const waits: SchedulerWaitStats[] = [];
  let calls = 0;
  assert.throws(
    () =>
      scheduler.run(
        "backend",
        controller.signal,
        async () => {
          calls++;
        },
        { onWait: (stats) => waits.push(stats) },
      ),
    { code: "queue_full" },
  );
  assert.equal(waits[0].queue_length, 1);
  assert.equal(waits[0].total_active, 1);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  release.resolve();
  await Promise.all([running, waiting]);
  await turn();
  assert.equal(calls, 0);
  assert.equal(scheduler.active, 0);
});

test("invalid scheduler bounds fail before timers or work are created", () => {
  assert.throws(() => new Scheduler(0), RangeError);
  assert.throws(() => new Scheduler(2, -1), RangeError);
  for (const value of [0, -1, NaN, Infinity, 2147483648])
    assert.throws(
      () => new Scheduler(2, 4, { queueTimeoutMs: value }),
      RangeError,
    );
  for (const value of [0, -1, 1.5, NaN, Infinity])
    assert.throws(
      () => new Scheduler(2, 4, { backendLimits: { backend: value } }),
      RangeError,
    );
});

test("a single backend shares the full global pool above two without an implicit lane cap", async () => {
  const scheduler = new Scheduler(5, 8);
  const release = barrier();
  const jobs = Array.from({ length: 5 }, () =>
    scheduler.run("codex-client", signal(), async () => release.promise),
  );
  await turn();
  assert.equal(scheduler.active, 5);
  assert.equal(scheduler.perBackend.get("codex-client"), 5);
  assert.equal(scheduler.queue.length, 0);
  release.resolve();
  await Promise.all(jobs);
  assert.equal(scheduler.active, 0);
});

test("queue limit zero permits free direct dispatch and rejects only work that must wait", async () => {
  const scheduler = new Scheduler(2, 0);
  const release = barrier();
  const first = scheduler.run(
    "codex-client",
    signal(),
    async () => release.promise,
  );
  const second = scheduler.run(
    "codex-client",
    signal(),
    async () => release.promise,
  );
  assert.equal(scheduler.active, 2);
  assert.equal(scheduler.queue.length, 0);
  assert.throws(() => scheduler.run("codex-client", signal(), async () => {}), {
    code: "queue_full",
  });
  release.resolve();
  await Promise.all([first, second]);
});

test("queued owners rotate and each owner's tasks rotate while retaining task FIFO", async () => {
  const scheduler = new Scheduler(1, 20);
  const release = barrier();
  const blocker = scheduler.run(
    "codex-client",
    signal(),
    async () => release.promise,
  );
  const order: string[] = [];
  const enqueue = (owner: string, task: string, name: string) =>
    scheduler.run(
      "codex-client",
      signal(),
      async () => {
        order.push(name);
      },
      { owner, task },
    );
  const jobs = [
    enqueue("owner-a", "task-one", "a1"),
    enqueue("owner-a", "task-one", "a2"),
    enqueue("owner-a", "task-one", "a3"),
    enqueue("owner-a", "task-two", "a-other"),
    enqueue("owner-b", "task-one", "b1"),
    enqueue("owner-b", "task-one", "b2"),
    enqueue("owner-c", "task-one", "c1"),
  ];
  release.resolve();
  await Promise.all([blocker, ...jobs]);
  assert.deepEqual(order, ["a1", "b1", "c1", "a-other", "b2", "a2", "a3"]);
});

test("a task's earlier blocked backend request keeps FIFO without blocking another task", async () => {
  const scheduler = new Scheduler(3, 8, { backendLimits: { antigravity: 1 } });
  const release = barrier();
  const blocker = scheduler.run(
    "antigravity",
    signal(),
    async () => release.promise,
  );
  const order: string[] = [];
  const earlier = scheduler.run(
    "antigravity",
    signal(),
    async () => {
      order.push("earlier");
    },
    { owner: "a", task: "same" },
  );
  const later = scheduler.run(
    "codex",
    signal(),
    async () => {
      order.push("later");
    },
    { owner: "a", task: "same" },
  );
  const independent = scheduler.run(
    "codex",
    signal(),
    async () => {
      order.push("independent");
    },
    { owner: "a", task: "other" },
  );
  await independent;
  assert.deepEqual(order, ["independent"]);
  release.resolve();
  await Promise.all([blocker, earlier, later]);
  assert.deepEqual(order, ["independent", "earlier", "later"]);
});

test("background work reserves an executor and one queue slot for interactive admission", async () => {
  const scheduler = new Scheduler(4, 3);
  const release = barrier();
  const jobs = Array.from({ length: 3 }, (_, index) =>
    scheduler.run("codex", signal(), async () => release.promise, {
      workload: "background",
      owner: "background-owner",
      task: `task-${index}`,
    }),
  );
  await turn();
  const queued = Array.from({ length: 2 }, (_, index) =>
    scheduler.run("codex", signal(), async () => {}, {
      workload: "background",
      owner: "queued-owner",
      task: `queued-${index}`,
    }),
  );
  assert.throws(
    () =>
      scheduler.run("codex", signal(), async () => {}, {
        workload: "background",
      }),
    { code: "queue_full" },
  );
  const interactiveRelease = barrier();
  const foreground = scheduler.run(
    "codex",
    signal(),
    async () => interactiveRelease.promise,
    { owner: "foreground", task: "main" },
  );
  const foregroundQueued = scheduler.run("codex", signal(), async () => {}, {
    owner: "second-foreground",
    task: "main",
  });
  assert.deepEqual(scheduler.snapshot(), {
    total_active: 4,
    total_limit: 4,
    concurrency_mode: "bounded",
    queue_length: 3,
    queue_limit: 3,
    interactive_active: 1,
    interactive_queued: 1,
    background_active: 3,
    background_queued: 2,
    background_limit: 3,
    background_queue_limit: 2,
    queue_timeout_ms: 30000,
    quarantined_executors: 0,
  });
  interactiveRelease.resolve();
  await foregroundQueued;
  release.resolve();
  await Promise.all([...jobs, ...queued, foreground]);
});

test("interactive work has first turn and background admission is bounded after eight foreground turns", async () => {
  const scheduler = new Scheduler(2, 20);
  const parkedRelease = barrier(),
    dispatchRelease = barrier();
  const parked = scheduler.run(
    "codex",
    signal(),
    async () => parkedRelease.promise,
  );
  const blocker = scheduler.run(
    "codex",
    signal(),
    async () => dispatchRelease.promise,
  );
  const order: string[] = [];
  const background = scheduler.run(
    "codex",
    signal(),
    async () => {
      order.push("background");
    },
    { workload: "background", owner: "bg", task: "bg" },
  );
  const foreground = Array.from({ length: 10 }, (_, index) =>
    scheduler.run(
      "codex",
      signal(),
      async () => {
        order.push(`interactive-${index}`);
      },
      { owner: "fg", task: "fg" },
    ),
  );
  dispatchRelease.resolve();
  await Promise.all([blocker, background, ...foreground]);
  assert.deepEqual(order, [
    ...Array.from({ length: 8 }, (_, index) => `interactive-${index}`),
    "background",
    "interactive-8",
    "interactive-9",
  ]);
  parkedRelease.resolve();
  await parked;
});

test("at global limit one queued foreground stays ahead of background", async () => {
  const scheduler = new Scheduler(1, 4);
  const release = barrier();
  const blocker = scheduler.run("codex", signal(), async () => release.promise);
  const order: string[] = [];
  const background = scheduler.run(
    "codex",
    signal(),
    async () => {
      order.push("background");
    },
    { workload: "background" },
  );
  const foreground = scheduler.run("codex", signal(), async () => {
    order.push("interactive");
  });
  release.resolve();
  await Promise.all([blocker, foreground, background]);
  assert.deepEqual(order, ["interactive", "background"]);
  assert.equal(scheduler.backgroundLimit, 1);
});

test("background queue reservation also applies at queue limits zero and one", async () => {
  for (const queueLimit of [0, 1]) {
    const scheduler = new Scheduler(2, queueLimit);
    const release = barrier();
    const running = scheduler.run(
      "codex",
      signal(),
      async () => release.promise,
      { workload: "background" },
    );
    assert.throws(
      () =>
        scheduler.run("codex", signal(), async () => {}, {
          workload: "background",
        }),
      { code: "queue_full" },
    );
    const foreground = scheduler.run("codex", signal(), async () => {});
    await foreground;
    release.resolve();
    await running;
  }
});

test("background abort cleans its queue listener and leaves foreground reservation intact", async () => {
  const scheduler = new Scheduler(2, 3);
  const release = barrier();
  const running = scheduler.run(
    "codex",
    signal(),
    async () => release.promise,
    { workload: "background" },
  );
  const controller = new AbortController();
  let calls = 0;
  const waiting = scheduler.run(
    "codex",
    controller.signal,
    async () => {
      calls++;
    },
    { workload: "background", owner: "private-owner", task: "private-task" },
  );
  const rejected = assert.rejects(waiting, { name: "AbortError" });
  controller.abort();
  await rejected;
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  assert.equal(scheduler.snapshot().background_queued, 0);
  assert.equal(JSON.stringify(scheduler.snapshot()).includes("private"), false);
  await scheduler.run("codex", signal(), async () => {});
  release.resolve();
  await running;
  assert.equal(calls, 0);
});

test("uncertain executor cleanup rejects immediately but retains its lease until confirmed exit", async () => {
  const scheduler = new Scheduler(2, 4);
  const cleanup = barrier();
  const failure = Object.assign(new Error("cleanup uncertain"), {
    code: "codex_cleanup_failed",
    cleanupPending: cleanup.promise,
  });
  const failed = scheduler.run(
    "codex",
    signal(),
    async () => {
      throw failure;
    },
    { workload: "background" },
  );
  await assert.rejects(failed, (error) => error === failure);
  assert.equal(scheduler.active, 1);
  assert.equal(scheduler.perBackend.get("codex"), 1);
  assert.equal(scheduler.snapshot().quarantined_executors, 1);
  let backgroundCalls = 0;
  const waiting = scheduler.run(
    "codex",
    signal(),
    async () => {
      backgroundCalls++;
    },
    { workload: "background" },
  );
  await scheduler.run("codex", signal(), async () => {});
  assert.equal(backgroundCalls, 0);
  assert.equal(scheduler.snapshot().background_active, 1);
  cleanup.resolve();
  await waiting;
  assert.equal(scheduler.snapshot().quarantined_executors, 0);
  assert.equal(scheduler.active, 0);
});

test("missing or rejected cleanup confirmation keeps an uncertain lease quarantined", async () => {
  for (const rejectConfirmation of [false, true]) {
    const confirmation = rejectConfirmation
      ? Promise.reject(new Error("still uncertain"))
      : undefined;
    // Attach a handler before scheduling the adapter so the rejected fixture
    // cannot become an unrelated unhandled rejection.
    confirmation?.catch(() => {});
    const scheduler = new Scheduler(1, 0);
    const failed = scheduler.run("codex", signal(), async () => {
      throw Object.assign(new Error("cleanup uncertain"), {
        code: "codex_cleanup_failed",
        cleanupPending: confirmation,
      });
    });
    await assert.rejects(failed, { code: "codex_cleanup_failed" });
    await turn();
    assert.equal(scheduler.active, 1);
    assert.equal(scheduler.snapshot().quarantined_executors, 1);
    assert.throws(() => scheduler.run("codex", signal(), async () => {}), {
      code: "queue_full",
    });
  }
});

test("same-task interactive admission bypasses its older background waiter", async () => {
  const scheduler = new Scheduler(2, 4);
  const release = barrier();
  const metadata = { owner: "shared-owner", task: "shared-task" };
  const running = scheduler.run(
    "codex",
    signal(),
    async () => release.promise,
    { ...metadata, workload: "background" },
  );
  const order: string[] = [];
  const waiting = scheduler.run(
    "codex",
    signal(),
    async () => {
      order.push("background");
    },
    { ...metadata, workload: "background" },
  );
  const foreground = scheduler.run(
    "codex",
    signal(),
    async () => {
      order.push("interactive");
    },
    metadata,
  );
  await foreground;
  assert.deepEqual(order, ["interactive"]);
  assert.equal(scheduler.snapshot().background_queued, 1);
  release.resolve();
  await Promise.all([running, waiting]);
  assert.deepEqual(order, ["interactive", "background"]);
});

test("the starvation quota never bypasses the background cap or its reserved foreground slot", async () => {
  const scheduler = new Scheduler(3, 20);
  const backgroundRelease = barrier(),
    foregroundRelease = barrier();
  const backgrounds = Array.from({ length: 2 }, () =>
    scheduler.run("codex", signal(), async () => backgroundRelease.promise, {
      workload: "background",
    }),
  );
  const blocker = scheduler.run(
    "codex",
    signal(),
    async () => foregroundRelease.promise,
  );
  let backgroundCalls = 0;
  const waiting = scheduler.run(
    "codex",
    signal(),
    async () => {
      backgroundCalls++;
    },
    { workload: "background" },
  );
  const foreground = Array.from({ length: 10 }, () =>
    scheduler.run("codex", signal(), async () => {}),
  );
  foregroundRelease.resolve();
  await Promise.all([blocker, ...foreground]);
  assert.equal(backgroundCalls, 0);
  assert.equal(scheduler.snapshot().background_active, 2);
  assert.equal(scheduler.snapshot().background_queued, 1);
  backgroundRelease.resolve();
  await Promise.all([...backgrounds, waiting]);
  assert.equal(backgroundCalls, 1);
});

test("direct dispatch reserves its permit before invoking reentrant diagnostics", async () => {
  const scheduler = new Scheduler(1, 0);
  let calls = 0;
  await scheduler.run(
    "codex",
    signal(),
    async () => {
      calls++;
    },
    {
      onWait: () => {
        assert.equal(scheduler.active, 1);
        assert.throws(
          () =>
            scheduler.run("codex", signal(), async () => {
              calls++;
            }),
          { code: "queue_full" },
        );
      },
    },
  );
  assert.equal(calls, 1);
  assert.equal(scheduler.active, 0);
});
