import { randomUUID } from "node:crypto";
import os from "node:os";
import {
  CortexError,
  type AuthStatus,
  type Backend,
  type BackendAdmin,
  type CanonicalEvent,
  type CanonicalMessage,
  type ChannelDescriptor,
  type ChannelQuota,
  type CheckinOutcome,
  type ModelDescriptor,
  type ProbeResult,
  type ResolvedBackendRequest,
} from "@cortex/contracts";
import { getPlatformAdapter, launchDesktopApp, runSilentDesktopSession } from "@cortex/platform";
import { SwrCache } from "@cortex/contracts";
import { appendDebugTrace, createFrameCollector } from "../../shared/debug-trace.ts";
import { streamOpenAIChatResponse, throwUpstreamHttpError } from "../../shared/sse-chat.ts";
import { CodeoSessionHost } from "./codeo-host.ts";
import {
  CodeoMirrorStore,
  buildCodeoMirrorTurnsFromCanonical,
  mirrorAssistantStreamResult,
} from "./codeo-mirror.ts";
import {
  buildCodeoHeaders,
  buildCodeoRequestBody,
  buildCodeoSystemPrompt,
  codeoEndpointPath,
  codeoProtocolForModel,
  streamCodeoAnthropicSse,
  streamCodeoResponsesSse,
} from "./codeo-protocol.ts";
import {
  fetchPhanthyModels,
  fetchPhanthyQuota,
  fetchPhanthySidecarAuth,
  type PhanthySidecarAuth,
} from "./credits-and-catalog.ts";
import {
  PhanthyGatewayDiscovery,
  detectPhanthyClientVersion,
  getPhanthyConfigDir,
  readPhanthyAccessTokenReadOnly,
} from "./discovery.ts";

/** Fallback non-empty header when no read-only JWT exists; sidecar swaps/refreshes only when JWT sub matches. */
const SIDECAR_PROXY_AUTH_TOKEN = "phanthy-local-sidecar";

export interface PhanthyBackendOptions {
  configDir?: string;
  gatewayUrl?: string;
  controlUrl?: string;
  fetchImpl?: typeof fetch;
  clientVersion?: string;
  traceFile?: string;
  /** Optional read-only JWT provider (avoids Keychain reads in tests). */
  accessTokenProvider?: () => Promise<string | null>;
  /** Optional session ID hook for unit tests (avoids spawning real phanthy-codeo). */
  sessionIdProvider?: (ctx: { conversationKey: string; workDir: string; model: string }) => Promise<string>;
  /** Optional SQLite path for Codeo sidebar mirror; pass null to disable mirroring. */
  mirrorDbPath?: string | null;
  /** Optional silent desktop launch-and-close hook for tests. */
  silentSessionRunner?: typeof runSilentDesktopSession;
}

function extractSystemText(messages: CanonicalMessage[]): string {
  const parts: string[] = [];
  for (const m of messages) {
    if (m.role !== "system" && m.role !== "developer") continue;
    const t =
      typeof m.content === "string"
        ? m.content
        : m.content
            .filter((p) => p.type === "text" && p.text)
            .map((p) => p.text!)
            .join("\n");
    if (t.trim()) parts.push(t.trim());
  }
  return parts.join("\n\n");
}

function extractWorkingDirectoryFromSystem(systemText: string): string | undefined {
  const envMatch = /<env>[\s\S]*?Working directory:\s*([^\r\n<]+)[\s\S]*?<\/env>/i.exec(systemText);
  const candidate = envMatch?.[1]?.trim();
  if (!candidate) return undefined;
  if (candidate.startsWith("/") || /^[A-Za-z]:\\/.test(candidate)) {
    return candidate;
  }
  return undefined;
}

function firstUserText(messages: CanonicalMessage[]): string {
  for (const m of messages) {
    if (m.role !== "user") continue;
    if (typeof m.content === "string") return m.content;
    return m.content
      .filter((p) => p.type === "text" && p.text)
      .map((p) => p.text!)
      .join(" ");
  }
  return "";
}

export class PhanthyBackend implements Backend, BackendAdmin {
  readonly descriptor: ChannelDescriptor = {
    id: "phanthy",
    catalogId: "phanthy",
    name: "PhanthyWork",
    family: "Codeo",
    singleton: true,
    supportedPresets: ["enhanced", "raw"],
    toolPolicies: ["nativeHttp", "envelope"],
    hostExec: false,
    nativeHttp: true,
    checkinMode: "desktop_launch_only",
    filterSelfSkills: true,
    icon: "phanthy.svg",
  };

