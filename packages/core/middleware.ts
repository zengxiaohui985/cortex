export type GatewayMiddlewareContext = {
  alias: string;
  sessionKey?: string;
  stream: boolean;
  privacyMasking: boolean;
  state: Record<string, unknown>;
};

export type GatewayMiddleware = {
  name: string;
  beforeRoute?: (
    messages: any[],
    ctx: GatewayMiddlewareContext,
  ) => any[];
  onStreamChunk?: (
    chunk: string,
    ctx: GatewayMiddlewareContext,
    flush?: boolean,
    channel?: string,
  ) => string;
  afterResponse?: (
    text: string,
    ctx: GatewayMiddlewareContext,
  ) => string;
};

type MaskKind = "PRIVKEY" | "KEY" | "EMAIL" | "PHONE";

type MaskPattern = {
  kind: MaskKind;
  regex: RegExp;
};

const MASK_PATTERNS: MaskPattern[] = [
  {
    kind: "PRIVKEY",
    regex:
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  },
  {
    kind: "KEY",
    regex:
      /\b(?:sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,})\b/g,
  },
  {
    kind: "EMAIL",
    regex: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
  },
  {
    kind: "PHONE",
    regex:
      /(?<!\d)(?:1[3-9]\d{9}|\+1[-.\s]?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4})(?!\d)/g,
  },
];

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildSyntheticToken(kind: MaskKind, index: number, match: string): string {
  const padded = String(index).padStart(4, "0");
  switch (kind) {
    case "EMAIL":
      // RFC 2606 reserved example.com — completely natural email shape so LLMs don't suspect masking
      return `user${index}@example.com`;
    case "PHONE":
      // Preserve rough locale shape using reserved/synthetic number ranges
      return match.startsWith("+1")
        ? `+1-555-010-${padded}`
        : `1990000${padded}`;
    case "KEY":
      return `sk-cortex-masked-key-${padded}`;
    case "PRIVKEY":
      return `-----BEGIN PRIVATE KEY-----\nCORTEX_MASKED_PRIVKEY_${padded}\n-----END PRIVATE KEY-----`;
  }
}

export class PrivacyMaskSession {
  private valueToToken = new Map<string, string>();
  private tokenToValue = new Map<string, string>();
  private kindCounters: Record<MaskKind, number> = {
    PRIVKEY: 0,
    KEY: 0,
    EMAIL: 0,
    PHONE: 0,
  };
  private streamTails = new Map<string, string>();
  private unmaskRegex: RegExp | null = null;
  private maxTokenLen = 0;

  private nextToken(kind: MaskKind, match: string, sourceText: string): string {
    let token = "";
    do {
      const idx = ++this.kindCounters[kind];
      token = buildSyntheticToken(kind, idx, match);
    } while (this.tokenToValue.has(token) || sourceText.includes(token));
    return token;
  }

  private getUnmaskRegex(): RegExp | null {
    if (this.tokenToValue.size === 0) return null;
    if (!this.unmaskRegex) {
      const tokens = [...this.tokenToValue.keys()].sort(
        (a, b) => b.length - a.length,
      );
      this.unmaskRegex = new RegExp(
        tokens.map(escapeRegExp).join("|"),
        "g",
      );
    }
    return this.unmaskRegex;
  }

  maskText(input: string): string {
    if (!input) return input;
    let out = input;
    for (const { kind, regex } of MASK_PATTERNS) {
      regex.lastIndex = 0;
      out = out.replace(regex, (match) => {
        // Avoid double-masking an already generated synthetic token
        if (this.tokenToValue.has(match)) return match;
        let token = this.valueToToken.get(match);
        if (!token) {
          token = this.nextToken(kind, match, input);
          this.valueToToken.set(match, token);
          this.tokenToValue.set(token, match);
          this.maxTokenLen = Math.max(this.maxTokenLen, token.length);
          this.unmaskRegex = null;
        }
        return token;
      });
    }
    return out;
  }

  get maskedCount(): number {
    return this.tokenToValue.size;
  }

  resetStreamState(): void {
    this.streamTails.clear();
  }

  unmaskText(input: string): string {
    if (!input || this.tokenToValue.size === 0) return input;
    const re = this.getUnmaskRegex();
    if (!re) return input;
    re.lastIndex = 0;
    return input.replace(re, (token) => this.tokenToValue.get(token) ?? token);
  }

