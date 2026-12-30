import { probeCache, sendJson, withSoftBudget, type AdminRouteHandler } from "./context.ts";

export const handleOverviewRoutes: AdminRouteHandler = async ({ res, deps, method, sub, searchParams }) => {
  if (method !== "GET" || sub !== "/overview") return false;

  const stats = deps.requests.getOverviewStats();
  const chMetrics = deps.requests.getChannelMetrics(7);
  const added = deps.config.listAddedChannels();
  const forceFresh = searchParams.get("fresh") === "1";
  const budgetMs = forceFresh ? 15_000 : 500;
  let pendingRefresh = false;

  const channels = await Promise.all(
    added.map(async (row) => {
      const b = deps.registry.get(row.channelId);
      const admin = deps.registry.getAdmin(row.channelId);
      const [authRes, quotaRes] = await Promise.all([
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
      ]);
      if (authRes.pending || quotaRes.pending) pendingRefresh = true;
      const auth = authRes.value;
      const quota = quotaRes.value;
      const cd = deps.pipeline.cooldowns.getActive(row.channelId);
      const metrics = chMetrics.get(row.channelId);
      const cachedProbe = probeCache.get(row.channelId);
      return {
        id: row.channelId,
        catalogId: b?.descriptor.catalogId ?? "openai-custom",
        name: b?.descriptor.name ?? row.channelId,
        enabled: row.enabled,
        authenticated: auth.authenticated,
        status: cd ? "cooldown" : auth.authenticated ? "online" : "offline",
        quota,
        latency: metrics?.latencyMs ?? cachedProbe?.latencyMs ?? null,
      };
    }),
  );

  sendJson(res, 200, {
    ...stats,
    port: deps.listenPort,
    onlineChannels: channels.filter((c) => c.enabled && c.status === "online").length,
    cooldownChannels: channels.filter((c) => c.enabled && c.status === "cooldown").length,
    totalEnabledChannels: channels.filter((c) => c.enabled).length,
    pendingRefresh,
    channels,
  });
  return true;
};
