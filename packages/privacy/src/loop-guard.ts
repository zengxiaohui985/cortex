import { CortexError } from "@cortex/contracts";

function isLoopbackHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "");
  return h === "127.0.0.1" || h === "localhost" || h === "::1";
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
  const effectivePort = parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80;
  if (isLoopbackHost(parsed.hostname) && effectivePort === listenPort) {
    throw new CortexError(
      "self_loop_detected",
      `禁止 Base URL 指向本机网关监听端口 ${listenPort}（防自环）`,
    );
  }
  return parsed;
}