  private readonly configDir: string;
  private readonly skipKeychainRead: boolean;
  private readonly accessTokenProvider?: () => Promise<string | null>;
  private cachedReadOnlyToken: { token: string; at: number } | null = null;
  private readonly discovery: PhanthyGatewayDiscovery;
  private readonly codeoHost: CodeoSessionHost;
  private readonly mirrorStore: CodeoMirrorStore | null;
  private readonly fetchImpl: typeof fetch;
  private readonly clientVersionOverride?: string;
  private readonly traceFile?: string;
  private readonly sessionIdProvider?: PhanthyBackendOptions["sessionIdProvider"];
  private readonly silentSessionRunner: typeof runSilentDesktopSession;
  private silentLaunchInFlight: Promise<CheckinOutcome> | null = null;
  private readonly authCache = new SwrCache<AuthStatus>(15_000);
  private readonly quotaCache = new SwrCache<ChannelQuota>(60_000);
  private readonly modelCache = new SwrCache<ModelDescriptor[]>(60_000);
  private readonly profileCache = new SwrCache<PhanthySidecarAuth | null>(10 * 60_000);
  private lastKnownProfileLabel: string | null = null;

  constructor(opts?: PhanthyBackendOptions) {
    this.fetchImpl = opts?.fetchImpl ?? fetch;
    this.configDir = getPhanthyConfigDir(opts?.configDir);
    this.skipKeychainRead = Boolean(opts?.configDir);
    this.accessTokenProvider = opts?.accessTokenProvider;
    this.discovery = new PhanthyGatewayDiscovery({
      configDir: this.configDir,
      fetchImpl: this.fetchImpl,
      gatewayUrl: opts?.gatewayUrl,
      controlUrl: opts?.controlUrl,
    });
    this.codeoHost = new CodeoSessionHost({ fetchImpl: this.fetchImpl });
    this.clientVersionOverride = opts?.clientVersion;
    this.traceFile = opts?.traceFile;
    this.sessionIdProvider = opts?.sessionIdProvider;
    this.silentSessionRunner = opts?.silentSessionRunner ?? runSilentDesktopSession;
    this.mirrorStore =
      opts?.mirrorDbPath === null
        ? null
        : typeof opts?.mirrorDbPath === "string"
          ? new CodeoMirrorStore({ dbPath: opts.mirrorDbPath })
          : opts?.sessionIdProvider
            ? null
            : new CodeoMirrorStore();
  }

  private async getClientVersion(): Promise<string> {
    return this.clientVersionOverride ?? detectPhanthyClientVersion();
  }

  async close(): Promise<void> {
    await this.codeoHost.close();
  }

  private async getSidecarBearerToken(): Promise<string> {
    if (this.cachedReadOnlyToken && Date.now() - this.cachedReadOnlyToken.at < 60_000) {
      return this.cachedReadOnlyToken.token;
    }
    const readTok = this.accessTokenProvider
      ? await this.accessTokenProvider()
      : await readPhanthyAccessTokenReadOnly(this.configDir, {
          skipKeychain: this.skipKeychainRead,
        });
    if (readTok) {
      this.cachedReadOnlyToken = { token: readTok, at: Date.now() };
      return readTok;
    }
    return SIDECAR_PROXY_AUTH_TOKEN;
  }

  async probe(): Promise<ProbeResult> {
    this.authCache.invalidate();
    this.profileCache.invalidate();
    this.quotaCache.invalidate();
    const start = Date.now();
    const [gw, ctrl] = await Promise.all([
      this.discovery.resolve({ force: true }),
      this.discovery.resolveControlUrl({ force: true }),
    ]);
    if (!gw) {
      if (ctrl) {
        return {
          ok: false,
          latencyMs: Date.now() - start,
          message: "PhanthyWork 桌面端已启动，但本地模型网关尚未激活（请在 PhanthyWork 桌面端打开或新建一个会话后再探测）",
        };
      }
      return {
        ok: false,
        latencyMs: Date.now() - start,
        message: "未检测到 PhanthyWork 桌面端，请先启动 PhanthyWork",
      };
    }
    if (ctrl) {
      const auth = await fetchPhanthySidecarAuth(ctrl, this.fetchImpl);
      if (auth && !auth.loggedIn) {
        return {
          ok: false,
          latencyMs: Date.now() - start,
          message: "PhanthyWork 桌面端未登录，请先在桌面端登录",
        };
      }
    }
    return { ok: true, latencyMs: Date.now() - start, message: "PhanthyWork 本地 sidecar 已就绪" };
  }

