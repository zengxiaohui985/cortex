import { randomUUID } from "node:crypto";
import { CodexAdapter, CodexSharedServer } from "./codex.ts";
import { sharedTraeServer, traeClient } from "./trae-client.ts";
import { normalizeUsage } from "../core/usage.ts";
import { BackendError } from "./error.ts";
import { resolveEffortForModel } from "../core/routing-pool.ts";
/** Trae exposes the same versioned app-server wire contract; its runtime/login/catalog stay separate. */
export class TraeAdapter {
  readonly id = "trae-client";
  readonly supportsImages = true;
  readonly supportsReasoningSummary = true;
  private delegate: CodexAdapter;
  private host: CodexSharedServer;
  private catalog: Pick<typeof traeClient, "models" | "modelLimits">;
  constructor(
    host: CodexSharedServer = sharedTraeServer,
    catalog: Pick<typeof traeClient, "models" | "modelLimits"> = traeClient,
  ) {
    this.host = host;
    this.catalog = catalog;
    this.delegate = new CodexAdapter(undefined, {
      server: host,
      reuseThreads: true,
    });
  }
  modelLimits(model: string) {
    return this.catalog.modelLimits(model);
  }
  async dispose() {
    await this.host.dispose();
  }
  async complete(
    model: string,
    messages: any[],
    signal?: AbortSignal,
    options: any = {},
  ) {
    if (options.media?.length)
      throw new BackendError(
        "unsupported_media",
        "Trae 暂不支持音频、视频或 PDF 二进制附件。",
      );
    const selected = (await this.catalog.models()).find((m) => m.id === model);
    if (!selected)
      throw new BackendError(
        "model_unavailable",
        "所选模型不在 Trae 当前官方账号目录中。",
      );
    let effectiveEffort = options.effort;
    if (effectiveEffort !== undefined) {
      const supported = (selected.reasoningEfforts ?? []).map(
        (e: any) => e?.reasoningEffort ?? e,
      );
      if (options.adaptEffort) {
        effectiveEffort = resolveEffortForModel(effectiveEffort, supported);
      } else if (!supported.length || !supported.includes(effectiveEffort)) {
        throw new BackendError(
          "unsupported_parameter",
          "当前 Trae 模型不支持所选思考强度。",
        );
      }
    }
    if (options.images?.length && !selected.inputModalities.includes("image"))
      throw new BackendError(
        "unsupported_image",
        "当前 Trae 模型未声明图片输入。",
      );
    const convert = (u: any) => (u ? normalizeUsage(u, "trae-client") : null);
    try {
      const r = await this.delegate.complete(model, messages, signal, {
        ...options,
        effort: effectiveEffort,
        execution: {
          ...options.execution,
          taskId: options.execution?.sessionId
            ? options.execution.sessionId +
              ":" +
              (options.execution.kind ?? "normal")
            : (options.execution?.taskId ?? randomUUID()),
        },
        onUsage: (u: any) => options.onUsage?.(convert(u)),
      });
      return { ...r, usage: convert(r.usage) };
    } catch (e) {
      if (e instanceof BackendError) {
        const mapped = new BackendError(
          e.code.replace(/^codex_/, "trae_"),
          e.message.replaceAll("Codex", "Trae"),
          e.reason?.replace(/^codex_/, "trae_"),
          {
            completionKnown: e.completionKnown,
            retryable: e.retryable,
            diagnostics: e.diagnostics,
          },
        );
        mapped.cleanupPending = e.cleanupPending;
        throw mapped;
      }
      throw e;
    }
  }
}
