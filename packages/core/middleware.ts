import {
  maskRequestPayload,
  privacyBlocked,
  type PrivacySession,
} from "./privacy-pipeline.ts";

export type GatewayMiddlewareContext = {
  alias: string;
  sessionKey?: string;
  stream: boolean;
  privacyMasking: boolean;
  privacySession?: PrivacySession;
  state: Record<string, unknown>;
};

export type GatewayMiddleware = {
  name: string;
  beforeRoute?: (messages: any[], ctx: GatewayMiddlewareContext) => any[];
  onStreamChunk?: (
    chunk: string,
    ctx: GatewayMiddlewareContext,
    flush?: boolean,
    channel?: string,
  ) => string;
  afterResponse?: (text: string, ctx: GatewayMiddlewareContext) => string;
};

function streamDelta(
  session: PrivacySession,
  chunk: string,
  flush: boolean,
  channel: string,
): string {
  try {
    return session.delta(chunk, flush, channel);
  } catch {
    throw privacyBlocked("privacy_stream_failed");
  }
}

function restoreText(session: PrivacySession, text: string): string {
  try {
    return session.restore(text, "text");
  } catch {
    throw privacyBlocked("privacy_restore_failed");
  }
}

export const privacyMaskingMiddleware: GatewayMiddleware = {
  name: "privacy-masking",
  beforeRoute(messages, ctx) {
    if (!ctx.privacyMasking || !ctx.privacySession) return messages;
    return maskRequestPayload({ messages }, ctx.privacySession).messages;
  },
  onStreamChunk(chunk, ctx, flush = false, channel = "content") {
    if (!ctx.privacyMasking || !ctx.privacySession) return chunk;
    return streamDelta(ctx.privacySession, chunk, flush, channel);
  },
  afterResponse(text, ctx) {
    if (!ctx.privacyMasking || !ctx.privacySession) return text;
    return restoreText(ctx.privacySession, text);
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
    if (mw.onStreamChunk)
      current = mw.onStreamChunk(current, ctx, flush, channel);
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
