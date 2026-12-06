import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

import {
  TraeSharedServer,
  TraeRpc,
  traeCatalog,
} from "../../packages/backend-adapters/trae-client.ts";
import { TraeAdapter } from "../../packages/backend-adapters/trae.ts";
export function traeFixture(
  answer: (prompt: string, index: number) => string = (_p, n) => "answer-" + n,
) {
  const child: any = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = null;
  child.signalCode = null;
  child.kill = () => {
    child.signalCode = "SIGTERM";
    queueMicrotask(() => child.emit("exit", null, "SIGTERM"));
    return true;
  };
  const requests: any[] = [];
  let threads = 0,
    turns = 0;
  const counts = new Map<string, number>();
  let native = false,
    missingLast = false;
  let launch: any;
  const emit = (method: string, params: any) =>
    child.stdout.write(JSON.stringify({ method, params }) + "\n");
  child.stdin.on("data", (b: Buffer) => {
    const m = JSON.parse(String(b));
    requests.push(m);
    if (!m.id) return;
    let result: any = {};
    if (m.method === "thread/start")
      result = { thread: { id: "thread-" + ++threads }, model: m.params.model };
    queueMicrotask(() => {
      child.stdout.write(JSON.stringify({ id: m.id, result }) + "\n");
      if (m.method !== "turn/start") return;
      const threadId = m.params.threadId;
      const count = (counts.get(threadId) ?? 0) + 1;
      counts.set(threadId, count);
      turns++;
      const turnId = "turn-" + turns;
      emit("turn/started", { threadId, turn: { id: turnId } });
      if (native) {
        emit("item/started", { threadId, item: { type: "unknownNativeTool" } });
        return;
      }
      const text = answer(m.params.input[0].text, turns);
      emit("item/agentMessage/delta", { threadId, delta: text });
      const last = {
        inputTokens: 1000 + count * 100,
        outputTokens: 20,
        cachedInputTokens: count > 1 ? 900 : 0,
        cacheCreationInputTokens: count === 1 ? 300 : 0,
        reasoningOutputTokens: 5,
      };
      emit("thread/tokenUsage/updated", {
        threadId,
        turnId,
        tokenUsage: {
          total:
            count === 1
              ? last
              : { inputTokens: 2300, outputTokens: 40, cachedInputTokens: 900 },
          ...(missingLast ? {} : { last }),
        },
      });
      emit("turn/completed", { threadId, turn: { status: "completed" } });
    });
  });
  const host = new TraeSharedServer({
    factory: () =>
      new TraeRpc("owned-fixture", ((
        file: string,
        args: string[],
        opts: any,
      ) => {
        launch = { file, args, env: opts.env };
        return child;
      }) as any),
  });
  const models = traeCatalog([
    {
      model: "fixture",
      displayName: "Fixture",
      modelProviderId: "trae",
      contextWindow: 300000,
      maxContextWindow: 1000000,
      inputModalities: ["text", "image"],
    },
  ]);
  const adapter = new TraeAdapter(host, {
    models: async () => models,
    modelLimits: (id) => models.find((m) => m.id === id)?.limits ?? null,
  });
  return {
    adapter,
    host,
    requests,
    models,
    get launch() {
      return launch;
    },
    setNative(v: boolean) {
      native = v;
    },
    setMissingLast(v: boolean) {
      missingLast = v;
    },
    get threads() {
      return threads;
    },
    get turns() {
      return turns;
    },
  };
}