  async getAuthStatus(): Promise<AuthStatus> {
    return this.authCache.getOrFetch("auth", async () => {
      const [gw, ctrl] = await Promise.all([
        this.discovery.resolve(),
        this.discovery.resolveControlUrl(),
      ]);
      if (!gw && !ctrl) {
        return { authenticated: false, accountLabel: "桌面端未启动" };
      }
      if (ctrl) {
        const auth = await this.profileCache
          .getOrFetch("profile", () => fetchPhanthySidecarAuth(ctrl, this.fetchImpl))
          .catch(() => null);
        if (!auth || !auth.loggedIn) {
          this.profileCache.invalidate("profile");
        }
        if (auth && !auth.loggedIn) {
          return { authenticated: false, accountLabel: "桌面端未登录" };
        }
        if (auth?.label) {
          this.lastKnownProfileLabel = auth.label;
        }
      }

      const identity = this.lastKnownProfileLabel ?? "PhanthyWork";
      const stateText = gw ? "Codeo 已连接" : "桌面端运行中";
      return {
        authenticated: Boolean(gw),
        accountLabel: `${identity} · ${stateText}`,
      };
    });
  }

  async getQuota(): Promise<ChannelQuota> {
    return this.quotaCache.getOrFetch(
      "quota",
      async () => {
        const ctrl = await this.discovery.resolveControlUrl();
        return fetchPhanthyQuota(ctrl, this.fetchImpl);
      },
      { ttlForValue: (q) => (q.type === "points" ? 60_000 : 10_000) },
    );
  }

  invalidateCatalogCache(): void {
    this.modelCache.invalidate();
  }

  async listCatalogModels(): Promise<ModelDescriptor[]> {
    const ctrl = await this.discovery.resolveControlUrl();
    const models = await this.modelCache.getOrFetch("models", () =>
      fetchPhanthyModels(ctrl, this.configDir, this.fetchImpl),
    );
    if (models.length === 0) {
      this.modelCache.invalidate("models");
    }
    return models;
  }

  async runCheckin(opts: {
    day: string;
    action: "status" | "claim";
    confirmDesktopLaunch?: boolean;
    silentAutoClose?: boolean;
  }): Promise<CheckinOutcome> {
    if (opts.action === "status") {
      return { status: "available", final: false, detail: { reason: "desktop_launch_only" } };
    }
    if (opts.silentAutoClose) {
      if (this.silentLaunchInFlight) {
        return this.silentLaunchInFlight;
      }
      this.silentLaunchInFlight = (async (): Promise<CheckinOutcome> => {
        const res = await this.silentSessionRunner({
          appName: "PhanthyWork",
          bundleId: "com.phanthy.work.desktop",
          processNames: ["PhanthyWork", "Aether"],
          candidatePaths: getPlatformAdapter().apps.phanthy.getDesktopAppCandidates(),
          closeAfterMs: 60_000,
        });
        if (res.status === "already_running") {
          return {
            status: "already_running_desktop",
            final: false,
            earnedPoints: 0,
            detail: { alreadyRunning: true, message: res.detail },
          };
        }
        if (res.status === "started_and_scheduled_close") {
          return {
            status: "desktop_started",
            final: false, // NEVER final = 1 / claimed
            earnedPoints: 0,
            detail: { launched: true, autoCloseAfterMs: 60_000, message: res.detail },
          };
        }
        return {
          status: "failed",
          final: false,
          earnedPoints: 0,
          detail: { reason: res.status, message: res.detail },
        };
      })().finally(() => {
        this.silentLaunchInFlight = null;
      });
      return this.silentLaunchInFlight;
    }
    const res = await launchDesktopApp(
      "PhanthyWork",
      getPlatformAdapter().apps.phanthy.getDesktopAppCandidates(),
    );
    return {
      status: "desktop_started",
      final: false, // NEVER final = 1 / claimed
      earnedPoints: 0,
      detail: { launched: res.launched, message: res.detail },
    };
  }

