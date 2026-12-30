import { createHash, createHmac, randomUUID } from "node:crypto";
import path from "node:path";
import { CortexError } from "@cortex/contracts";
import { getPlatformAdapter } from "@cortex/platform";
import { readOwnedPrivateFile } from "../../shared/local-files.ts";

const BROWSER_SECRET_KEY = "client-connection/browser-session";
const COOKIE_PREFIX = "dsh-auth-";
const COOKIE_VERSION = 1;
const COOKIE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_EVENTS_PAGE_LOOPS = 10;
const EVENTS_PAGE_MESSAGES = 100;

function b64url(input: Buffer | string): string {
  return Buffer.from(input).toString("base64url");
}

function decodeB64urlStrict(value: string): Buffer | null {
  if (!/^[A-Za-z0-9_-]*$/u.test(value) || value.length % 4 === 1) return null;
  const pad = "=".repeat((4 - (value.length % 4)) % 4);
  const buf = Buffer.from(value.replaceAll("-", "+").replaceAll("_", "/") + pad, "base64");
  return buf.toString("base64url") === value ? buf : null;
}

/**
 * Extracts ONLY the `client-connection/browser-session` signing secret from
 * `dsh-profile/.credentials.yaml`. Never reads `mcpBridgeSecret` or other keys.
 */
export function parseLobsterAIDshCookieSecret(yamlText: string): string | null {
  const lines = yamlText.split(/\r?\n/u);
  let inTargetRecord = false;
  let recordIndent = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!inTargetRecord) {
      const m = /^(\s*)([^:\s][^:]*):\s*$/u.exec(line);
      if (m && m[2].trim() === BROWSER_SECRET_KEY) {
        inTargetRecord = true;
        recordIndent = m[1].length;
      }
      continue;
    }
    if (!line.trim()) continue;
    const indent = line.length - line.trimStart().length;
    if (indent <= recordIndent) break;
    const sm = /^\s+secret:\s*["']?([A-Za-z0-9_-]+)["']?\s*$/u.exec(line);
    if (sm) {
      const buf = decodeB64urlStrict(sm[1]);
      return buf && buf.byteLength === 32 ? sm[1] : null;
    }
  }
  return null;
}

export function buildLobsterAIDshBrowserCookie(
  port: number,
  secretBase64Url: string,
  nowMs: number = Date.now(),
  ttlMs: number = COOKIE_TTL_MS,
): { cookieHeader: string; expiresAt: number } {
  const secret = decodeB64urlStrict(secretBase64Url);
  if (!secret || secret.byteLength !== 32) {
    throw new CortexError("channel_unavailable", "LobsterAI 本地会话签名密钥格式无效", {
      httpStatus: 503,
    });
  }
  const authority = `127.0.0.1:${port}`;
  const expiresAt = nowMs + ttlMs;
  const payload = { version: COOKIE_VERSION, authority, issuedAt: nowMs, expiresAt };
  const body = b64url(Buffer.from(JSON.stringify(payload), "utf8"));
  const sig = b64url(createHmac("sha256", secret).update(body).digest());
  const cookieName = COOKIE_PREFIX + b64url(createHash("sha256").update(authority).digest());
  return { cookieHeader: `${cookieName}=v1.${body}.${sig}`, expiresAt };
}

function sleepWithSignal(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason ?? new Error("aborted"));
      return;
    }
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = () => {
      cleanup();
      reject(signal.reason ?? new Error("aborted"));
    };
    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function dshTurnEndError(reason: unknown): string | null {
  if (!reason || typeof reason !== "object") return null;
  const r = reason as { kind?: string; error?: unknown };
  if (r.kind !== "error") return null;
  if (typeof r.error === "string" && r.error.trim()) return r.error.trim();
  if (r.error && typeof r.error === "object") {
    const e = r.error as { message?: string; code?: string };
    if (typeof e.message === "string" && e.message.trim()) return e.message.trim();
    if (typeof e.code === "string" && e.code.trim()) return e.code.trim();
  }
  return "LobsterAI 初始化会话失败";
}

export interface LobsterAIDshRpcOptions {
  dataDir: string;
  fetchImpl?: typeof fetch;
  readPrivateFile?: (file: string, max?: number) => Promise<string>;
  readSecret?: () => Promise<string>;
  listCandidatePorts?: () => Promise<number[]>;
  excludePorts?: number[];
  fixedPort?: number;
}

