#!/usr/bin/env node
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { getPlatformAdapter, type ServiceContext } from "@cortex/platform";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DATA_DIR = join(ROOT, "data");
const LOG_PATH = join(DATA_DIR, "service.log");
const ENTRY = join(ROOT, "apps", "gateway", "src", "main.ts");

function configuredPort(): number {
  const raw = process.env.CORTEX_PORT?.trim();
  if (raw) {
    const parsed = Number(raw);
    if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) return parsed;
  }
  const dbPath = join(DATA_DIR, "cortex.db");
  if (existsSync(dbPath)) {
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      const row = db
        .prepare("SELECT value FROM settings WHERE key = 'listen_address'")
        .get() as { value?: string } | undefined;
      if (row?.value) {
        const m = /:(\d+)$/.exec(row.value.trim());
        if (m) {
          const parsed = Number(m[1]);
          if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) return parsed;
        }
      }
    } catch {
      // ignore unreadable DB and fall back to default port
    } finally {
      try {
        db?.close();
      } catch {
        // ignore
      }
    }
  }
  return 3425;
}

async function probeHealth(port: number): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/healthz`, {
      signal: AbortSignal.timeout(2500),
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function waitHealthy(port: number, timeoutMs = 8000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await probeHealth(port)) return true;
    await new Promise((r) => setTimeout(r, 350));
  }
  return false;
}

const pf = getPlatformAdapter();
const nodeBin = pf.cli.resolveNodeBinary();
const ctx: ServiceContext = {
  root: ROOT,
  dataDir: DATA_DIR,
  logPath: LOG_PATH,
  entry: ENTRY,
  port: configuredPort(),
  nodeBin,
  pathEnv: pf.cli.buildServicePathEnv(nodeBin),
  probeHealth,
  waitHealthy,
};

const COMMANDS: Record<string, (serviceCtx: ServiceContext) => Promise<void>> = {
  install: async (serviceCtx) => {
    if (!existsSync(serviceCtx.entry)) {
      throw new Error(`Entry file not found: ${serviceCtx.entry}`);
    }
    mkdirSync(serviceCtx.dataDir, { recursive: true });
    await pf.service.install(serviceCtx);
  },
  uninstall: (serviceCtx) => pf.service.uninstall(serviceCtx),
  restart: (serviceCtx) => pf.service.restart(serviceCtx),
  stop: (serviceCtx) => pf.service.stop(serviceCtx),
  status: (serviceCtx) => pf.service.status(serviceCtx),
};

const cmd = process.argv[2] || "status";
const handler = Object.hasOwn(COMMANDS, cmd) ? COMMANDS[cmd] : undefined;
if (!handler) {
  console.error("Usage: node scripts/service.ts <install|uninstall|restart|stop|status>");
  process.exit(1);
}
await handler(ctx);
process.exit(0);
