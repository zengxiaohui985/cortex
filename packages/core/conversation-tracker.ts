import { createHash, randomUUID } from "node:crypto";

export type TrackedToolCall = {
  id?: string;
  type?: string;
  function?: { name?: string; arguments?: string };
};

export type TrackedMessage = {
  role: string;
  content?: unknown;
  tool_call_id?: string;
  tool_calls?: TrackedToolCall[];
};

export type AssistantTurnReply = {
  content?: string | null;
  toolCalls?: TrackedToolCall[];
};

type TrackerEntry = {
  conversationId: string;
  updatedAt: number;
};

function canonicalizeMessage(m: TrackedMessage): string {
  const role = m.role;
  const content = typeof m.content === "string" ? m.content : "";
  const toolCalls =
    role === "assistant" && Array.isArray(m.tool_calls) && m.tool_calls.length
      ? m.tool_calls.map((c) => ({
          id: typeof c?.id === "string" ? c.id : "",
          name: typeof c?.function?.name === "string" ? c.function.name : "",
          arguments:
            typeof c?.function?.arguments === "string"
              ? c.function.arguments
              : "",
        }))
      : undefined;
  if (toolCalls) return JSON.stringify({ r: role, c: content, tc: toolCalls });
  if (role === "tool" && typeof m.tool_call_id === "string" && m.tool_call_id) {
    return JSON.stringify({ r: role, c: content, tid: m.tool_call_id });
  }
  return JSON.stringify({ r: role, c: content });
}

function nonSystemMessages(messages: TrackedMessage[]): TrackedMessage[] {
  return messages.filter(
    (m) => m.role !== "system" && m.role !== "developer",
  );
}

function hashChain(messages: TrackedMessage[]): string {
  const h = createHash("sha256");
  for (const m of messages) {
    h.update(canonicalizeMessage(m));
    h.update("\0");
  }
  return h.digest("hex");
}

/**
 * Server-side Prefix-Chain Conversation Tracker.
 *
 * Identifies multi-turn conversations purely from OpenAI `/v1/chat/completions`
 * message history without requiring any client plugin or custom headers:
 * - Ignores `system` / `developer` messages so dynamic system prompts never break stickiness.
 * - Matches incoming requests by the hash of non-system messages up to and including
 *   the last `assistant` message (the exact baton recorded at the end of the prior turn).
 * - Guarantees Turn 1 requests (no `assistant` message yet) always get a fresh ID,
 *   preventing collisions between parallel windows that share an identical opening prompt.
 * - Preserves prior baton entries in LRU so "regenerate" / retry stays on the same session.
 */
export class ConversationTracker {
  private entries = new Map<string, TrackerEntry>();
  private maxEntries: number;
  private ttlMs: number;
  private now: () => number;

  constructor(
    options: {
      maxEntries?: number;
      ttlMs?: number;
      now?: () => number;
    } = {},
  ) {
    this.maxEntries = options.maxEntries ?? 512;
    this.ttlMs = options.ttlMs ?? 6 * 60 * 60 * 1000;
    this.now = options.now ?? (() => Date.now());
  }

  private lookupKey(owner: string, chainHash: string): string {
    return `${owner}\0${chainHash}`;
  }

  private getEntry(key: string): TrackerEntry | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (this.now() - entry.updatedAt > this.ttlMs) {
      this.entries.delete(key);
      return undefined;
    }
    // Refresh LRU order
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry;
  }

  resolve(owner: string, messages: TrackedMessage[]): string {
    const chain = nonSystemMessages(messages);
    let lastAssistantIdx = -1;
    for (let i = chain.length - 1; i >= 0; i--) {
      if (chain[i].role === "assistant") {
        lastAssistantIdx = i;
        break;
      }
    }
    if (lastAssistantIdx < 0) {
      return "conv_" + randomUUID();
    }
    const prefixHash = hashChain(chain.slice(0, lastAssistantIdx + 1));
    const existing = this.getEntry(this.lookupKey(owner, prefixHash));
    if (existing) return existing.conversationId;
    return "conv_" + randomUUID();
  }

  record(
    owner: string,
    messages: TrackedMessage[],
    reply: AssistantTurnReply,
    conversationId: string,
  ): void {
    const chain = nonSystemMessages(messages);
    const assistantMsg: TrackedMessage = {
      role: "assistant",
      content: typeof reply.content === "string" ? reply.content : "",
      ...(reply.toolCalls?.length ? { tool_calls: reply.toolCalls } : {}),
    };
    const nextHash = hashChain([...chain, assistantMsg]);
    const key = this.lookupKey(owner, nextHash);
    if (this.entries.has(key)) this.entries.delete(key);
    while (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    this.entries.set(key, {
      conversationId,
      updatedAt: this.now(),
    });
  }

  size(): number {
    return this.entries.size;
  }
}
