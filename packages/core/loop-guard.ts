import { randomBytes } from "node:crypto";
import os from "node:os";

export const CORTEX_HOP_HEADER = "x-cortex-hop";
export const GATEWAY_INSTANCE_ID = randomBytes(8).toString("hex");

/**
 * Known alternative CLI / app / User-Agent tokens mapped to canonical adapter prefixes.
 * Any newly registered `<name>-client` adapter is also discovered dynamically without
 * needing to edit this map.
 */
const EXTRA_TOKEN_ALIASES: Record<string, string[]> = {
  phanthywork: ["aether", "phanthy"],
  "trae-direct": ["trae", "traecli", "traework"],
  minimax: ["mcode", "minimax-code"],
  codex: ["codex-cli", "codex_cli", "codex_cli_rs"],
  lobsterai: ["lobsterai-desktop", "youdao-lobsterai"],
  doubao: ["doubao-cli", "bytedance-doubao"],
};

function normalizeToken(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/-client$/, "")
    .replace(/[^a-z0-9]+/g, "");
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function containsToken(haystack: string, token: string): boolean {
  if (!haystack || !token) return false;
  const re = new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(token)}(?:[^a-z0-9]|$)`, "i");
  return re.test(haystack);
}

/**
 * Dynamically resolve which registered upstream adapters should be skipped for an
 * incoming request to prevent self-recursion (e.g. TRAE -> Cortex -> TRAE).
 *
 * Works with any current or future `<name>-client` adapter without hardcoding a
 * fixed client list.
 */
export function resolveExcludedAdapters(input: {
  clientId?: string;
  userAgent?: string;
  registeredAdapters: Iterable<string>;
}): Set<string> {
  const excluded = new Set<string>();
  const rawClient = typeof input.clientId === "string" ? input.clientId.trim() : "";
  const normClient = rawClient ? normalizeToken(rawClient) : "";
  const ua = typeof input.userAgent === "string" ? input.userAgent.trim() : "";

  if (!normClient && !ua) return excluded;

  for (const adapterId of input.registeredAdapters) {
    // Only match local client adapters (not openai:<providerId>)
    if (!adapterId || adapterId.startsWith("openai:")) continue;
    const base = adapterId.toLowerCase().replace(/-client$/, "");
    const normBase = normalizeToken(base);
    if (!normBase) continue;

    const aliases = EXTRA_TOKEN_ALIASES[base] ?? [];
    const normAliases = aliases.map(normalizeToken);

    // 1. Match explicit key clientId (e.g., "trae", "trae-client", "minimax-code")
    if (
      normClient &&
      (normClient === normBase ||
        normClient === normalizeToken(adapterId) ||
        normAliases.includes(normClient))
    ) {
      excluded.add(adapterId);
      continue;
    }

    // 2. Match User-Agent token boundary (e.g., "codex-cli/0.x", "TRAE/1.2")
    if (ua) {
      const uaTokens = [base, ...aliases];
      if (uaTokens.some((tok) => containsToken(ua, tok))) {
        excluded.add(adapterId);
      }
    }
  }

  return excluded;
}

/**
 * Check whether an inbound request carries our own gateway hop token,
 * indicating a multi-hop proxy loop back into this Cortex instance.
 */
export function hasSelfHop(
  headers: Record<string, string | string[] | undefined>,
  instanceId = GATEWAY_INSTANCE_ID,
): boolean {
  const raw = headers[CORTEX_HOP_HEADER];
  const text = Array.isArray(raw) ? raw.join(",") : String(raw ?? "");
  if (!text) return false;
  return text
    .split(",")
    .map((s) => s.trim())
    .includes(instanceId);
}

export function buildOutboundHopHeader(
  existing?: string,
  instanceId = GATEWAY_INSTANCE_ID,
): string {
  const parts = existing
    ? existing
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : [];
  if (!parts.includes(instanceId)) parts.push(instanceId);
  return parts.join(",");
}

function localHostnames(): Set<string> {
  const hosts = new Set<string>([
    "127.0.0.1",
    "localhost",
    "::1",
    "[::1]",
    "0.0.0.0",
  ]);
  try {
    const nets = os.networkInterfaces();
    for (const entries of Object.values(nets)) {
      if (!entries) continue;
      for (const info of entries) {
        if (info?.address) {
          hosts.add(info.address.toLowerCase());
          if (info.family === "IPv6") hosts.add(`[${info.address.toLowerCase()}]`);
        }
      }
    }
  } catch {
    // ignore OS interface lookup errors
  }
  return hosts;
}

/**
 * Detect whether a provider Base URL points back to this Cortex gateway's own
 * host and listening port.
 */
export function isSelfGatewayUrl(baseUrl: string, gatewayPort: number): boolean {
  if (!baseUrl || !Number.isInteger(gatewayPort) || gatewayPort <= 0) {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    return false;
  }
  const effectivePort = parsed.port
    ? Number(parsed.port)
    : parsed.protocol === "https:"
      ? 443
      : 80;
  if (effectivePort !== gatewayPort) return false;
  const host = parsed.hostname.toLowerCase();
  return localHostnames().has(host);
}
