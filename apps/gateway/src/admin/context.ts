import type { IncomingMessage, ServerResponse } from "node:http";
import type { CliClientId } from "@cortex/platform";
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
  clientConfigPaths?: Partial<Record<CliClientId, string>>;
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

const MAX_ADMIN_BODY_BYTES = 1024 * 1024;

export async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const lenHdr = req.headers["content-length"];
  const declared = typeof lenHdr === "string" ? Number.parseInt(lenHdr, 10) : NaN;
  if (Number.isFinite(declared) && declared > MAX_ADMIN_BODY_BYTES) {
    req.destroy();
    throw new CortexError("invalid_request", "请求体超过 1MB 限制", { httpStatus: 413 });
  }
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > MAX_ADMIN_BODY_BYTES) {
      req.destroy();
      throw new CortexError("invalid_request", "请求体超过 1MB 限制", { httpStatus: 413 });
    }
    chunks.push(buf);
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

export async function hydrateChannels(
  deps: AdminApiDeps,
  opts: { forceFresh: boolean; includeDetails: boolean },
) {
  const added = deps.config.listAddedChannels();
  const chMetrics = deps.requests.getChannelMetrics(7);
  const openAIById = opts.includeDetails
    ? new Map(deps.config.listOpenAIInstances().map((x) => [x.id, x]))
    : null;
  const budgetMs = opts.forceFresh ? 15_000 : 500;
  let pendingRefresh = false;

  const items = await Promise.all(
    added.map(async (row) => {
      const b = deps.registry.get(row.channelId);
      const admin = deps.registry.getAdmin(row.channelId);
      const [authRes, quotaRes, extraRes] = await Promise.all([
        admin
          ? withSoftBudget(admin.getAuthStatus(), budgetMs, {
              authenticated: false,
              accountLabel: "正在检测登录态…",
            })
          : Promise.resolve({
              value: { authenticated: false, accountLabel: "未连接" },
              pending: false,
            }),
        withSoftBudget(deps.quota.getQuota(row.channelId), budgetMs, {
          type: "usage_only" as const,
          label: "加载中…",
          detail: "正在后台拉取额度",
        }),
        opts.includeDetails && admin?.getExtraStatus
          ? withSoftBudget<Record<string, unknown> | undefined>(
              admin.getExtraStatus(),
              budgetMs,
              undefined,
            )
          : Promise.resolve({ value: undefined, pending: false }),
      ]);
      if (authRes.pending || quotaRes.pending || extraRes.pending) pendingRefresh = true;
      const auth = authRes.value;
      const quota = quotaRes.value;
      const extra = extraRes.value;
      const cd = deps.pipeline.getCooldown(row.channelId);
      const metrics = chMetrics.get(row.channelId);
      const cachedProbe = deps.probeCache.get(row.channelId);
      const status = cd ? ("cooldown" as const) : auth.authenticated ? ("online" as const) : ("offline" as const);
      const base = {
        id: row.channelId,
        catalogId: b?.descriptor.catalogId ?? "openai-custom",
        name: b?.descriptor.name ?? row.channelId,
        enabled: row.enabled,
        authenticated: auth.authenticated,
        status,
        quota,
        latency: metrics?.latencyMs ?? cachedProbe?.latencyMs ?? null,
      };
      if (!opts.includeDetails) return base;
      const ci = deps.checkin.getStatusForChannel(row.channelId);
      const modelCount = deps.config.listModelOverrides(row.channelId).length;
      const oa = openAIById?.get(row.channelId);
      return {
        ...base,
        family: b?.descriptor.family ?? "OpenAI HTTP",
        account: auth.accountLabel,
        cooldownReason: cd?.reason ?? "",
        cooldownLeftSec: cd ? Math.max(1, Math.round((cd.untilMs - Date.now()) / 1000)) : 0,
        hostExec: b?.descriptor.hostExec ?? false,
        nativeHttp: b?.descriptor.nativeHttp ?? true,
        successRate: metrics?.successRate ?? null,
        modelCount,
        checkinMode: b?.descriptor.checkinMode ?? "none",
        autoCheckin: ci.autoCheckin,
        checkinStatus: ci.checkinStatus,
        checkinReward: ci.checkinReward,
        nextCheckinAt: ci.nextCheckinAt,
        ...(extra ? { extra } : {}),
        ...(oa ? { baseUrl: oa.baseUrl, effortFieldPath: oa.effortFieldPath } : {}),
      };
    }),
  );

  return { items, pendingRefresh };
}

export function buildChannelNameMap(deps: AdminApiDeps): Map<string, string> {
  const channelNames = new Map<string, string>();
  for (const c of deps.channelCatalog) channelNames.set(c.id, c.name);
  for (const b of deps.registry.list()) channelNames.set(b.descriptor.id, b.descriptor.name);
  for (const inst of deps.config.listOpenAIInstances()) channelNames.set(inst.id, inst.name);
  return channelNames;
}
