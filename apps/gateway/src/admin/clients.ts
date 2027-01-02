import { CortexError } from "@cortex/contracts";
import {
  defaultClientConfigPath,
  listClientBackups,
  previewClientWrite,
  restoreClientBackup,
  writeClientConfig,
  type CliClientId,
} from "@cortex/platform";
import { readJsonBody, sendJson, type AdminRouteHandler } from "./context.ts";

export const RESERVED_CLIENT_KEY_NAMES = new Set<string>([
  "OpenCode",
  "DSH",
  "Claude Code",
  "Codex",
  "Trae",
  "WorkBuddy 国内版",
  "WorkBuddy 国际版",
]);

const CLI_CLIENT_DEFS: ReadonlyArray<{
  id: CliClientId;
  name: string;
  mode: "multi" | "dual" | "single";
  proto: string;
  keyName: string;
}> = [
  { id: "opencode", name: "OpenCode", mode: "multi", proto: "OpenAI Chat", keyName: "OpenCode" },
  { id: "dsh", name: "DSH", mode: "multi", proto: "OpenAI Chat", keyName: "DSH" },
  { id: "claude-code", name: "Claude Code", mode: "dual", proto: "Anthropic", keyName: "Claude Code" },
  { id: "codex", name: "Codex", mode: "single", proto: "OpenAI Responses", keyName: "Codex" },
];

const GUI_CLIENT_DEFS = [
  {
    id: "trae",
    name: "Trae",
    mode: "gui",
    proto: "自定义模型",
    configPath: "设置 → 模型 → 添加自定义模型",
    keyName: "Trae",
  },
  {
    id: "workbuddy-cn",
    name: "WorkBuddy 国内版",
    mode: "gui",
    proto: "自定义模型",
    configPath: "设置 → 自定义网关 / 模型",
    keyName: "WorkBuddy 国内版",
  },
  {
    id: "workbuddy-intl",
    name: "WorkBuddy 国际版",
    mode: "gui",
    proto: "自定义模型",
    configPath: "设置 → 自定义网关 / 模型",
    keyName: "WorkBuddy 国际版",
  },
] as const;

