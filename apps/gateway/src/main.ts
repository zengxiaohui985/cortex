import { randomBytes } from "node:crypto";
import path from "node:path";
import { CHANNEL_CATALOG, createDefaultRegistry } from "@cortex/backends";
import { CheckinService, ModelCatalogService, QuotaService } from "@cortex/control-plane";
import { computeQuotaScore } from "@cortex/contracts";
import { RoutingPipeline } from "@cortex/orchestrator";
import { assertSupportedPlatform, type CliClientId, EnvelopeSecretStore, MemorySecretStore } from "@cortex/platform";
import {
  ApiKeyStore,
  CheckinStore,
  ConfigStore,
  ErrorLogger,
  openCortexDatabase,
  RequestStore,
} from "@cortex/storage";
import { createGatewayServer } from "./http-server.ts";

export interface StartedGateway {
  port: number;
  host: string;
  adminSession: string;
  url: string;
  close(): Promise<void>;
}

function parseConfiguredPort(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  const match = /:(\d{1,5})$/.exec(trimmed) ?? /^(\d{1,5})$/.exec(trimmed);
  if (!match) return null;
  const p = Number(match[1]);
  return Number.isInteger(p) && p >= 1 && p <= 65535 ? p : null;
}

export async function startCortexGateway(opts?: {
  host?: string;
  port?: number;
  dataDir?: string;
  dbPath?: string;
  useMemorySecrets?: boolean;
  requireApiKey?: boolean;
  enableAutoCheckinScheduler?: boolean;
  clientConfigPaths?: Partial<Record<CliClientId, string>>;
}): Promise<StartedGateway> {
  // 1. OS guard (darwin + win32 only)
  assertSupportedPlatform();

  const dataDir = opts?.dataDir || process.env.CORTEX_DATA_DIR || path.resolve(import.meta.dirname, "../../../data");
  const dbPath = opts?.dbPath || path.join(dataDir, "cortex.sqlite");
  const host = opts?.host || process.env.CORTEX_HOST || "127.0.0.1";
  const normalizedHost = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  const isStrictLoopback =
    normalizedHost === "127.0.0.1" || normalizedHost === "::1" || normalizedHost === "localhost";
  if (!isStrictLoopback && opts?.requireApiKey === false) {
    throw new Error("禁止在非本机回环地址上关闭 API Key 鉴权 (requireApiKey=false)");
  }

  // 2. SecretStore
  const secrets = opts?.useMemorySecrets
    ? new MemorySecretStore()
    : new EnvelopeSecretStore(path.join(dataDir, "secrets.vault"));
  const secretOk = await secrets.healthCheck();
  if (!secretOk) {
    throw new Error("SecretStore 自检失败，拒绝启动");
  }

  // 3. SQLite 10 core tables + structured rotating error logger
  const db = openCortexDatabase(dbPath);
  const errorLogger =
    dbPath !== ":memory:" ? new ErrorLogger(path.join(dataDir, "logs", "errors.jsonl")) : null;
  const logError = errorLogger ? (rec: Parameters<ErrorLogger["log"]>[0]) => errorLogger.log(rec) : undefined;
  const config = new ConfigStore(db);
  const envPort = process.env.CORTEX_PORT ? parseConfiguredPort(process.env.CORTEX_PORT) : null;
  const dbPort = parseConfiguredPort(config.getListenAddress());
  const requestedPort = opts?.port ?? envPort ?? dbPort ?? 3425;
  const keys = new ApiKeyStore(db, secrets);
  const checkinStore = new CheckinStore(db);
  const requests = new RequestStore(db);

  // 4. Channel registry
  const openAIInstances = config.listOpenAIInstances().map((x) => ({
    id: x.id,
    name: x.name,
    baseUrl: x.baseUrl,
    keyRef: x.keyRef,
    effortFieldPath: x.effortFieldPath,
    defaultContextTokens: x.defaultContextTokens,
  }));
  let checkinRef: CheckinService | null = null;
  const registry = createDefaultRegistry(secrets, openAIInstances, {
    dataDir,
    codexOpts: {
      sandboxMode: () => config.getSandboxSettings().mode,
      networkAccess: () => config.getSandboxSettings().networkAccess,
    },
    workbuddyCnOpts: {
      onCloudAuthorized: () => {
        if (!checkinRef) return;
        const ch = config.getChannelSetting("workbuddy-cn");
        const action = ch?.enabled && ch.autoCheckin ? "claim" : "status";
        void checkinRef.runForChannel("workbuddy-cn", { action }).catch((e: unknown) => {
          logError?.({
            source: "checkin",
            channelId: "workbuddy-cn",
            errorCode: "checkin_failed",
            message: e instanceof Error ? e.message : String(e),
            stack: e instanceof Error ? e.stack : undefined,
          });
        });
      },
    },
    workbuddyIntlOpts: {
      onCloudAuthorized: () => {
        if (!checkinRef) return;
        const ch = config.getChannelSetting("workbuddy-intl");
        const action = ch?.enabled && ch.autoCheckin ? "claim" : "status";
        void checkinRef.runForChannel("workbuddy-intl", { action }).catch((e: unknown) => {
          logError?.({
            source: "checkin",
            channelId: "workbuddy-intl",
            errorCode: "checkin_failed",
            message: e instanceof Error ? e.message : String(e),
            stack: e instanceof Error ? e.stack : undefined,
          });
        });
      },
    },
  });

  // 5. Control plane services
  const catalog = new ModelCatalogService(registry, config);
  const checkin = new CheckinService(registry, config, checkinStore);
  checkinRef = checkin;
  const quota = new QuotaService(registry);

  // 6. Routing pipeline (L4)
  const pipeline = new RoutingPipeline({
    registry,
    catalog,
    config,
    requests,
    onError: logError,
    getQuotaScore: async (channelId) => {
      try {
        const q = await Promise.race([
          quota.getQuota(channelId),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 120)),
        ]);
        return q ? computeQuotaScore(q) : 0.5;
      } catch {
        return 0.5;
      }
    },
  });

  // 7. Admin session token
  const adminSession = randomBytes(32).toString("hex");
  const adminRootAbs = path.resolve(import.meta.dirname, "../../admin");

  const adminDeps = {
    adminSession,
    listenPort: requestedPort,
    registry,
    channelCatalog: CHANNEL_CATALOG,
    onRegisterOpenAI: (cfg: {
      id: string;
      name: string;
      baseUrl: string;
      keyRef: string | null;
      effortFieldPath: string;
      defaultContextTokens: number | null;
    }) => {
      registry.registerOpenAIInstance(cfg, secrets);
    },
    onUnregisterChannel: (id: string) => {
      registry.unregister(id);
    },
    config,
    keys,
    requests,
    catalog,
    checkin,
    quota,
    pipeline,
    secrets,
    probeCache: new Map<string, { ok: boolean; latencyMs: number; checkedAt: number }>(),
    clientConfigPaths: opts?.clientConfigPaths,
    adminRootAbs,
  };

  const server = createGatewayServer({
    adminRootAbs,
    adminDeps,
    requireApiKey: opts?.requireApiKey,
    onError: logError,
  });

  try {
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        server.off("error", onError);
        reject(err);
      };
      server.once("error", onError);
      server.listen(requestedPort, host, () => {
        server.off("error", onError);
        resolve();
      });
    });
  } catch (err) {
    await registry.closeAll().catch(() => {});
    try {
      db.close();
    } catch {
      // ignore close errors during startup rollback
    }
    throw err;
  }

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : requestedPort;
  adminDeps.listenPort = actualPort;

  // Start per-channel one-shot auto-checkin timers & warm channel caches in production daemon
  const shouldScheduleCheckin =
    opts?.enableAutoCheckinScheduler ?? (dbPath !== ":memory:" && opts?.port !== 0);
  if (shouldScheduleCheckin) {
    checkin.startScheduler();
  } else {
    checkin.ensureDailyPlan();
  }

  let warmupTimer: ReturnType<typeof setTimeout> | null = null;
  if (dbPath !== ":memory:" && opts?.port !== 0) {
    warmupTimer = setTimeout(() => {
      warmupTimer = null;
      const added = config.listAddedChannels();
      const configuredChannels = new Set(config.listModelOverrides().map((ov) => ov.backendId));
      void Promise.allSettled(
        added.flatMap((row) => {
          const admin = registry.getAdmin(row.channelId);
          return [
            admin?.getAuthStatus(),
            quota.getQuota(row.channelId),
            admin?.getExtraStatus?.(),
            configuredChannels.has(row.channelId)
              ? catalog.listCatalogForChannel(row.channelId)
              : undefined,
          ].filter(Boolean);
        }),
      );
    }, 50);
    warmupTimer.unref?.();
  }

  let closePromise: Promise<void> | null = null;
  return {
    port: actualPort,
    host,
    adminSession,
    url: `http://${host}:${actualPort}`,
    close: () => {
      if (closePromise) return closePromise;
      closePromise = (async () => {
        if (warmupTimer) {
          clearTimeout(warmupTimer);
          warmupTimer = null;
        }
        checkin.stopScheduler();
        await registry.closeAll();
        server.closeAllConnections?.();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        db.close();
      })();
      return closePromise;
    },
  };
}

