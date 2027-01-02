import { hydrateChannels, sendJson, type AdminRouteHandler } from "./context.ts";

export const handleOverviewRoutes: AdminRouteHandler = async ({ res, deps, method, sub, searchParams }) => {
  if (method !== "GET" || sub !== "/overview") return false;

  const stats = deps.requests.getOverviewStats();
  const { items: channels, pendingRefresh } = await hydrateChannels(deps, {
    forceFresh: searchParams.get("fresh") === "1",
    includeDetails: false,
  });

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
