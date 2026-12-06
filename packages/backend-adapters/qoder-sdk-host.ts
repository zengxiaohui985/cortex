import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { fileURLToPath } from "node:url";
import { JsonLineReader } from "./ndjson.ts";
import { BackendError } from "./error.ts";
import { resourceLimits } from "../core/resource-limits.ts";
import type { QoderInstallation } from "./qoder-sdk.ts";
const unavailable = () =>
  new BackendError(
    "qoder_unavailable",
    "Qoder 官方 SDK 连接已中断。",
    "qoder_connection_failed",
  );
export class QoderSdkHost {
  private child: ChildProcessWithoutNullStreams;
  private nextId = 0;
  private pending = new Map<
    number,
    {
      resolve: (v: any) => void;
      reject: (e: any) => void;
      timer: NodeJS.Timeout;
    }
  >();
  private closed = false;
  private ending = false;
  private closePromise: Promise<void>;
  private stopped?: Promise<void>;
  onEvent: (message: any) => void = () => {};
  onFailure: (error: BackendError) => void = () => {};
  constructor(
    installation: QoderInstallation,
    spawnProcess: typeof spawn = spawn,
  ) {
    const env = {
      ...process.env,
      ELECTRON_RUN_AS_NODE: "1",
      QODER_EXPOSE_TOKEN_USAGE: "1",
      GATEWAY_UPSTREAM_LIMIT_MIB: String(
        resourceLimits.upstreamBytes / 1048576,
      ),
    };
    this.child = spawnProcess(
      installation.electron,
      [
        fileURLToPath(new URL("./qoder-sdk-helper.mjs", import.meta.url)),
        installation.sdk,
        installation.worker,
      ],
      { env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
    ) as ChildProcessWithoutNullStreams;
    const reader = new JsonLineReader();
    this.child.stdout.on("data", (chunk) => {
      try {
        reader.push(chunk, (line) => {
          const message = JSON.parse(line);
          if (message.event) {
            this.onEvent(message.event);
            return;
          }
          if (message.failure) {
            this.fail(this.remoteError(message.failure));
            void this.stop();
            return false;
          }
          const request = this.pending.get(message.id);
          if (!request) return;
          clearTimeout(request.timer);
          this.pending.delete(message.id);
          if (message.error) request.reject(this.remoteError(message.error));
          else request.resolve(message.result);
        });
      } catch {
        this.fail(unavailable());
        void this.stop();
      }
    });
    this.child.stderr.resume();
    this.child.stdin.on("error", () => this.fail(unavailable()));
    this.child.on("error", () => this.fail(unavailable()));
    this.closePromise = new Promise((resolve) =>
      this.child.once("close", () => {
        this.closed = true;
        this.fail(unavailable());
        resolve();
      }),
    );
  }
  private remoteError(value: any) {
    return value?.code === "qoder_login_required"
      ? new BackendError(
          "qoder_login_required",
          "Qoder 运行时尚未登录，请使用官方客户端随附 Worker 的 login 命令。",
          "login_required",
        )
      : unavailable();
  }
  private fail(error: BackendError) {
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    this.pending.clear();
    if (!this.ending) this.onFailure(error);
  }
  request(method: string, params: any = {}, timeoutMs = 15000): Promise<any> {
    if (this.closed || (this.ending && method !== "shutdown"))
      return Promise.reject(unavailable());
    const id = ++this.nextId,
      wire = JSON.stringify({ id, method, params }) + "\n";
    if (Buffer.byteLength(wire) > resourceLimits.upstreamBytes)
      return Promise.reject(
        new BackendError(
          "upstream_too_large",
          "Qoder 请求超过本机传输保护上限。",
        ),
      );
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(unavailable());
        void this.stop();
      }, timeoutMs);
      timer.unref();
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(wire, (error) => {
        if (error) this.fail(unavailable());
      });
    });
  }
  stop(): Promise<void> {
    this.stopped ??= (async () => {
      this.ending = true;
      if (this.closed) return;
      const force = setTimeout(() => this.child.kill("SIGKILL"), 5000);
      force.unref();
      try {
        await this.request("shutdown", {}, 3000).catch(() =>
          this.child.kill("SIGTERM"),
        );
        await this.closePromise;
      } finally {
        clearTimeout(force);
      }
    })();
    return this.stopped;
  }
}