// Run when invoked directly via `node apps/gateway/src/main.ts`
const isEntry =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename);
if (isEntry) {
  const processDataDir = process.env.CORTEX_DATA_DIR || path.resolve(import.meta.dirname, "../../../data");
  const processErrorLogger = new ErrorLogger(path.join(processDataDir, "logs", "errors.jsonl"));
  process.on("unhandledRejection", (reason) => {
    processErrorLogger.log({
      source: "process",
      errorCode: "unhandled_rejection",
      message: reason instanceof Error ? reason.message : String(reason),
      stack: reason instanceof Error ? reason.stack : undefined,
    });
  });
  process.on("uncaughtException", (err) => {
    processErrorLogger.log({
      source: "process",
      errorCode: "uncaught_exception",
      message: err.message,
      stack: err.stack,
    });
  });
  startCortexGateway()
    .then((gw) => {
      console.log(`Cortex gateway listening on ${gw.url} (admin: ${gw.url}/admin)`);
      const shutdown = () => {
        void gw.close().finally(() => process.exit(0));
        setTimeout(() => process.exit(0), 5_000).unref();
      };
      process.on("SIGINT", shutdown);
      process.on("SIGTERM", shutdown);
    })
    .catch((err) => {
      console.error("Failed to start Cortex gateway:", err);
      process.exit(1);
    });
}
