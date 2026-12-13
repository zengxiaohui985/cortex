import { locateClients, type LocateOptions } from "../core/locator.ts";
import { resolveCliSpawn } from "../core/platform.ts";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { stat, realpath } from "node:fs/promises";
import { CodexRpc, CodexSharedServer } from "./codex.ts";
import { BackendError } from "./error.ts";
import { SwrCache } from "../core/swr-cache.ts";
const exec = promisify(execFile);
export function traeBinary(options: LocateOptions = {}) {
  const found = locateClients({}, options).find((c) => c.id === "trae-client");
  if (!found?.found || !found.path)
    throw new BackendError(
      "client_not_found",
      "未检测到 TRAE CLI，请自行安装官方 CLI 并登录，然后重新扫描；Cortex 不会自动安装。",
    );
  return found.path;
}
export const traeArgs = [
  "app-server",
  "--stdio",
  ...[
    "hooks",
    "plugins",
    "memories",
    "shell_tool",
    "unified_exec",
    "browser_use",
    "computer_use",
    "code_mode_host",
    "shell_snapshot",
    "image_generation",
    "multi_agent",
    "multi_agent_v2",
    "workspace_dependencies",
    "skill_search",
    "apps",
    "view_image",
  ].flatMap((f) => ["-c", `features.${f}=false`]),
  "-c",
  "features.skip_host_skill_discovery=true",
  "-c",
  "mcp_servers={}",
  "-c",
  "plugins={}",
  "-c",
  'web_search="disabled"',
];
export function extractTraeUserPreview(promptText: string): string {
  if (typeof promptText !== "string" || !promptText) return "";
  let latest = "";
  for (const line of promptText.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{") || !trimmed.includes('"role":"user"'))
      continue;
    try {
      const obj = JSON.parse(trimmed);
      if (obj?.role !== "user" || typeof obj.content !== "string") continue;
      const cleaned = obj.content
        .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, "")
        .replace(/\[Attached [^\]]+\]/g, "")
        .trim();
      const firstLine = cleaned
        .split(/\r?\n/)
        .map((s: string) => s.trim())
        .find((s: string) => s.length > 0);
      if (firstLine) {
        latest = firstLine.replace(/\s+/g, " ").slice(0, 60);
      }
    } catch {
      /* ignore non-JSON lines */
    }
  }
  return latest;
}
export class TraeRpc extends CodexRpc {
  constructor(binary = traeBinary(), spawnProcess: typeof spawn = spawn) {
    super(((file, args, options) => {
      const env = { ...options?.env };
      for (const k of Object.keys(env))
        if (
          /^(?:OPENAI_|ANTHROPIC_|GEMINI_|GOOGLE_|CODEX_|GATEWAY_|CORTEX_)/.test(
            k,
          )
        )
          delete env[k];
      const target = resolveCliSpawn(binary, traeArgs, { env });
      return spawnProcess(target.command, target.args, {
        ...options,
        env,
        windowsHide: true,
      });
    }) as typeof spawn);
    let listener: (m: any) => void = () => {};
    Object.defineProperty(this, "onEvent", {
      configurable: true,
      get: () => (message: any) => {
        const p = message.params ?? {};
        if (
          message.method === "turn/started" &&
          typeof p.turn?.id === "string"
        ) {
          this.activeTurns.set(p.threadId, p.turn.id);
          this.hasSummaryDelta.delete(p.threadId);
        }
        if (message.method === "gateway/disconnected") {
          this.activeTurns.clear();
          this.hasSummaryDelta.clear();
        }
        if (message.method === "item/reasoning/summaryTextDelta") {
          this.hasSummaryDelta.add(p.threadId);
        }
        if (
          message.method === "item/reasoning/textDelta" &&
          !this.hasSummaryDelta.has(p.threadId) &&
          typeof p.itemId === "string" &&
          Number.isInteger(p.contentIndex) &&
          typeof p.delta === "string"
        ) {
          message = {
            ...message,
            method: "item/reasoning/summaryTextDelta",
            params: { ...p, summaryIndex: p.contentIndex },
          };
        }
        if (
          message.method === "item/completed" &&
          p.item?.type === "reasoning" &&
          !this.hasSummaryDelta.has(p.threadId) &&
          (!Array.isArray(p.item.summary) || p.item.summary.length === 0) &&
          Array.isArray(p.item.content) &&
          p.item.content.length > 0 &&
          p.item.content.every((s: unknown) => typeof s === "string")
        ) {
          message = {
            ...message,
            params: {
              ...p,
              item: { ...p.item, summary: p.item.content },
            },
          };
        }
        if (message.method === "thread/tokenUsage/updated") {
          if (!p.turnId || p.turnId !== this.activeTurns.get(p.threadId))
            return;
          const last = p.tokenUsage?.last;
          const bucket = last
            ? {
                ...last,
                ...(last.cacheCreationInputTokens !== undefined
                  ? { cacheWriteInputTokens: last.cacheCreationInputTokens }
                  : {}),
              }
            : undefined;
          message = {
            ...message,
            params: {
              ...p,
              tokenUsage: { ...p.tokenUsage, last: bucket, total: bucket },
            },
          };
        }
        if (
          message.method === "item/started" &&
          p.item?.type &&
          ![
            "userMessage",
            "agentMessage",
            "reasoning",
            "contextCompaction",
          ].includes(p.item.type)
        ) {
          void this.request(
            "turn/interrupt",
            { threadId: p.threadId },
            3000,
          ).catch(() => {});
          message = {
            ...message,
            params: { ...p, item: { ...p.item, type: "dynamicToolCall" } },
          };
        }
        listener(message);
        if (message.method === "turn/completed") {
          this.activeTurns.delete(p.threadId);
          this.hasSummaryDelta.delete(p.threadId);
        }
      },
      set: (next: (m: any) => void) => {
        listener = next;
      },
    });
  }
  private activeTurns = new Map<string, string>();
  private hasSummaryDelta = new Set<string>();
  private threadPreviews = new Map<string, string>();
  override async initialize() {
    await this.request("initialize", {
      clientInfo: { name: "cortex", version: "0.6.0" },
      capabilities: { experimentalApi: true },
    });
    this.child.stdin.write(JSON.stringify({ method: "initialized" }) + "\n");
  }
  override request(
    method: string,
    params: any,
    timeoutMs = 30000,
  ): Promise<any> {
    if (method === "thread/start") {
      const {
        dynamicTools,
        environments,
        allowProviderModelFallback,
        ...rest
      } = params;
      params = {
        ...rest,
        config: {
          ...rest.config,
          __trae_session_disabled_tool_names: [
            "Bash",
            "Read",
            "Write",
            "Edit",
            "MultiEdit",
            "Glob",
            "Grep",
            "Task",
            "Agent",
            "WebFetch",
            "WebSearch",
            "NotebookEdit",
            "TodoWrite",
            "AskUserQuestion",
            "Skill",
            "ToolSearch",
            "exec_command",
            "write_stdin",
            "apply_patch",
            "view_image",
            "shell",
            "shell_command",
            "read_file",
            "list_dir",
            "grep_files",
            "spawn_agent",
          ].map((name) => ({ name, namespace: null })),
        },
        modelProvider: "trae",
        baseInstructions: String(params.baseInstructions ?? "").replaceAll(
          "Codex",
          "Trae",
        ),
      };
    }
    if (method === "turn/start" && params?.threadId) {
      const first = params.input?.[0];
      if (
        first?.type === "text" &&
        typeof first.text === "string" &&
        (first.text.startsWith("These are client-owned functions.") ||
          first.text.startsWith("Conversation messages as JSON lines."))
      ) {
        const extracted = extractTraeUserPreview(first.text);
        if (extracted) {
          this.threadPreviews.set(params.threadId, extracted);
          if (this.threadPreviews.size > 256) {
            const oldest = this.threadPreviews.keys().next().value;
            if (oldest) this.threadPreviews.delete(oldest);
          }
        }
        const preview = extracted || this.threadPreviews.get(params.threadId);
        if (preview) {
          const pad =
            preview.length < 24 ? "\u200B".repeat(24 - preview.length) : "";
          params = {
            ...params,
            input: [
              { ...first, text: preview + pad + "\n\n" + first.text },
              ...params.input.slice(1),
            ],
          };
        }
      }
    }
    if (method === "turn/interrupt") {
      const turnId = params.turnId ?? this.activeTurns.get(params.threadId);
      if (!turnId) return Promise.resolve({});
      params = { ...params, turnId };
    }
    return super.request(method, params, timeoutMs);
  }
}
/** Interrupt failed/aborted turns without terminating unrelated sessions on the shared process. */
export class TraeSharedServer extends CodexSharedServer {
  private rpc?: CodexRpc;
  private completed = new Set<string>();
  override async ensureClient() {
    const client = await super.ensureClient();
    this.rpc = client;
    return client;
  }
  override registerTurn(threadId: string, listener: (m: any) => void) {
    this.completed.delete(threadId);
    super.registerTurn(threadId, (m) => {
      if (m.method === "turn/completed") this.completed.add(threadId);
      listener(m);
    });
  }
  override unregisterTurn(threadId: string) {
    const done = this.completed.delete(threadId);
    super.unregisterTurn(threadId);
    if (!done && this.rpc && !this.rpc.closed)
      void this.rpc
        .request("turn/interrupt", { threadId }, 3000)
        .catch(() => {});
  }
  override async dispose() {
    this.completed.clear();
    await super.dispose();
    this.rpc = undefined;
  }
}
export const sharedTraeServer = new TraeSharedServer({
  factory: () => new TraeRpc(),
});
const positive = (v: any) => Number.isSafeInteger(v) && v > 0;
export function traeCatalog(rows: any[]) {
  return rows.flatMap((m) => {
    if (
      !m ||
      typeof m.model !== "string" ||
      !m.model ||
      m.modelProviderId !== "trae"
    )
      return [];
    const context = positive(m.contextWindow) ? m.contextWindow : null;
    return [
      {
        id: m.model,
        name: typeof m.displayName === "string" ? m.displayName : m.model,
        inputModalities: Array.isArray(m.inputModalities)
          ? m.inputModalities.filter((v: any) => ["text", "image"].includes(v))
          : ["text"],
        reasoningEfforts: Array.isArray(m.supportedReasoningEfforts)
          ? m.supportedReasoningEfforts.filter(
              (e: any) => typeof e?.reasoningEffort === "string",
            )
          : [],
        reasoning: true,
        source: "client_catalog",
        verification: "declared",
        ...(context
          ? {
              limits: {
                limit: { context, output: 0 },
                publishedContext: positive(m.maxContextWindow)
                  ? m.maxContextWindow
                  : context,
                publishedSource:
                  "https://docs.trae.cn/cli_agent-client-protocol",
                runtimeSource:
                  "Trae CLI model/list contextWindow; output limit not provided (OpenCode 0 means unspecified)",
                verifiedAt: new Date().toISOString().slice(0, 10),
              },
            }
          : {}),
      },
    ];
  });
}
export class TraeClient {
  private cache = new SwrCache<any[]>({
    freshTtlMs: 60_000,
    staleTtlMs: 15 * 60_000,
  });
  private host: CodexSharedServer;
  constructor(host: CodexSharedServer = sharedTraeServer) {
    this.host = host;
  }
  modelLimits(model: string) {
    return (this.cache.peek() ?? []).find((m) => m.id === model)?.limits ?? null;
  }
  async models(refresh = false): Promise<any[]> {
    return this.cache.get(
      async () => {
        await verifyTraeBinary();
        const client = await this.host.ensureClient();
        const r = await client.request("model/list", {
          limit: 100,
          includeHidden: true,
        });
        if (!Array.isArray(r.data) || r.nextCursor)
          throw new BackendError(
            "trae_catalog_unavailable",
            "Trae 模型目录格式已变化，请重新验证 CLI 版本。",
          );
        const catalog = traeCatalog(r.data);
        if (!catalog.length)
          throw new BackendError(
            "trae_catalog_unavailable",
            "Trae 未返回官方模型目录，请先登录。",
          );
        return catalog;
      },
      { force: refresh, canServeStale: (v) => v.length > 0 },
    );
  }
}
export async function verifyTraeBinary(selected = traeBinary()) {
  try {
    const bin = await realpath(selected);
    const s = await stat(bin);
    if (
      !s.isFile() ||
      (process.getuid && s.uid !== process.getuid() && s.uid !== 0)
    )
      throw Error();
    const target = resolveCliSpawn(bin, ["--version"]);
    const { stdout } = await exec(target.command, target.args, {
      windowsHide: true,
      timeout: 5000,
      maxBuffer: 8192,
    });
    const version = stdout
      .trim()
      .match(/^traecli\s+(\d+\.\d+\.\d+(?:[-+][^\s]+)?)(?:\s|$)/)?.[1];
    if (!version || !stdout.includes("installation: public")) throw Error();
    // CLI identity here; initialize + model/list validate the actual wire contract.
    return version;
  } catch {
    throw new BackendError(
      "trae_unavailable",
      "TRAE CLI 无法启动或程序标识无效，请检查路径和钥匙串授权；Cortex 不限制客户端版本，也不会自动安装或替换。",
    );
  }
}
export const traeClient = new TraeClient();
export const traeModels = (refresh = true) => traeClient.models(refresh);
export const inspectTrae = async (useShared = false) => {
  if (useShared) return { models: await traeClient.models() };
  const tempHost = new TraeSharedServer({ factory: () => new TraeRpc() });
  const tempClient = new TraeClient(tempHost);
  try {
    return { models: await tempClient.models(true) };
  } finally {
    await tempHost.dispose();
  }
};
