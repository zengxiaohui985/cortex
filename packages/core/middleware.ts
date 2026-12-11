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
  ) => string;
  afterResponse?: (
    text: string,
    ctx: GatewayMiddlewareContext,
  ) => string;
};

type MaskPattern = {
  label: string;
  regex: RegExp;
};

const MASK_PATTERNS: MaskPattern[] = [
  {
    label: "PRIVKEY",
    regex:
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  },
  {
    label: "KEY",
    regex:
      /\b(?:sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,})\b/g,
  },
  {
    label: "EMAIL",
    regex: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
  },
  {
    label: "PHONE",
    regex: /(?<!\d)(?:1[3-9]\d{9}|\+1[-.\s]?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4})(?!\d)/g,
  },
];

const MASK_PREFIX = "[[CORTEX_MASK_";
const MASK_PLACEHOLDER_RE = /\[\[CORTEX_MASK_[A-Z]+_\d+\]\]/g;
const MAX_PLACEHOLDER_LEN = 32;

export class PrivacyMaskSession {
  private valueToToken = new Map<string, string>();
  private tokenToValue = new Map<string, string>();
  private counter = 0;
  private streamTail = "";

  maskText(input: string): string {
    if (!input) return input;
    let out = input;
    for (const { label, regex } of MASK_PATTERNS) {
      regex.lastIndex = 0;
      out = out.replace(regex, (match) => {
        let token = this.valueToToken.get(match);
        if (!token) {
          token = `[[CORTEX_MASK_${label}_${++this.counter}]]`;
          this.valueToToken.set(match, token);
          this.tokenToValue.set(token, match);
        }
        return token;
      });
    }
    return out;
  }

  get maskedCount(): number {
    return this.tokenToValue.size;
  }

  unmaskText(input: string): string {
    if (!input || this.tokenToValue.size === 0) return input;
    return input.replace(
      MASK_PLACEHOLDER_RE,
      (token) => this.tokenToValue.get(token) ?? token,
    );
  }

  /**
   * Unmask a streaming text delta using a small sliding tail buffer so
   * placeholders split across adjacent SSE chunks are still restored cleanly.
   */
  unmaskStreamDelta(chunk: string, flush = false): string {
    if (this.tokenToValue.size === 0) return chunk;
    const combined = this.streamTail + chunk;
    if (flush) {
      this.streamTail = "";
      return this.unmaskText(combined);
    }
    // Check if the end of combined could be a partial "[[CORTEX_MASK_...]]"
    let holdFrom = -1;
    const lastDouble = combined.lastIndexOf("[[");
    if (lastDouble >= 0) {
      const suffix = combined.slice(lastDouble);
      if (
        suffix.length < MAX_PLACEHOLDER_LEN &&
        !suffix.includes("]]") &&
        (MASK_PREFIX.startsWith(suffix) || suffix.startsWith(MASK_PREFIX))
      ) {
        holdFrom = lastDouble;
      }
    } else if (combined.endsWith("[")) {
      holdFrom = combined.length - 1;
    }
    if (holdFrom >= 0) {
      this.streamTail = combined.slice(holdFrom);
      return this.unmaskText(combined.slice(0, holdFrom));
    }
    this.streamTail = "";
    return this.unmaskText(combined);
  }
}

function maskMessageContent(content: any, session: PrivacyMaskSession): any {
  if (typeof content === "string") return session.maskText(content);
  if (Array.isArray(content)) {
    return content.map((part) => {
      if (part && typeof part === "object" && part.type === "text" && typeof part.text === "string") {
        return { ...part, text: session.maskText(part.text) };
      }
      return part;
    });
  }
  return content;
}

export const privacyMaskingMiddleware: GatewayMiddleware = {
  name: "privacy-masking",
  beforeRoute(messages, ctx) {
    if (!ctx.privacyMasking) return messages;
    const session = new PrivacyMaskSession();
    const masked = messages.map((m) =>
      m && typeof m === "object"
        ? { ...m, content: maskMessageContent(m.content, session) }
        : m,
    );
    ctx.state.privacyMaskSession = session;
    return masked;
  },
  onStreamChunk(chunk, ctx, flush = false) {
    const session = ctx.state.privacyMaskSession as
      | PrivacyMaskSession
      | undefined;
    if (!session) return chunk;
    return session.unmaskStreamDelta(chunk, flush);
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
): string {
  let current = chunk;
  for (let i = middlewares.length - 1; i >= 0; i--) {
    const mw = middlewares[i];
    if (mw.onStreamChunk) current = mw.onStreamChunk(current, ctx, flush);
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
