import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { getPlatformAdapter } from "@cortex/platform";
import { readOwnedPrivateFile } from "../../shared/local-files.ts";

const execFileAsync = promisify(execFile);

function isAllowedLocalUrl(raw: string, requireV1: boolean): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol !== "http:" || !u.port || u.username || u.password) return false;
    const h = u.hostname.toLowerCase();
    if (h !== "127.0.0.1" && h !== "localhost" && h !== "[::1]" && h !== "::1") return false;
    return requireV1 ? u.pathname.replace(/\/+$/, "") === "/v1" && !u.search && !u.hash : (u.pathname === "/" || u.pathname === "") && !u.search && !u.hash;
  } catch {
    return false;
  }
}

function isLocalOrWildcardAddress(addr: string): boolean {
  return (
    addr === "127.0.0.1" ||
    addr === "::1" ||
    addr === "[::1]" ||
    addr === "*" ||
    addr === "0.0.0.0" ||
    addr === "[::]"
  );
}

export function getPhanthyConfigDir(override?: string): string {
  const dir = override || process.env.PHANTHY_CONFIG_DIR || path.join(os.homedir(), ".phanthy-code");
  return dir.normalize("NFC");
}

function parseAccessTokenReadOnly(raw: string): { accessToken: string; expiresAtMs: number } | null {
  let text = raw.trim();
  if (!text) return null;
  if (!text.startsWith("{") && text.length % 2 === 0 && /^[0-9a-fA-F]+$/.test(text)) {
    try {
      text = Buffer.from(text, "hex").toString("utf8").trim();
    } catch {
      return null;
    }
  }
  try {
    const obj = JSON.parse(text) as Record<string, unknown>;
    const inner =
      obj.claudeAiOauth && typeof obj.claudeAiOauth === "object"
        ? (obj.claudeAiOauth as Record<string, unknown>)
        : obj;
    const accessToken =
      typeof inner.accessToken === "string"
        ? inner.accessToken.trim()
        : typeof inner.access_token === "string"
          ? inner.access_token.trim()
          : "";
    if (!accessToken) return null;
    const expRaw = inner.expiresAt ?? inner.expires_at;
    const expiresAtMs =
      typeof expRaw === "number" && Number.isFinite(expRaw)
        ? expRaw > 1e12
          ? expRaw
          : expRaw * 1000
        : 0;
    return { accessToken, expiresAtMs };
  } catch {
    return null;
  }
}

/**
 * Strictly read-only accessToken reader (never refreshes, never writes Keychain or disk).
 * Local claude-sidecar matches JWT `sub` against its own session before auto-swapping/refreshing.
 */
export async function readPhanthyAccessTokenReadOnly(
  configDir: string,
  opts?: { skipKeychain?: boolean },
): Promise<string | null> {
  if (process.env.PHANTHY_CODE_OAUTH_TOKEN?.trim()) {
    return process.env.PHANTHY_CODE_OAUTH_TOKEN.trim();
  }
  const candidates: Array<{ accessToken: string; expiresAtMs: number }> = [];

  const pf = getPlatformAdapter();
  const systemPayloads = await pf.apps.phanthy.readSystemCredentialPayloads(configDir, opts);
  for (const payload of systemPayloads) {
    const parsed = parseAccessTokenReadOnly(payload);
    if (parsed) candidates.push(parsed);
  }

  const credPath = path.join(configDir, ".credentials.json");
  if (existsSync(credPath)) {
    try {
      const raw = await readOwnedPrivateFile(credPath, 256 * 1024);
      const parsed = parseAccessTokenReadOnly(raw);
      if (parsed) candidates.push(parsed);
    } catch {
      // ignore
    }
  }

  candidates.sort((a, b) => b.expiresAtMs - a.expiresAtMs);
  return candidates[0]?.accessToken ?? null;
}

async function readDesktopControlPorts(configDir: string): Promise<Map<number, number>> {
  const map = new Map<number, number>();
  const evFile = path.join(configDir, "desktop", "diagnostics", "desktop-sidecar-events.jsonl");
  if (!existsSync(evFile)) return map;
  try {
    const fh = await fs.open(evFile, "r");
    try {
      const st = await fh.stat();
      const maxRead = Math.min(st.size, 8 * 1024 * 1024);
      const start = Math.max(0, st.size - maxRead);
      const buf = Buffer.alloc(maxRead);
      await fh.read(buf, 0, maxRead, start);
      const lines = buf.toString("utf8").split(/\r?\n/);
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line) as {
            type?: string;
            sidecarPid?: number;
            port?: number;
            event?: { type?: string; sidecarPid?: number; port?: number };
          };
          const ev = parsed.event && typeof parsed.event === "object" ? parsed.event : parsed;
          if (
            ev.type === "server_ready" &&
            typeof ev.sidecarPid === "number" &&
            typeof ev.port === "number"
          ) {
            map.set(ev.sidecarPid, ev.port);
          }
        } catch {
          // ignore partial line
        }
      }
    } finally {
      await fh.close();
    }
  } catch {
    // ignore
  }
  return map;
}

async function probeGatewayRole(
  port: number,
  fetchImpl: typeof fetch,
): Promise<"model" | "legacy-model" | "computer-use" | "unknown"> {
  try {
    const [r1, r2] = await Promise.all([
      fetchImpl(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "GET",
        redirect: "error",
        signal: AbortSignal.timeout(1_500),
      }),
      fetchImpl(`http://127.0.0.1:${port}/desktop/phanthy-token`, {
        method: "OPTIONS",
        redirect: "error",
        signal: AbortSignal.timeout(1_500),
      }),
    ]);
    const b1 = (await r1.text().catch(() => "")).slice(0, 64);
    const b2 = (await r2.text().catch(() => "")).slice(0, 64);
    if (r1.status === 404 && !b1 && r2.status === 405 && !b2) return "model";
    if (r1.status === 404 && !b1 && r2.status === 404 && !b2) return "legacy-model";
    if (r1.status === 403 && b1.includes("Forbidden") && r2.status === 403) return "computer-use";
    return "unknown";
  } catch {
    return "unknown";
  }
}