export class LobsterAIDshRpcClient {
  private readonly opts: LobsterAIDshRpcOptions;
  private secretB64: string | null = null;
  private readonly cookieCache = new Map<number, { cookieHeader: string; expiresAt: number }>();
  private cachedPort: { port: number; until: number } | null = null;

  constructor(opts: LobsterAIDshRpcOptions) {
    this.opts = opts;
  }

  private async resolveSecretB64(): Promise<string> {
    if (this.secretB64) return this.secretB64;
    if (this.opts.readSecret) {
      const s = await this.opts.readSecret();
      const buf = decodeB64urlStrict(s);
      if (!buf || buf.byteLength !== 32) {
        throw new CortexError("channel_unavailable", "LobsterAI 本地会话签名密钥无效", {
          httpStatus: 503,
        });
      }
      this.secretB64 = s;
      return s;
    }
    const credPath = path.join(this.opts.dataDir, "dsh-profile", ".credentials.yaml");
    const readFn = this.opts.readPrivateFile ?? ((f: string, max?: number) => readOwnedPrivateFile(f, max));
    let text: string;
    try {
      text = await readFn(credPath, 1024 * 1024);
    } catch {
      throw new CortexError(
        "channel_unavailable",
        "无法读取 LobsterAI 本地会话凭据，请确认桌面端已启动并登录",
        { httpStatus: 503, retryable: true },
      );
    }
    const secret = parseLobsterAIDshCookieSecret(text);
    if (!secret) {
      throw new CortexError(
        "channel_unavailable",
        "LobsterAI 本地凭据中缺少浏览器会话密钥",
        { httpStatus: 503 },
      );
    }
    this.secretB64 = secret;
    return secret;
  }

  private async cookieForPort(port: number): Promise<string> {
    const cached = this.cookieCache.get(port);
    if (cached && cached.expiresAt - 60_000 > Date.now()) {
      return cached.cookieHeader;
    }
    const secret = await this.resolveSecretB64();
    const minted = buildLobsterAIDshBrowserCookie(port, secret);
    this.cookieCache.set(port, minted);
    return minted.cookieHeader;
  }

  invalidatePort(): void {
    this.cachedPort = null;
    this.cookieCache.clear();
    this.secretB64 = null;
  }

