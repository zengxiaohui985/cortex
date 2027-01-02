import { existsSync } from "node:fs";
import { CortexError, type ModelDescriptor, type RouteAlias } from "@cortex/contracts";
import { computeAdvertisedLimits } from "@cortex/control-plane";
import {
  defaultClientConfigPath,
  listClientBackups,
  previewClientWrite,
  restoreClientBackup,
  writeClientConfig,
  type CliClientId,
  type ClientMergeInput,
  type ClientRouteItem,
} from "@cortex/platform";
import type { ClientSyncPref } from "@cortex/storage";
import { readJsonBody, sendJson, type AdminApiDeps, type AdminRouteHandler } from "./context.ts";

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

function resolveClientConfigPath(deps: AdminApiDeps, clientId: CliClientId): string {
  return deps.clientConfigPaths?.[clientId] ?? defaultClientConfigPath(clientId);
}

async function ensureClientKey(deps: AdminApiDeps, keyName: string, clientId: string) {
  const existing = deps.keys.getKeyByName(keyName);
  if (existing) return existing;
  const created = await deps.keys.createKey(keyName, clientId);
  return created.summary;
}

async function resolveRouteTargetModels(
  deps: AdminApiDeps,
  targets: RouteAlias["targets"],
  cache: Map<string, ModelDescriptor | null>,
): Promise<ModelDescriptor[]> {
  const models: ModelDescriptor[] = [];
  for (const t of targets) {
    const setting = deps.config.getChannelSetting(t.channelId);
    if (!setting || !setting.enabled) continue;
    if (!deps.registry.get(t.channelId) && !deps.registry.getAdmin(t.channelId)) continue;
    const cacheKey = `${t.channelId}\u0000${t.model}`;
    let m = cache.get(cacheKey);
    if (m === undefined) {
      m = deps.catalog.getModelLocal(t.channelId, t.model);
      if (!m || m.context.contextTokens === null) {
        try {
          const fetched = await Promise.race([
            deps.catalog.getModel(t.channelId, t.model),
            new Promise<null>((resolve) => setTimeout(() => resolve(null), 1500)),
          ]);
          if (fetched) m = fetched;
        } catch {
          // Offline/unauthenticated channel during config sync; keep local fallback
        }
      }
      cache.set(cacheKey, m);
    }
    if (m) models.push(m);
  }
  return models;
}

async function buildSelectedClientRoutes(
  deps: AdminApiDeps,
  allRoutes: RouteAlias[],
  mode: "multi" | "dual" | "single",
  syncedNames: string[],
  modelCache: Map<string, ModelDescriptor | null>,
): Promise<ClientRouteItem[]> {
  const selectedRoutes: ClientRouteItem[] = [];
  for (const r of allRoutes) {
    if (mode === "multi" && !syncedNames.includes(r.name)) continue;
    const targetModels = await resolveRouteTargetModels(deps, r.targets, modelCache);
    const limits = computeAdvertisedLimits(targetModels);
    const reasoning = targetModels.length > 0 ? limits.reasoning : true;
    const reasoningEfforts =
      targetModels.length > 0 && reasoning
        ? [
            ...(targetModels.some(
              (m) =>
                m.effort.mode === "mapped" && m.effort.cells.off?.exact && m.effort.cells.off.value !== null,
            )
              ? ["none"]
              : []),
            ...limits.reasoning_efforts,
          ]
        : undefined;
    selectedRoutes.push({
      name: r.name,
      label: r.name,
      contextWindow: limits.context_window,
      maxOutputTokens: limits.max_output_tokens,
      reasoning,
      ...(reasoningEfforts ? { reasoningEfforts } : {}),
    });
  }
  return selectedRoutes;
}