export const handleClientRoutes: AdminRouteHandler = async ({ req, res, deps, method, sub }) => {
  const ensureClientKey = async (keyName: string, clientId: string) => {
    const existing = deps.keys.getKeyByName(keyName);
    if (existing) return existing;
    const created = await deps.keys.createKey(keyName, clientId);
    return created.summary;
  };

  if (method === "GET" && sub === "/clients") {
    const prefs = deps.config.getClientPrefs();
    const routes = deps.config.listRoutes();
    const firstRoute = routes[0]?.name ?? "";
    const items = [];

    for (const c of CLI_CLIENT_DEFS) {
      const key = deps.keys.getKeyByName(c.keyName);
      const cfgPath = defaultClientConfigPath(c.id);
      const backups = await listClientBackups(cfgPath);
      const pref = prefs[c.id] ?? {};
      items.push({
        id: c.id,
        name: c.name,
        mode: c.mode,
        proto: c.proto,
        configPath: cfgPath,
        keyId: key?.id ?? null,
        keyPrefix: key?.prefix ?? "首次写入时自动生成",
        syncedRoutes: pref.syncedRoutes ?? routes.map((r) => r.name),
        primaryRoute: pref.primaryRoute ?? firstRoute,
        fastRoute: pref.fastRoute ?? firstRoute,
        setAsDefault: pref.setAsDefault ?? false,
        lastBackupPath: backups[0] ?? "",
        connected: backups.length > 0,
      });
    }
    for (const g of GUI_CLIENT_DEFS) {
      const key = deps.keys.getKeyByName(g.keyName);
      items.push({
        id: g.id,
        name: g.name,
        mode: g.mode,
        proto: g.proto,
        configPath: g.configPath,
        keyId: key?.id ?? null,
        keyPrefix: key?.prefix ?? "首次复制时自动生成",
        connected: false,
      });
    }
    sendJson(res, 200, { items, port: deps.listenPort });
    return true;
  }

  const ensureKeyMatch = /^\/clients\/([^/]+)\/ensure-key$/.exec(sub);
  if (method === "POST" && ensureKeyMatch) {
    const cid = decodeURIComponent(ensureKeyMatch[1]);
    const def =
      CLI_CLIENT_DEFS.find((c) => c.id === cid) ?? GUI_CLIENT_DEFS.find((c) => c.id === cid);
    if (!def) throw new CortexError("not_found", `未知客户端: ${cid}`);
    const summary = await ensureClientKey(def.keyName, def.id);
    const key = await deps.keys.revealKey(summary.id);
    if (!key) throw new CortexError("not_found", "未找到密钥明文");
    sendJson(res, 200, { keyId: summary.id, keyPrefix: summary.prefix, key });
    return true;
  }

  const clientPreviewMatch = /^\/clients\/([^/]+)\/(preview-write|write-config)$/.exec(sub);
  if (method === "POST" && clientPreviewMatch) {
    const clientId = clientPreviewMatch[1] as CliClientId;
    const action = clientPreviewMatch[2];
    const def = CLI_CLIENT_DEFS.find((c) => c.id === clientId);
    if (!def) throw new CortexError("invalid_request", `客户端不支持写入本机配置: ${clientId}`);
    const body = await readJsonBody(req);
    const keySummary = await ensureClientKey(def.keyName, def.id);
    const realKey = (await deps.keys.revealKey(keySummary.id)) ?? "";

    const allRoutes = deps.config.listRoutes();
    const routeSet = new Set(allRoutes.map((r) => r.name));
    const syncedNames = Array.isArray(body.syncedRoutes)
      ? body.syncedRoutes.map(String).filter((name) => routeSet.has(name))
      : allRoutes.map((r) => r.name);
    const rawPrimary = typeof body.primaryRoute === "string" ? body.primaryRoute.trim() : "";
    if (rawPrimary && !routeSet.has(rawPrimary)) {
      throw new CortexError("invalid_request", `未知主力路由: ${rawPrimary}`, {
        details: { param: "primaryRoute" },
      });
    }
    const rawFast = typeof body.fastRoute === "string" ? body.fastRoute.trim() : "";
    if (rawFast && !routeSet.has(rawFast)) {
      throw new CortexError("invalid_request", `未知快速路由: ${rawFast}`, {
        details: { param: "fastRoute" },
      });
    }
    const selectedRoutes = [];
    for (const r of allRoutes) {
      if (def.mode === "multi" && !syncedNames.includes(r.name)) continue;
      const targetModels = r.targets
        .map((t) =>
          deps.catalog.peekModel
            ? deps.catalog.peekModel(t.channelId, t.model)
            : deps.catalog.getModelLocal(t.channelId, t.model),
        )
        .filter((m): m is NonNullable<typeof m> => m !== null);
      const outWins = targetModels
        .map((m) => m.context.maxOutputTokens)
        .filter((n): n is number => typeof n === "number" && n > 0);
      const reasoning =
        targetModels.length > 0 ? targetModels.some((m) => m.effort.mode !== "none") : true;
      selectedRoutes.push({
        name: r.name,
        label: r.name,
        contextWindow: (await deps.catalog.computeRouteEffectiveContext(r)) ?? undefined,
        maxOutputTokens: outWins.length ? Math.min(...outWins) : undefined,
        reasoning,
      });
    }

    const prevPref = deps.config.getClientPrefs()[clientId];
    const mergeInput = {
      clientId,
      providerKey: "cortex",
      providerName: "Cortex",
      baseUrl:
        clientId === "claude-code"
          ? `http://127.0.0.1:${deps.listenPort}`
          : `http://127.0.0.1:${deps.listenPort}/v1`,
      apiKey: realKey,
      routes: selectedRoutes,
      previousSyncedRoutes: prevPref?.syncedRoutes,
      primaryRoute: rawPrimary || selectedRoutes[0]?.name || "",
      fastRoute: rawFast || undefined,
      setAsDefault: body.setAsDefault === true,
    };

    if (action === "preview-write") {
      const preview = await previewClientWrite(mergeInput);
      sendJson(res, 200, preview);
    } else {
      const written = await writeClientConfig(mergeInput);
      deps.config.setClientPref(clientId, {
        syncedRoutes: syncedNames,
        primaryRoute: mergeInput.primaryRoute,
        fastRoute: mergeInput.fastRoute,
        setAsDefault: mergeInput.setAsDefault,
        keyId: keySummary.id,
      });
      sendJson(res, 200, written);
    }
    return true;
  }

  const clientRestoreMatch = /^\/clients\/([^/]+)\/restore-backup$/.exec(sub);
  if (method === "POST" && clientRestoreMatch) {
    const clientId = clientRestoreMatch[1];
    const def = CLI_CLIENT_DEFS.find((c) => c.id === clientId);
    if (!def) {
      throw new CortexError("not_found", `未知或不支持配置恢复的客户端: ${clientId}`);
    }
    const result = await restoreClientBackup(def.id);
    sendJson(res, 200, result);
    return true;
  }

  return false;
};