  async call<T = Record<string, unknown>>(
    port: number,
    method: string,
    args: Record<string, unknown>,
    opts?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<T> {
    const fetchImpl = this.opts.fetchImpl ?? fetch;
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new Error(`DSH RPC ${method} timed out`)),
      opts?.timeoutMs ?? 15_000,
    );
    const onAbort = () => controller.abort(opts?.signal?.reason);
    opts?.signal?.addEventListener("abort", onAbort, { once: true });
    const sig = opts?.signal
      ? AbortSignal.any([controller.signal, opts.signal])
      : controller.signal;
    try {
      const cookie = await this.cookieForPort(port);
      const res = await fetchImpl(`http://127.0.0.1:${port}/api/${method}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          cookie,
        },
        body: JSON.stringify({
          type: "client-request",
          rpcId: randomUUID(),
          method,
          payload: { args },
        }),
        redirect: "error",
        credentials: "omit",
        signal: sig,
      });
      if (res.status === 401) {
        this.cookieCache.delete(port);
        throw new CortexError("channel_unavailable", "LobsterAI 本地会话接口鉴权未通过", {
          httpStatus: 503,
          retryable: true,
        });
      }
      if (!res.ok) {
        throw new CortexError("channel_unavailable", `LobsterAI 本地会话接口 HTTP ${res.status}`, {
          httpStatus: 503,
          retryable: true,
        });
      }
      const parsed = (await res.json()) as {
        result?: { ok?: boolean; value?: T; error?: { code?: string; message?: string } };
      };
      const result = parsed?.result;
      if (result && result.ok === false) {
        const msg = typeof result.error?.message === "string" ? result.error.message : "DSH RPC failed";
        throw new CortexError("upstream_error", `LobsterAI 本地会话接口错误: ${msg.slice(0, 200)}`, {
          httpStatus: 502,
        });
      }
      if (!result || result.ok !== true) {
        throw new CortexError("channel_unavailable", "LobsterAI 本地会话接口响应缺少 result", {
          httpStatus: 503,
        });
      }
      return result.value as T;
    } finally {
      clearTimeout(timer);
      opts?.signal?.removeEventListener("abort", onAbort);
    }
  }

  private async isDshOrigin(port: number, signal?: AbortSignal): Promise<boolean> {
    try {
      const value = await this.call<{ items?: unknown[] }>(
        port,
        "session/list",
        { _request: {} },
        { signal, timeoutMs: 2_000 },
      );
      return Boolean(value && Array.isArray(value.items));
    } catch {
      return false;
    }
  }

  async resolvePort(opts?: {
    forceRefresh?: boolean;
    excludePorts?: number[];
    signal?: AbortSignal;
  }): Promise<number> {
    if (this.opts.fixedPort) return this.opts.fixedPort;
    if (!opts?.forceRefresh && this.cachedPort && this.cachedPort.until > Date.now()) {
      return this.cachedPort.port;
    }
    const exclude = new Set<number>([
      ...(this.opts.excludePorts ?? []),
      ...(opts?.excludePorts ?? []),
    ]);
    const candidates: number[] = [];
    const push = (v: unknown) => {
      if (
        typeof v === "number" &&
        Number.isInteger(v) &&
        v > 0 &&
        v <= 65535 &&
        !exclude.has(v) &&
        !candidates.includes(v)
      ) {
        candidates.push(v);
      }
    };

    if (this.opts.listCandidatePorts) {
      for (const p of await this.opts.listCandidatePorts()) push(p);
    } else {
      const pf = getPlatformAdapter();
      await Promise.all([
        (async () => {
          const listeners = await pf.apps.lobsterai.listDshListeningPorts().catch(() => []);
          for (const l of listeners) push(l.port);
        })(),
        (async () => {
          const ports = await pf.process.listLoopbackListeningPorts().catch(() => []);
          for (const p of ports) push(p);
        })(),
      ]);
    }

    try {
      const found = await Promise.any(
        candidates.map(async (port) => {
          if (opts?.signal?.aborted) throw new Error("aborted");
          if (await this.isDshOrigin(port, opts?.signal)) return port;
          throw new Error("not dsh");
        }),
      );
      if (typeof found === "number") {
        this.cachedPort = { port: found, until: Date.now() + 300_000 };
        return found;
      }
    } catch {
      // fall through
    }
    throw new CortexError(
      "channel_unavailable",
      "未发现正在运行的 LobsterAI 本地 DSH 会话服务，请确认官方桌面客户端已启动并登录",
      { httpStatus: 503, retryable: true },
    );
  }

  async fetchEventsAfterSeq(
    port: number,
    sessionId: string,
    afterSeq: number,
    signal?: AbortSignal,
  ): Promise<Array<{ seq: number; type?: string; data?: Record<string, unknown> }>> {
    const out: Array<{ seq: number; type?: string; data?: Record<string, unknown> }> = [];
    let throughSeq: number | undefined;
    let beforeSeq: number | undefined;
    for (let i = 0; i < MAX_EVENTS_PAGE_LOOPS; i += 1) {
      const page = await this.call<{
        records?: Array<{ event?: { seq?: number; type?: string; data?: Record<string, unknown> }; seq?: number; type?: string; data?: Record<string, unknown> }>;
        cursor?: number;
        hasMore?: boolean;
      }>(
        port,
        "session/events",
        {
          request: {
            address: { kind: "session", sessionId },
            maxMessages: EVENTS_PAGE_MESSAGES,
            ...(throughSeq !== undefined ? { throughSeq } : {}),
            ...(beforeSeq !== undefined ? { beforeSeq } : {}),
          },
        },
        { signal },
      );
      const events = (Array.isArray(page?.records) ? page.records : [])
        .map((r) => r?.event ?? r)
        .filter(
          (e): e is { seq: number; type?: string; data?: Record<string, unknown> } =>
            Boolean(e && typeof e.seq === "number"),
        );
      if (events.length === 0) break;
      out.push(...events.filter((e) => e.seq > afterSeq));
      const oldest = Math.min(...events.map((e) => e.seq));
      if (
        page?.hasMore !== true ||
        oldest <= afterSeq + 1 ||
        (beforeSeq !== undefined && oldest >= beforeSeq)
      ) {
        break;
      }
      beforeSeq = oldest;
      if (throughSeq === undefined && typeof page?.cursor === "number") {
        throughSeq = page.cursor;
      }
    }
    out.sort((a, b) => a.seq - b.seq);
    return out;
  }

  /**
   * Creates a real native DSH session, sets its title, and runs one tiny seed turn
   * so LobsterAI desktop's own ExternalSessionSync materializes the cowork session
   * (zero writes to lobsterai.sqlite).
   */
  async createAndSeedSession(opts: {
    cwd: string;
    title: string;
    seedPrompt?: string;
    agentPreset?: string;
    excludePorts?: number[];
    signal: AbortSignal;
    pollIntervalMs?: number;
    timeoutMs?: number;
  }): Promise<string> {
    const port = await this.resolvePort({
      excludePorts: opts.excludePorts,
      signal: opts.signal,
    });
    const created = await this.call<{ sessionId?: string }>(
      port,
      "session/create",
      { request: { cwd: opts.cwd, agentPreset: opts.agentPreset ?? "lobsterai" } },
      { signal: opts.signal, timeoutMs: 30_000 },
    );
    const dshSessionId = typeof created?.sessionId === "string" ? created.sessionId.trim() : "";
    if (!dshSessionId) {
      throw new CortexError("channel_unavailable", "LobsterAI 创建会话未返回有效 sessionId", {
        httpStatus: 503,
      });
    }

    if (opts.title.trim()) {
      await this.call(
        port,
        "session/rename",
        { request: { sessionId: dshSessionId, title: opts.title.trim().slice(0, 60) } },
        { signal: opts.signal, timeoutMs: 5_000 },
      ).catch(() => {});
    }

    const stateBefore = await this.call<{ cursor?: number }>(
      port,
      "session/state",
      { request: { sessionId: dshSessionId } },
      { signal: opts.signal, timeoutMs: 5_000 },
    );
    let lastSeq =
      typeof stateBefore?.cursor === "number" && Number.isFinite(stateBefore.cursor)
        ? stateBefore.cursor
        : -1;

    let timeZone = "";
    try {
      timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "";
    } catch {
      // ignore
    }
    const promptRes = await this.call<{ accepted?: boolean }>(
      port,
      "session/prompt",
      {
        request: {
          requestId: randomUUID(),
          sessionId: dshSessionId,
          mode: "queue",
          content: [{ type: "text", text: opts.seedPrompt ?? "请只回复两个字：收到" }],
          ...(timeZone ? { clientTimeZone: timeZone } : {}),
        },
      },
      { signal: opts.signal, timeoutMs: 30_000 },
    );
    if (promptRes?.accepted === false) {
      throw new CortexError("upstream_error", "LobsterAI 会话未接受初始化请求", {
        httpStatus: 502,
      });
    }

    const pollMs = opts.pollIntervalMs ?? 250;
    const deadline = Date.now() + (opts.timeoutMs ?? 60_000);
    while (Date.now() < deadline) {
      if (opts.signal.aborted) {
        void this.call(
          port,
          "session/cancel",
          { request: { sessionId: dshSessionId } },
          { timeoutMs: 3_000 },
        ).catch(() => {});
        throw opts.signal.reason ?? new CortexError("cancelled", "请求已取消", { httpStatus: 499 });
      }
      await sleepWithSignal(pollMs, opts.signal);
      const events = await this.fetchEventsAfterSeq(port, dshSessionId, lastSeq, opts.signal);
      for (const ev of events) {
        if (ev.seq <= lastSeq) continue;
        lastSeq = ev.seq;
        if (ev.type === "turn/end") {
          const errMsg = dshTurnEndError(ev.data?.reason);
          if (errMsg) {
            throw new CortexError(
              "upstream_error",
              `LobsterAI 创建会话初始化失败: ${errMsg.slice(0, 180)}`,
              { httpStatus: 502 },
            );
          }
          return dshSessionId;
        }
      }
    }

    void this.call(
      port,
      "session/cancel",
      { request: { sessionId: dshSessionId } },
      { timeoutMs: 3_000 },
    ).catch(() => {});
    throw new CortexError("channel_unavailable", "LobsterAI 初始化会话超时", {
      httpStatus: 503,
      retryable: true,
    });
  }
}