function buildMergeInput(
  deps: AdminApiDeps,
  clientId: CliClientId,
  apiKey: string,
  selectedRoutes: ClientRouteItem[],
  previousSyncedRoutes: string[] | undefined,
  primaryRoute: string,
  fastRoute: string | undefined,
  setAsDefault: boolean,
): ClientMergeInput {
  const configPathOverride = deps.clientConfigPaths?.[clientId];
  return {
    clientId,
    ...(configPathOverride ? { configPathOverride } : {}),
    providerKey: "cortex",
    providerName: "Cortex",
    baseUrl:
      clientId === "claude-code"
        ? `http://127.0.0.1:${deps.listenPort}`
        : `http://127.0.0.1:${deps.listenPort}/v1`,
    apiKey,
    routes: selectedRoutes,
    previousSyncedRoutes,
    primaryRoute,
    fastRoute,
    setAsDefault: Boolean(setAsDefault && primaryRoute),
  };
}

export interface ClientSyncOutcome {
  syncedClients: CliClientId[];
  warnings: string[];
  errors: string[];
}

export async function syncConnectedCliClients(
  deps: AdminApiDeps,
  opts?: { renamedRoute?: { from: string; to: string }; removedRoute?: string },
): Promise<ClientSyncOutcome> {
  const prefs = deps.config.getClientPrefs();
  const allRoutes = deps.config.listRoutes().filter((r) => r.enabled);
  const validRouteSet = new Set(allRoutes.map((r) => r.name));
  const modelCache = new Map<string, ModelDescriptor | null>();
  const syncedClients: CliClientId[] = [];
  const warnings: string[] = [];
  const errors: string[] = [];

  for (const def of CLI_CLIENT_DEFS) {
    const prevPref = prefs[def.id];
    if (!prevPref) continue;

    const prevSyncedRaw = prevPref.syncedRoutes ?? [];
    let nextSynced = [...prevSyncedRaw];
    let nextPrimary = prevPref.primaryRoute ?? "";
    let nextFast = prevPref.fastRoute;
    let prefChanged = false;

    if (opts?.renamedRoute && opts.renamedRoute.from !== opts.renamedRoute.to) {
      const { from, to } = opts.renamedRoute;
      if (nextSynced.includes(from)) {
        nextSynced = [...new Set(nextSynced.map((n) => (n === from ? to : n)))];
        prefChanged = true;
      }
      if (nextPrimary === from) {
        nextPrimary = to;
        prefChanged = true;
      }
      if (nextFast === from) {
        nextFast = to;
        prefChanged = true;
      }
    }
    if (opts?.removedRoute) {
      const removed = opts.removedRoute;
      if (nextSynced.includes(removed)) {
        nextSynced = nextSynced.filter((n) => n !== removed);
        prefChanged = true;
      }
      if (nextPrimary === removed) {
        nextPrimary = "";
        prefChanged = true;
      }
      if (nextFast === removed) {
        nextFast = undefined;
        prefChanged = true;
      }
    }

    const filteredSynced = nextSynced.filter((name) => validRouteSet.has(name));
    if (filteredSynced.length !== nextSynced.length) {
      nextSynced = filteredSynced;
      prefChanged = true;
    }
    if (nextPrimary && !validRouteSet.has(nextPrimary)) {
      nextPrimary = "";
      prefChanged = true;
    }
    if (def.mode === "multi" && nextPrimary && !nextSynced.includes(nextPrimary)) {
      nextPrimary = "";
      prefChanged = true;
    }
    if (nextFast && !validRouteSet.has(nextFast)) {
      nextFast = undefined;
      prefChanged = true;
    }

    const fallbackPrimary =
      def.mode === "multi" ? (nextSynced[0] || "") : (nextSynced[0] || allRoutes[0]?.name || "");
    const updatedPref: ClientSyncPref = {
      syncedRoutes: nextSynced,
      primaryRoute: nextPrimary || fallbackPrimary,
      fastRoute: nextFast,
      setAsDefault: Boolean(prevPref.setAsDefault),
      keyId: prevPref.keyId,
    };

    const cfgPath = resolveClientConfigPath(deps, def.id);
    if (!existsSync(cfgPath)) {
      if (prefChanged) {
        deps.config.setClientPref(def.id, updatedPref);
      }
      continue;
    }

    try {
      const keySummary = await ensureClientKey(deps, def.keyName, def.id);
      const realKey = (await deps.keys.revealKey(keySummary.id)) ?? "";
      const selectedRoutes = await buildSelectedClientRoutes(
        deps,
        allRoutes,
        def.mode,
        nextSynced,
        modelCache,
      );
      const resolvedPrimary =
        def.mode === "multi"
          ? updatedPref.primaryRoute && selectedRoutes.some((r) => r.name === updatedPref.primaryRoute)
            ? updatedPref.primaryRoute
            : selectedRoutes[0]?.name || ""
          : updatedPref.primaryRoute || selectedRoutes[0]?.name || "";
      const mergeInput = buildMergeInput(
        deps,
        def.id,
        realKey,
        selectedRoutes,
        prevSyncedRaw,
        resolvedPrimary,
        updatedPref.fastRoute,
        Boolean(updatedPref.setAsDefault && resolvedPrimary),
      );
      const written = await writeClientConfig(mergeInput);
      // Persist updated prefs ONLY after disk write succeeds so failed writes keep
      // previousSyncedRoutes intact for cleanup on the next successful sync.
      deps.config.setClientPref(def.id, {
        ...updatedPref,
        primaryRoute: mergeInput.primaryRoute,
        keyId: keySummary.id,
      });
      syncedClients.push(def.id);
      if (written.warnings?.length) {
        for (const w of written.warnings) warnings.push(`[${def.name}] ${w}`);
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      errors.push(`${def.name}: ${msg}`);
    }
  }

  return { syncedClients, warnings, errors };
}

export const handleClientRoutes: AdminRouteHandler = async ({ req, res, deps, method, sub }) => {

  if (method === "GET" && sub === "/clients") {
    const prefs = deps.config.getClientPrefs();
    const routes = deps.config.listRoutes().filter((r) => r.enabled);
    const firstRoute = routes[0]?.name ?? "";
    const items = [];

    for (const c of CLI_CLIENT_DEFS) {
      const key = deps.keys.getKeyByName(c.keyName);
      const cfgPath = resolveClientConfigPath(deps, c.id);
      const backups = await listClientBackups(cfgPath);
      const savedPref = prefs[c.id];
      const pref = savedPref ?? {};
      items.push({
        id: c.id,
        name: c.name,
        mode: c.mode,
        proto: c.proto,
        configPath: cfgPath,
        keyId: key?.id ?? null,
        keyPrefix: key?.prefix ?? "首次写入时自动生成",
        keyEnabled: key ? key.enabled : null,
        syncedRoutes: pref.syncedRoutes ?? routes.map((r) => r.name),
        primaryRoute: pref.primaryRoute ?? firstRoute,
        fastRoute: pref.fastRoute ?? firstRoute,
        setAsDefault: pref.setAsDefault ?? false,
        lastBackupPath: backups[0] ?? "",
        connected: existsSync(cfgPath) && (Boolean(savedPref) || backups.length > 0),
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
        keyEnabled: key ? key.enabled : null,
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
    const summary = await ensureClientKey(deps, def.keyName, def.id);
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
    const keySummary = await ensureClientKey(deps, def.keyName, def.id);
    const realKey = (await deps.keys.revealKey(keySummary.id)) ?? "";

    const allRoutes = deps.config.listRoutes().filter((r) => r.enabled);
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
    const modelCache = new Map<string, ModelDescriptor | null>();
    const selectedRoutes = await buildSelectedClientRoutes(
      deps,
      allRoutes,
      def.mode,
      syncedNames,
      modelCache,
    );

    const prevPref = deps.config.getClientPrefs()[clientId];
    const resolvedPrimary =
      def.mode === "multi"
        ? rawPrimary && syncedNames.includes(rawPrimary)
          ? rawPrimary
          : selectedRoutes[0]?.name || ""
        : rawPrimary || selectedRoutes[0]?.name || "";
    const mergeInput = buildMergeInput(
      deps,
      clientId,
      realKey,
      selectedRoutes,
      prevPref?.syncedRoutes,
      resolvedPrimary,
      rawFast || undefined,
      body.setAsDefault === true,
    );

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
    const result = await restoreClientBackup(def.id, deps.clientConfigPaths?.[def.id]);
    sendJson(res, 200, result);
    return true;
  }

  return false;
};