export class PhanthyGatewayDiscovery {
  private readonly configDir: string;
  private readonly fetchImpl: typeof fetch;
  private readonly overrideUrl?: string;
  private readonly overrideControlUrl?: string;
  private cached: { url: string; at: number } | null = null;
  private cachedControl: { url: string; at: number } | null = null;

  constructor(opts: {
    configDir: string;
    fetchImpl?: typeof fetch;
    gatewayUrl?: string;
    controlUrl?: string;
  }) {
    this.configDir = opts.configDir;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.overrideUrl = opts.gatewayUrl;
    this.overrideControlUrl = opts.controlUrl;
  }

  invalidate(): void {
    this.cached = null;
    this.cachedControl = null;
  }

  private async probeControlPort(port: number): Promise<boolean> {
    try {
      const res = await this.fetchImpl(`http://127.0.0.1:${port}/api/cli/auth/status`, {
        method: "GET",
        redirect: "error",
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(1_500),
      });
      if (!res.ok) return false;
      const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      return Boolean(json && typeof json.auth === "object" && json.auth !== null);
    } catch {
      return false;
    }
  }

  async resolveControlUrl(opts?: { force?: boolean }): Promise<string | null> {
    const envUrl = this.overrideControlUrl || process.env.PHANTHY_CONTROL_URL;
    if (envUrl) {
      const cleaned = envUrl.replace(/\/+$/, "");
      if (isAllowedLocalUrl(cleaned, false)) return cleaned;
    }
    if (!opts?.force && this.cachedControl && Date.now() - this.cachedControl.at < 30_000) {
      return this.cachedControl.url;
    }

    const controlPorts = await readDesktopControlPorts(this.configDir);
    const listeners = await getPlatformAdapter().apps.phanthy.listSidecarListeningPorts();
    const localListeners = listeners.filter((l) => isLocalOrWildcardAddress(l.address));
    const preferredPorts: number[] = [];
    const fallbackPorts: number[] = [];
    for (const l of localListeners) {
      if (controlPorts.get(l.pid) === l.port) {
        preferredPorts.push(l.port);
      } else {
        fallbackPorts.push(l.port);
      }
    }
    const candidates = [...new Set([...preferredPorts, ...fallbackPorts])].slice(0, 8);
    if (candidates.length === 0) return null;

    for (const port of candidates) {
      if (await this.probeControlPort(port)) {
        const url = `http://127.0.0.1:${port}`;
        this.cachedControl = { url, at: Date.now() };
        return url;
      }
    }
    return null;
  }

  async resolve(opts?: { force?: boolean }): Promise<string | null> {
    const envUrl = this.overrideUrl || process.env.PHANTHY_GATEWAY_URL;
    if (envUrl) {
      const cleaned = envUrl.replace(/\/+$/, "");
      if (isAllowedLocalUrl(cleaned, true)) return cleaned;
    }
    if (!opts?.force && this.cached && Date.now() - this.cached.at < 30_000) {
      return this.cached.url;
    }

    const controlPorts = await readDesktopControlPorts(this.configDir);
    const listeners = await getPlatformAdapter().apps.phanthy.listSidecarListeningPorts();
    const candidates = listeners
      .filter((l) => {
        if (!isLocalOrWildcardAddress(l.address)) return false;
        const ctrlPort = controlPorts.get(l.pid);
        if (ctrlPort && ctrlPort === l.port) return false;
        return true;
      })
      .map((l) => l.port);
    const uniquePorts = [...new Set(candidates)].slice(0, 8);
    if (uniquePorts.length === 0) return null;

    const probed = await Promise.all(
      uniquePorts.map(async (port) => ({
        port,
        role: await probeGatewayRole(port, this.fetchImpl),
      })),
    );
    const modelPort = probed.find((p) => p.role === "model");
    if (modelPort) {
      const url = `http://127.0.0.1:${modelPort.port}/v1`;
      this.cached = { url, at: Date.now() };
      return url;
    }
    const legacy = probed.filter((p) => p.role === "legacy-model");
    if (legacy.length === 1 && uniquePorts.length === 1) {
      const url = `http://127.0.0.1:${legacy[0].port}/v1`;
      this.cached = { url, at: Date.now() };
      return url;
    }
    return null;
  }
}

let cachedVersion: string | null = null;
export async function detectPhanthyClientVersion(): Promise<string> {
  if (cachedVersion) return cachedVersion;
  const pf = getPlatformAdapter();
  const bins = [
    process.env.CORTEX_PHANTHY_CODEO,
    ...pf.apps.phanthy.getCodeoBinCandidates(),
  ].filter((x): x is string => Boolean(x));

  for (const bin of bins) {
    if (path.isAbsolute(bin) && !existsSync(bin)) continue;
    try {
      const inv = pf.cli.resolveCommandInvocation(bin, ["--version"]);
      const { stdout } = await execFileAsync(inv.command, inv.args, {
        timeout: 2_500,
        windowsHide: inv.windowsHide,
        ...(inv.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      });
      const m = /(\d+\.\d+\.\d+)/.exec(stdout);
      if (m) {
        cachedVersion = m[1];
        return cachedVersion;
      }
    } catch {
      // try next
    }
  }
  return "0.2.21";
}