  private buildRawChatBody(resolved: ResolvedBackendRequest): Record<string, unknown> {
    const req = resolved.request;
    const messages = req.messages.map((m) => {
      const msg: Record<string, unknown> = { role: m.role };
      if (typeof m.content === "string") {
        msg.content = m.content;
      } else {
        msg.content = m.content.map((p) =>
          p.type === "image_url" && p.imageUrl
            ? { type: "image_url", image_url: { url: p.imageUrl } }
            : { type: "text", text: p.text ?? "" },
        );
      }
      if (m.role === "assistant" && m.toolCalls?.length) {
        msg.reasoning_content = m.reasoningContent ?? "";
        msg.tool_calls = m.toolCalls.map((tc) => ({
          id: tc.id,
          type: "function",
          function: { name: tc.name, arguments: tc.arguments },
        }));
      }
      if (m.role === "tool" && m.toolCallId) {
        msg.tool_call_id = m.toolCallId;
      }
      return msg;
    });
    const body: Record<string, unknown> = {
      model: resolved.actualModel,
      messages,
      stream: true,
      stream_options: { include_usage: true },
    };
    if (req.tools?.length) {
      body.tools = req.tools.map((t) => ({
        type: "function",
        function: { name: t.name, description: t.description, parameters: t.parameters },
      }));
      if (req.toolChoice !== undefined) body.tool_choice = req.toolChoice;
    }
    if (req.maxTokens) body.max_tokens = req.maxTokens;
    if (req.temperature !== undefined) body.temperature = req.temperature;
    if (req.topP !== undefined) body.top_p = req.topP;
    if (resolved.resolvedEffortWord) {
      body.reasoning_effort = resolved.resolvedEffortWord;
    }
    return body;
  }

