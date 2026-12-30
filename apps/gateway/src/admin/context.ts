import type { IncomingMessage, ServerResponse } from "node:http";
import {
  CortexError,
  type ChannelRegistryReader,
  type SecretStore,
} from "@cortex/contracts";
import type {
  CheckinService,
  ModelCatalogService,
  QuotaService,
} from "@cortex/control-plane";
import type { RoutingPipeline } from "@cortex/orchestrator";
import type { ApiKeyStore, ConfigStore, RequestStore } from "@cortex/storage";

export interface CatalogChannelItem {
  id: string;
  name: string;
  family: string;
  hostExec: boolean;
  nativeHttp: boolean;
  checkinMode: "none" | "auto" | "desktop_launch_only";
  singleton: boolean;
  icon: string;
}

export interface AdminApiDeps {
  adminSession: string;
  listenPort: number;
  registry: ChannelRegistryReader;
  channelCatalog: readonly CatalogChannelItem[];
  onRegisterOpenAI: (cfg: {
    id: string;
    name: string;
    baseUrl: string;
    keyRef: string | null;
    effortFieldPath: string;
    defaultContextTokens: number | null;
  }) => void;
  onUnregisterChannel: (id: string) => void;
  config: ConfigStore;
  keys: ApiKeyStore;
  requests: RequestStore;
  catalog: ModelCatalogService;
  checkin: CheckinService;
  quota: QuotaService;
  pipeline: RoutingPipeline;
  secrets: SecretStore;
  probeCache: Map<string, { ok: boolean; latencyMs: number; checkedAt: number }>;
  adminRootAbs?: string;
}

export interface AdminRouteContext {
  req: IncomingMessage;
  res: ServerResponse;
  deps: AdminApiDeps;
  method: string;
  sub: string;
  searchParams: URLSearchParams;
}

export type AdminRouteHandler = (ctx: AdminRouteContext) => Promise<boolean>;

export function sendJson(res: ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(data));
}

export async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new CortexError("invalid_request", "请求体 JSON 格式错误");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new CortexError("invalid_request", "请求体必须为 JSON 对象");
  }
  return parsed as Record<string, unknown>;
}

export async function withSoftBudget<T>(
  promise: Promise<T>,
  budgetMs: number,
  fallback: T,
): Promise<{ value: T; pending: boolean }> {
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const safePromise = promise.then(
    (value) => {
      settled = true;
      if (timer) clearTimeout(timer);
      return { value, pending: false };
    },
    () => {
      settled = true;
      if (timer) clearTimeout(timer);
      return { value: fallback, pending: false };
    },
  );
  const timeoutPromise = new Promise<{ value: T; pending: boolean }>((resolve) => {
    timer = setTimeout(() => {
      if (!settled) resolve({ value: fallback, pending: true });
    }, budgetMs);
    timer.unref?.();
  });
  return Promise.race([safePromise, timeoutPromise]);
}

export function buildChannelNameMap(deps: AdminApiDeps): Map<string, string> {
  const channelNames = new Map<string, string>();
  for (const c of deps.channelCatalog) channelNames.set(c.id, c.name);
  for (const b of deps.registry.list()) channelNames.set(b.descriptor.id, b.descriptor.name);
  for (const inst of deps.config.listOpenAIInstances()) channelNames.set(inst.id, inst.name);
  return channelNames;
}
