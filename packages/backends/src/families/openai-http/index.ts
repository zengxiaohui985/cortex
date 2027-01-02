import {
  type AuthStatus,
  type Backend,
  type BackendAdmin,
  type CanonicalEvent,
  type ChannelDescriptor,
  type ChannelQuota,
  type ModelDescriptor,
  type ProbeResult,
  type ResolvedBackendRequest,
  type SecretStore,
} from "@cortex/contracts";
import { setBySafePath } from "@cortex/protocol";
import { appendDebugTrace, createFrameCollector } from "../../shared/debug-trace.ts";
import { streamOpenAIChatResponse, throwUpstreamHttpError } from "../../shared/sse-chat.ts";

export interface OpenAIHttpConfig {
  id: string;
  name: string;
  baseUrl: string;
  keyRef: string | null;
  effortFieldPath: string;
  defaultContextTokens: number | null;
  traceFile?: string;
}

function maskKeyPreview(key: string): string {
  if (key.length <= 8) return "*".repeat(Math.max(4, key.length));
  return `${key.slice(0, 4)}****${key.slice(-4)}`;
}

export class OpenAIHttpBackend implements Backend, BackendAdmin {
  readonly descriptor: ChannelDescriptor;
  private readonly cfg: OpenAIHttpConfig;
  private readonly secrets: SecretStore;

  constructor(cfg: OpenAIHttpConfig, secrets: SecretStore) {
    this.cfg = cfg;
    this.secrets = secrets;
    this.descriptor = {
      id: cfg.id,
      catalogId: "openai-custom",
      name: cfg.name,
      family: "OpenAI HTTP",
      singleton: false,
      supportedPresets: ["raw", "enhanced"],
      toolPolicies: ["nativeHttp"],
      hostExec: false,
      nativeHttp: true,
      checkinMode: "none",
      filterSelfSkills: false,
      icon: "openai-custom.svg",
    };
  }

  private async getApiKey(): Promise<string> {
    if (!this.cfg.keyRef) return "";
    return (await this.secrets.get(this.cfg.keyRef)) ?? "";
  }

  private endpoint(subpath: string): string {
    const base = this.cfg.baseUrl.replace(/\/+$/, "");
    return `${base}${subpath.startsWith("/") ? subpath : "/" + subpath}`;
  }

  async probe(signal?: AbortSignal): Promise<ProbeResult> {
    const start = Date.now();
    try {
      const key = await this.getApiKey();
      const res = await fetch(this.endpoint("/models"), {
        headers: key ? { authorization: `Bearer ${key}` } : {},
        redirect: "error",
        signal: signal ?? AbortSignal.timeout(5_000),
      });
      await res.body?.cancel().catch(() => {});
      return {
        ok: res.ok,
        latencyMs: Date.now() - start,
        message: res.ok ? "ok" : `HTTP ${res.status}`,
      };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Date.now() - start,
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async getAuthStatus(): Promise<AuthStatus> {
    const key = await this.getApiKey();
    return {
      authenticated: Boolean(key),
      accountLabel: key ? `Keychain · ${maskKeyPreview(key)}` : "未配置 API Key",
    };
  }

  async getQuota(): Promise<ChannelQuota> {
    return {
      type: "usage_only",
      label: "按量计费",
      detail: "见用量页估算",
    };
  }

  async listCatalogModels(signal?: AbortSignal): Promise<ModelDescriptor[]> {
    try {
      const key = await this.getApiKey();
      const res = await fetch(this.endpoint("/models"), {
        headers: key ? { authorization: `Bearer ${key}` } : {},
        redirect: "error",
        signal: signal ?? AbortSignal.timeout(5_000),
      });
      if (!res.ok) return [];
      const json = (await res.json()) as { data?: Array<{ id?: string }> };
      const list = Array.isArray(json.data) ? json.data : [];
      return list
        .filter((item): item is { id: string } => typeof item?.id === "string" && item.id.length > 0)
        .map((item) => ({
          id: item.id,
          backendId: this.cfg.id,
          context: {
            contextTokens: this.cfg.defaultContextTokens,
            maxOutputTokens: null,
            source: this.cfg.defaultContextTokens ? "manual" : "unknown",
          },
          toolsHttp: true,
          effort: {
            mode: "none",
            nativeWords: [],
            cells: {
              low: { value: null, exact: false },
              medium: { value: null, exact: false },
              high: { value: null, exact: false },
              max: { value: null, exact: false },
              off: { value: null, exact: true },
            },
          },
          source: "catalog",
        }));
    } catch {
      return [];
    }
  }

  async *execute(resolved: ResolvedBackendRequest): AsyncIterable<CanonicalEvent> {
    const key = await this.getApiKey();
    const { request } = resolved;

    const payload: Record<string, unknown> = {
      model: resolved.actualModel,
      stream: request.stream,
      messages: request.messages.map((m) => ({
        role: m.role,
        content:
          typeof m.content === "string"
            ? m.content
            : m.content.map((p) =>
                p.type === "image_url"
                  ? { type: "image_url", image_url: { url: p.imageUrl } }
                  : { type: "text", text: p.text ?? "" },
              ),
        ...(m.toolCallId ? { tool_call_id: m.toolCallId } : {}),
        ...(m.name ? { name: m.name } : {}),
        ...(m.toolCalls
          ? {
              tool_calls: m.toolCalls.map((tc) => ({
                id: tc.id,
                type: "function",
                function: { name: tc.name, arguments: tc.arguments },
              })),
            }
          : {}),
      })),
    };

    if (request.tools && request.tools.length > 0) {
      payload.tools = request.tools.map((t) => ({
        type: "function",
        function: {
          name: t.name,
          ...(t.description ? { description: t.description } : {}),
          ...(t.parameters ? { parameters: t.parameters } : {}),
        },
      }));
      if (request.toolChoice !== undefined) payload.tool_choice = request.toolChoice;
    }
    if (request.maxTokens != null) payload.max_tokens = request.maxTokens;
    if (request.temperature != null) payload.temperature = request.temperature;
    if (request.topP != null) payload.top_p = request.topP;
    if (request.stream) payload.stream_options = { include_usage: true };

    if (resolved.resolvedEffortWord) {
      setBySafePath(
        payload,
        resolved.effortFieldPath || this.cfg.effortFieldPath || "reasoning_effort",
        resolved.resolvedEffortWord,
      );
    }

    const endpoint = this.endpoint("/chat/completions");
    const reqHeaders = {
      "content-type": "application/json",
      ...(key ? { authorization: `Bearer ${key}` } : {}),
    };
    const frameCollector = createFrameCollector();
    try {
      const res = await fetch(endpoint, {
        method: "POST",
        headers: reqHeaders,
        body: JSON.stringify(payload),
        redirect: "error",
        signal: resolved.signal,
      });

      if (!res.ok) {
        await throwUpstreamHttpError(res, this.cfg.name || this.cfg.id);
      }

      yield* streamOpenAIChatResponse(res, {
        strict: false,
        signal: resolved.signal,
        label: this.cfg.name || this.cfg.id,
        onRawFrame: (f) => frameCollector.push(f),
      });
    } catch (err) {
      if (this.cfg.traceFile) {
        appendDebugTrace(this.cfg.traceFile, {
          channel: this.cfg.id,
          preset: resolved.preset,
          wireProtocol: "openai_http",
          model: resolved.actualModel,
          endpoint,
          headers: reqHeaders,
          outboundBody: payload,
          rawResponseFrames: frameCollector.getFrames(),
          error: err instanceof Error ? err.message : String(err),
        });
      }
      throw err;
    }
  }
}