  /**
   * Unmask a streaming text delta using an exact per-channel sliding tail buffer
   * so any synthetic placeholder split across adjacent SSE chunks is restored cleanly.
   */
  unmaskStreamDelta(
    chunk: string,
    flush = false,
    channel = "content",
  ): string {
    if (this.tokenToValue.size === 0) return chunk;
    const prevTail = this.streamTails.get(channel) ?? "";
    const combined = prevTail + chunk;
    if (flush) {
      this.streamTails.delete(channel);
      return this.unmaskText(combined);
    }
    if (!combined) return "";

    // Find the longest suffix of `combined` that is a proper prefix of any active token
    const maxCheck = Math.min(this.maxTokenLen - 1, combined.length);
    let holdLen = 0;
    for (let len = maxCheck; len >= 1; len--) {
      const suffix = combined.slice(combined.length - len);
      let isProperPrefix = false;
      for (const token of this.tokenToValue.keys()) {
        if (token.length > len && token.startsWith(suffix)) {
          isProperPrefix = true;
          break;
        }
      }
      if (isProperPrefix) {
        holdLen = len;
        break;
      }
    }

    if (holdLen > 0) {
      this.streamTails.set(channel, combined.slice(combined.length - holdLen));
      return this.unmaskText(combined.slice(0, combined.length - holdLen));
    }
    this.streamTails.delete(channel);
    return this.unmaskText(combined);
  }
}

function maskMessageContent(content: any, session: PrivacyMaskSession): any {
  if (typeof content === "string") return session.maskText(content);
  if (Array.isArray(content)) {
    return content.map((part) => {
      if (
        part &&
        typeof part === "object" &&
        part.type === "text" &&
        typeof part.text === "string"
      ) {
        return { ...part, text: session.maskText(part.text) };
      }
      return part;
    });
  }
  return content;
}

function maskToolCalls(toolCalls: any, session: PrivacyMaskSession): any {
  if (!Array.isArray(toolCalls)) return toolCalls;
  return toolCalls.map((tc) => {
    if (
      tc &&
      typeof tc === "object" &&
      tc.function &&
      typeof tc.function.arguments === "string"
    ) {
      return {
        ...tc,
        function: {
          ...tc.function,
          arguments: session.maskText(tc.function.arguments),
        },
      };
    }
    return tc;
  });
}

export const privacyMaskingMiddleware: GatewayMiddleware = {
  name: "privacy-masking",
  beforeRoute(messages, ctx) {
    if (!ctx.privacyMasking) return messages;
    const session = new PrivacyMaskSession();
    const masked = messages.map((m) => {
      if (!m || typeof m !== "object") return m;
      const next: any = {
        ...m,
        content: maskMessageContent(m.content, session),
      };
      if (Array.isArray(m.tool_calls)) {
        next.tool_calls = maskToolCalls(m.tool_calls, session);
      }
      return next;
    });
    ctx.state.privacyMaskSession = session;
    return masked;
  },
  onStreamChunk(chunk, ctx, flush = false, channel = "content") {
    const session = ctx.state.privacyMaskSession as
      | PrivacyMaskSession
      | undefined;
    if (!session) return chunk;
    return session.unmaskStreamDelta(chunk, flush, channel);
  },
  afterResponse(text, ctx) {
    const session = ctx.state.privacyMaskSession as
      | PrivacyMaskSession
      | undefined;
    if (!session) return text;
    return session.unmaskText(text);
  },
};

export function runBeforeRoute(
  middlewares: readonly GatewayMiddleware[],
  messages: any[],
  ctx: GatewayMiddlewareContext,
): any[] {
  let current = messages;
  for (const mw of middlewares) {
    if (mw.beforeRoute) current = mw.beforeRoute(current, ctx);
  }
  return current;
}

export function runOnStreamChunk(
  middlewares: readonly GatewayMiddleware[],
  chunk: string,
  ctx: GatewayMiddlewareContext,
  flush = false,
  channel = "content",
): string {
  let current = chunk;
  for (let i = middlewares.length - 1; i >= 0; i--) {
    const mw = middlewares[i];
    if (mw.onStreamChunk) current = mw.onStreamChunk(current, ctx, flush, channel);
  }
  return current;
}

export function runAfterResponse(
  middlewares: readonly GatewayMiddleware[],
  text: string,
  ctx: GatewayMiddlewareContext,
): string {
  let current = text;
  for (let i = middlewares.length - 1; i >= 0; i--) {
    const mw = middlewares[i];
    if (mw.afterResponse) current = mw.afterResponse(current, ctx);
  }
  return current;
}