  async *execute(resolved: ResolvedBackendRequest): AsyncIterable<CanonicalEvent> {
    let gwUrl = await this.discovery.resolve();
    if (!gwUrl) {
      const ctrl = await this.discovery.resolveControlUrl();
      throw new CortexError(
        "channel_unavailable",
        ctrl
          ? "PhanthyWork 桌面端已运行，但本地模型代理网关尚未激活（请先在 PhanthyWork 桌面端打开或新建一个会话后再试）"
          : "PhanthyWork 桌面端未启动，无法连接到本机 sidecar 网关",
        { httpStatus: 503, retryable: true },
      );
    }
    const token = await this.getSidecarBearerToken();

    const ver = await this.getClientVersion();
    const isCodeoEnhanced = resolved.preset !== "raw";
    const wireProtocol = isCodeoEnhanced ? codeoProtocolForModel(resolved.actualModel) : "chat";
    const endpointPath = isCodeoEnhanced ? codeoEndpointPath(wireProtocol) : "/chat/completions";
    const cleanedClientSystem = extractSystemText(resolved.request.messages);
    const workDir =
      resolved.request.cwd ||
      extractWorkingDirectoryFromSystem(cleanedClientSystem) ||
      os.homedir();
    const conversationKey = resolved.request.callerSessionHint || randomUUID();

    let sessionId: string;
    let systemPrompt: string;
    let bodyObj: Record<string, unknown>;
    let headersForTrace: Record<string, string>;

    if (isCodeoEnhanced) {
      sessionId = this.sessionIdProvider
        ? await this.sessionIdProvider({ conversationKey, workDir, model: resolved.actualModel })
        : await this.codeoHost.ensureSession({
            conversationKey,
            workDir,
            model: resolved.actualModel,
            titleHint: firstUserText(resolved.request.messages),
            baseUrlHint: gwUrl,
            signal: resolved.signal,
          });
      systemPrompt = buildCodeoSystemPrompt({
        model: resolved.actualModel,
        workDir,
        cleanedClientSystem,
      });
      const catalogModels = await this.listCatalogModels().catch(() => []);
      const maxOut = catalogModels.find((m) => m.id === resolved.actualModel)?.context.maxOutputTokens;
      bodyObj = buildCodeoRequestBody({
        protocol: wireProtocol,
        resolved,
        systemPrompt,
        sessionId,
        maxOutputTokens: maxOut,
      });
      headersForTrace = buildCodeoHeaders({ token, sessionId, protocol: wireProtocol, version: ver });
      if (this.mirrorStore) {
        void this.mirrorStore
          .syncTurns({
            sessionId,
            workDir,
            model: resolved.actualModel,
            turns: buildCodeoMirrorTurnsFromCanonical(resolved.request.messages),
          })
          .catch(() => {});
      }
    } else {
      const rawHint = resolved.request.callerSessionHint;
      sessionId = rawHint && !/cortex/i.test(rawHint) ? rawHint : `conv_${randomUUID()}`;
      systemPrompt = extractSystemText(resolved.request.messages);
      bodyObj = this.buildRawChatBody(resolved);
      headersForTrace = {
        "content-type": "application/json",
        accept: "text/event-stream",
        authorization: `Bearer ${token}`,
        "user-agent": `phanthy-codeo/${ver}`,
        "x-phanthy-product": "phanthy_code",
        "x-phanthy-client-source": "desktop",
        "x-phanthy-session": sessionId,
        "x-phanthy-request": randomUUID(),
      };
    }

    const bodyStr = JSON.stringify(bodyObj);
    const frameCollector = createFrameCollector();
    let traceError: string | undefined;

    const doPost = (url: string, tk: string) => {
      const hdrs = { ...headersForTrace, authorization: `Bearer ${tk}` };
      return this.fetchImpl(`${url}${endpointPath}`, {
        method: "POST",
        redirect: "error",
        headers: hdrs,
        body: bodyStr,
        signal: resolved.signal,
      });
    };

    try {
      let res: Response;
      try {
        res = await doPost(gwUrl, token);
      } catch (err) {
        const code =
          (err as { cause?: { code?: string }; code?: string })?.cause?.code ??
          (err as { code?: string })?.code;
        if (code === "ECONNREFUSED") {
          const oldUrl = gwUrl;
          this.discovery.invalidate();
          const nextUrl = await this.discovery.resolve({ force: true });
          if (nextUrl && nextUrl !== oldUrl) {
            gwUrl = nextUrl;
            res = await doPost(gwUrl, token);
          } else {
            throw new CortexError("channel_unavailable", "PhanthyWork 桌面端连接已断开", {
              httpStatus: 503,
              retryable: true,
            });
          }
        } else {
          throw err;
        }
      }

      if (res.status === 401) {
        this.cachedReadOnlyToken = null;
      }

      if (!res.ok) {
        await throwUpstreamHttpError(res, "PhanthyWork");
      }

      const rawStream =
        isCodeoEnhanced && wireProtocol === "responses"
          ? streamCodeoResponsesSse(res, resolved.signal, (f) => frameCollector.push(f))
          : isCodeoEnhanced && wireProtocol === "messages"
            ? streamCodeoAnthropicSse(res, resolved.signal, (f) => frameCollector.push(f))
            : streamOpenAIChatResponse(res, {
                strict: true,
                signal: resolved.signal,
                label: "PhanthyWork",
                onRawFrame: (f) => frameCollector.push(f),
              });

      let accText = "";
      let accReasoning = "";
      const accToolCalls: Array<{ name: string; arguments: string }> = [];
      let accFinishReason: string | null = null;
      let streamCompleted = false;

      for await (const ev of rawStream) {
        if (ev.type === "text_delta") accText += ev.text;
        else if (ev.type === "reasoning_delta") accReasoning += ev.text;
        else if (ev.type === "tool_call") {
          accToolCalls.push({ name: ev.call.name, arguments: ev.call.arguments });
        } else if (ev.type === "done") {
          accFinishReason = ev.finishReason;
          streamCompleted = true;
        }
        yield ev;
      }

      if (isCodeoEnhanced && this.mirrorStore && streamCompleted && !resolved.signal.aborted) {
        await mirrorAssistantStreamResult(this.mirrorStore, {
          sessionId,
          workDir,
          model: resolved.actualModel,
          text: accText,
          reasoning: accReasoning,
          finishReason: accFinishReason,
          toolCalls: accToolCalls,
        }).catch(() => {});
      }
    } catch (err) {
      traceError = err instanceof Error ? err.message : String(err);
      throw err;
    } finally {
      appendDebugTrace(this.traceFile, {
        channel: isCodeoEnhanced ? "phanthy-codeo" : "phanthy-raw",
        preset: resolved.preset,
        wireProtocol,
        model: resolved.actualModel,
        endpoint: `${gwUrl}${endpointPath}`,
        headers: headersForTrace,
        systemPrompt,
        outboundBody: bodyObj,
        rawResponseFrames: frameCollector.getFrames(),
        error: traceError,
      });
    }
  }
}
