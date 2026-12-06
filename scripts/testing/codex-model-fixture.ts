import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import {
  CodexRpc,
  CodexAdapter,
} from "../../packages/backend-adapters/codex.ts";
/** Synthetic model, real CodexAdapter + CodexRpc framing. Never launches Codex. */
export function fixtureCodexAdapter(content: string, usage: any) {
  return new CodexAdapter(() => {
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
    const emit = (value: any) => {
      const bytes = Buffer.from(JSON.stringify(value) + "\n");
      for (let n = 0; n < bytes.length; n += 65537)
        child.stdout.write(bytes.subarray(n, n + 65537));
    };
    child.stdin.on("data", (raw: Buffer) => {
      const m = JSON.parse(raw.toString());
      if (m.id === undefined) return;
      const result =
        m.method === "thread/start"
          ? {
              thread: { id: "owned" },
              model: m.params.model,
              reasoningEffort: m.params.config?.model_reasoning_effort,
            }
          : {};
      queueMicrotask(() => {
        emit({ id: m.id, result });
        if (m.method !== "turn/start") return;
        const params = {
          threadId: "owned",
          item: {
            id: "user-owned",
            type: "userMessage",
            content: m.params.input,
          },
        };
        emit({ method: "item/started", params });
        emit({ method: "item/completed", params });
        emit({
          method: "item/reasoning/summaryTextDelta",
          params: {
            threadId: "owned",
            itemId: "summary-owned",
            summaryIndex: 0,
            delta: "Verify the next owned fixture file.",
          },
        });
        emit({
          method: "thread/tokenUsage/updated",
          params: {
            threadId: "owned",
            tokenUsage: { modelContextWindow: 512000, total: usage },
          },
        });
        emit({
          method: "item/agentMessage/delta",
          params: { threadId: "owned", delta: content },
        });
        emit({
          method: "item/completed",
          params: {
            threadId: "owned",
            item: { id: "answer-owned", type: "agentMessage", text: content },
          },
        });
        emit({
          method: "turn/completed",
          params: { threadId: "owned", turn: { status: "completed" } },
        });
      });
    });
    return new CodexRpc((() => child) as any);
  });
}
