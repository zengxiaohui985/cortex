import { CortexError } from "@cortex/contracts";

function isIpv4LoopbackOrWildcard(host: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const octets = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b, c, d] = octets;
  return a === 127 || (a === 0 && b === 0 && c === 0 && d === 0);
}

function isIpv6LoopbackOrWildcard(host: string): boolean {
  const zoneIdx = host.indexOf("%");
  const z = zoneIdx >= 0 ? host.slice(0, zoneIdx) : host;
  if (z === "::1" || z === "::" || z === "0:0:0:0:0:0:0:1" || z === "0:0:0:0:0:0:0:0") {
    return true;
  }
  const dotted = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/i.exec(z);
  if (dotted && isIpv4LoopbackOrWildcard(dotted[1])) {
    return true;
  }
  const hexMapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(z);
  if (hexMapped) {
    const hi = parseInt(hexMapped[1], 16);
    const lo = parseInt(hexMapped[2], 16);
    const topByte = (hi >> 8) & 0xff;
    return topByte === 127 || (hi === 0 && lo === 0);
  }
  return false;
}

export function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (!h) return false;
  if (h === "localhost" || h.endsWith(".localhost")) return true;
  return isIpv4LoopbackOrWildcard(h) || isIpv6LoopbackOrWildcard(h);
}

export function assertNotSelfLoopUrl(rawUrl: string, listenPort: number): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new CortexError("invalid_request", `无效的 Base URL: ${rawUrl}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new CortexError("invalid_request", `Base URL 仅支持 http/https: ${rawUrl}`);
  }
  if (parsed.username || parsed.password) {
    throw new CortexError("invalid_request", "禁止在 Base URL 中内嵌用户名或密码");
  }
  const effectivePort = parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80;
  if (isLoopbackHost(parsed.hostname) && effectivePort === listenPort) {
    throw new CortexError(
      "self_loop_detected",
      `禁止 Base URL 指向本机网关监听端口 ${listenPort}（防自环）`,
    );
  }
  return parsed;
}
