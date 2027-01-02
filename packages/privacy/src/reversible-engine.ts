import { createHmac, randomBytes } from "node:crypto";
import {
  PRIVACY_RULE_META,
  type CanonicalMessage,
  type PrivacyHit,
  type PrivacyRuleId,
  type PrivacySettings,
  type ToolCall,
} from "@cortex/contracts";

const RULE_LABELS: Record<PrivacyRuleId, string> = Object.fromEntries(
  PRIVACY_RULE_META.map((m) => [m.id, m.name]),
) as Record<PrivacyRuleId, string>;

const PLACEHOLDER_RE = /cx1:(api_key_token|account_password|phone|id_card|email|bank_card):([A-Za-z0-9_-]{8,32}):/g;

function isValidChinaIdCard(id: string): boolean {
  if (!/^[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx]$/.test(id)) {
    return false;
  }
  const weights = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
  const codes = ["1", "0", "X", "9", "8", "7", "6", "5", "4", "3", "2"];
  let sum = 0;
  for (let i = 0; i < 17; i += 1) {
    sum += Number(id[i]) * weights[i];
  }
  return codes[sum % 11] === id[17].toUpperCase();
}

function luhnCheck(num: string): boolean {
  let sum = 0;
  let alt = false;
  for (let i = num.length - 1; i >= 0; i -= 1) {
    let n = num.charCodeAt(i) - 48;
    if (n < 0 || n > 9) return false;
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return sum % 10 === 0;
}

function isPureEnvPlaceholder(val: string): boolean {
  const trimmed = val.trim().replace(/^['"]|['"]$/g, "");
  return /^\$\{[A-Za-z_][A-Za-z0-9_.-]*\}$/.test(trimmed);
}

export interface PrivacySessionOptions {
  /**
   * Optional session-scoped HMAC key (>=16 bytes) derived by the orchestrator from
   * (instanceSecret, apiKeyScope, sessionHint). Keeps placeholders byte-stable across
   * turns of the same trusted session (preserving upstream KV prefix cache) while
   * isolating different users/sessions and retaining zero plaintext across requests.
   */
  hmacKey?: Buffer;
}

/**
 * Reversible per-request/session privacy vault for the exact 6 finalized rules.
 * Uses HMAC placeholders (`cx1:<rule>:<token>:`) and restores them
 * seamlessly in response text, reasoning, SSE chunks, and JSON tool arguments.
 */
export class PrivacySession {
  private readonly settings: PrivacySettings;
  private readonly hmacKey: Buffer;
  private readonly plainToPlaceholder = new Map<string, string>();
  private readonly placeholderToPlain = new Map<string, string>();
  private readonly counts = new Map<PrivacyRuleId, number>();

  constructor(settings: PrivacySettings, opts?: PrivacySessionOptions) {
    this.settings = settings;
    this.hmacKey =
      opts?.hmacKey && opts.hmacKey.length >= 16 ? opts.hmacKey : randomBytes(32);
  }

  private tokenFor(ruleId: PrivacyRuleId, plain: string): string {
    const cacheKey = `${ruleId}\0${plain}`;
    const existing = this.plainToPlaceholder.get(cacheKey);
    if (existing) {
      this.counts.set(ruleId, (this.counts.get(ruleId) ?? 0) + 1);
      return existing;
    }
    const digest = createHmac("sha256", this.hmacKey).update(cacheKey).digest("base64url").slice(0, 14);
    const placeholder = `cx1:${ruleId}:${digest}:`;
    this.plainToPlaceholder.set(cacheKey, placeholder);
    this.placeholderToPlain.set(placeholder, plain);
    this.counts.set(ruleId, (this.counts.get(ruleId) ?? 0) + 1);
    return placeholder;
  }

  private replaceIfEnabled(ruleId: PrivacyRuleId, plain: string): string {
    if (!this.settings.enabled || !this.settings.rules[ruleId] || !plain) return plain;
    return this.tokenFor(ruleId, plain);
  }

  encryptText(input: string): string {
    if (!this.settings.enabled || !input) return input;
    const marker = `\u0000P${randomBytes(4).toString("hex")}_`;
    const tokens: string[] = [];
    const shield = (placeholder: string): string => {
      const idx = tokens.length;
      tokens.push(placeholder);
      return `${marker}${idx}\u0000`;
    };
    const isShielded = (s: string): boolean => s.includes(marker);

    // Preserve any vault placeholders already generated in this session without treating "cx1:" as a bypass for new secrets.
    let out = input.replace(PLACEHOLDER_RE, (full) =>
      this.placeholderToPlain.has(full) ? shield(full) : full,
    );

    // 1. Account passwords: DB connection URLs first (linear regex; check user:pass@ in JS)
    if (this.settings.rules.account_password) {
      out = out.replace(
        /\b((?:jdbc:)?(?:mysql|postgresql|postgres|mongodb(?:\+srv)?|redis|amqp):\/\/)([^\s"'<>]+)/gi,
        (full, _scheme: string, rest: string) => {
          if (isShielded(full)) return full;
          if (/^\$\{[^:}]+}/.test(rest) && !/^[^/\s@]+:[^/\s@]+@/.test(rest)) return full;
          return shield(this.replaceIfEnabled("account_password", full));
        },
      );

      // Env var with default value e.g. ${ENV_REDIS_PSWD_LY:Asdf3.14} (linear, skip pure ${ENV_VAR})
      out = out.replace(
        /\$\{([A-Za-z0-9_.-]+):([^}]+)\}/g,
        (full, varName: string, defVal: string) => {
          if (isShielded(full) || !defVal.trim()) return full;
          if (!/(?:PSWD|PASS|PASSWORD|PWD|SECRET|TOKEN)/i.test(varName)) return full;
          return `\${${varName}:${shield(this.replaceIfEnabled("account_password", defVal))}}`;
        },
      );

      // Quoted YAML/KV/JSON passwords (supports spaces, commas, '#' inside quotes, plus escaped quotes)
      out = out.replace(
        /\b((?:password|passwd|pwd|app_?secret|secret|db_?pass(?:word)?)\s*[:=]\s*)"((?:\\.|[^"\\\r\n]){4,})"/gi,
        (full, lead: string, val: string) => {
          if (isShielded(val) || isPureEnvPlaceholder(val) || /^\$\{[^}]+:[^}]+\}$/.test(val)) return full;
          return `${lead}"${shield(this.replaceIfEnabled("account_password", val))}"`;
        },
      );
      out = out.replace(
        /\b((?:password|passwd|pwd|app_?secret|secret|db_?pass(?:word)?)\s*[:=]\s*)'([^'\r\n]{4,})'/gi,
        (full, lead: string, val: string) => {
          if (isShielded(val) || isPureEnvPlaceholder(val) || /^\$\{[^}]+:[^}]+\}$/.test(val)) return full;
          return `${lead}'${shield(this.replaceIfEnabled("account_password", val))}'`;
        },
      );
      // Unquoted KV passwords
      out = out.replace(
        /\b((?:password|passwd|pwd|app_?secret|secret|db_?pass(?:word)?)\s*[:=]\s*)([^'"\s,\r\n#]+)/gi,
        (full, lead: string, val: string) => {
          if (isShielded(val) || isPureEnvPlaceholder(val) || /^\$\{[^}]+:[^}]+\}$/.test(val)) return full;
          if (val.length < 4) return full;
          return `${lead}${shield(this.replaceIfEnabled("account_password", val))}`;
        },
      );
    }

    // 2. API Key / Token / Secret
    if (this.settings.rules.api_key_token) {
      out = out.replace(
        /\b(sk-[A-Za-z0-9_-]{16,}|ctx_[A-Za-z0-9_]{12,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35})\b/g,
        (m) => (isShielded(m) ? m : shield(this.replaceIfEnabled("api_key_token", m))),
      );
      out = out.replace(
        /\b(Bearer\s+)([A-Za-z0-9._~+/=-]{20,})\b/gi,
        (full, pre: string, tok: string) =>
          isShielded(tok) ? full : `${pre}${shield(this.replaceIfEnabled("api_key_token", tok))}`,
      );
      out = out.replace(
        /\b((?:api[_-]?key|apikey|access[_-]?token|private[_-]?key|secret[_-]?key)\s*[:=]\s*)(["']?)([^\s,'"\r\n]{8,})(\2)/gi,
        (full, lead: string, quote: string, val: string, trail: string) => {
          if (isShielded(val) || isPureEnvPlaceholder(val)) return full;
          return `${lead}${quote}${shield(this.replaceIfEnabled("api_key_token", val))}${trail}`;
        },
      );
    }

    // 3. China ID card (18 chars + checksum)
    if (this.settings.rules.id_card) {
      out = out.replace(/\b([1-9]\d{16}[\dXx])\b/g, (m) =>
        isValidChinaIdCard(m) ? shield(this.replaceIfEnabled("id_card", m)) : m,
      );
    }

    // 4. Bank card (13-19 digits + Luhn)
    if (this.settings.rules.bank_card) {
      out = out.replace(/\b([3-6]\d{12,18})\b/g, (m) =>
        luhnCheck(m) ? shield(this.replaceIfEnabled("bank_card", m)) : m,
      );
    }

    // 5. Email
    if (this.settings.rules.email) {
      out = out.replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, (m) =>
        shield(this.replaceIfEnabled("email", m)),
      );
    }

    // 6. Phone (China mainland 11-digit mobile)
    if (this.settings.rules.phone) {
      out = out.replace(/(?<!\d)(1[3-9]\d{9})(?!\d)/g, (m) =>
        shield(this.replaceIfEnabled("phone", m)),
      );
    }

    if (tokens.length === 0) return out;
    const escapedMarker = marker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return out.replace(new RegExp(`${escapedMarker}(\\d+)\\u0000`, "g"), (_m, idxStr: string) => {
      return tokens[Number(idxStr)] ?? _m;
    });
  }

  encryptMessages(messages: CanonicalMessage[]): CanonicalMessage[] {
    if (!this.settings.enabled) return messages;
    return messages.map((msg) => {
      const next: CanonicalMessage = { ...msg };
      if (typeof msg.content === "string") {
        next.content = this.encryptText(msg.content);
      } else if (Array.isArray(msg.content)) {
        next.content = msg.content.map((part) =>
          part.type === "text" && part.text ? { ...part, text: this.encryptText(part.text) } : part,
        );
      }
      if (typeof msg.reasoningContent === "string" && msg.reasoningContent) {
        next.reasoningContent = this.encryptText(msg.reasoningContent);
      }
      if (msg.toolCalls) {
        next.toolCalls = msg.toolCalls.map((tc) => ({
          ...tc,
          arguments: this.encryptText(tc.arguments),
        }));
      }
      return next;
    });
  }

  restoreText(input: string): string {
    if (!input || this.placeholderToPlain.size === 0) return input;
    return input.replace(PLACEHOLDER_RE, (full) => this.placeholderToPlain.get(full) ?? full);
  }

  private restoreJsonValue(val: unknown): unknown {
    if (typeof val === "string") return this.restoreText(val);
    if (Array.isArray(val)) return val.map((item) => this.restoreJsonValue(item));
    if (val && typeof val === "object") {
      const obj: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
        obj[this.restoreText(k)] = this.restoreJsonValue(v);
      }
      return obj;
    }
    return val;
  }

  restoreToolCall(call: ToolCall): ToolCall {
    if (this.placeholderToPlain.size === 0) return call;
    try {
      const parsed = JSON.parse(call.arguments) as unknown;
      return { ...call, arguments: JSON.stringify(this.restoreJsonValue(parsed)) };
    } catch {
      return {
        ...call,
        arguments: call.arguments.replace(PLACEHOLDER_RE, (full) => {
          const plain = this.placeholderToPlain.get(full);
          return plain === undefined ? full : JSON.stringify(plain).slice(1, -1);
        }),
      };
    }
  }

  /**
   * Streaming restorer that buffers incomplete `cx1:...` placeholders split across SSE chunks.
   */
  createStreamRestorer(): { push(chunk: string): string; flush(): string } {
    let buffer = "";
    return {
      push: (chunk: string): string => {
        if (!chunk || this.placeholderToPlain.size === 0) return chunk;
        buffer += chunk;
        buffer = this.restoreText(buffer);
        const maxTail = 60;
        const startIdx = Math.max(0, buffer.length - maxTail);
        const tail = buffer.slice(startIdx);
        const partialIdx = tail.lastIndexOf("cx1:");
        if (partialIdx !== -1) {
          const candidate = tail.slice(partialIdx);
          const couldBePlaceholder = /^cx1:(?:[a-z_]*|[a-z_]+:[A-Za-z0-9_-]*:?)$/.test(candidate);
          if (couldBePlaceholder && (!candidate.endsWith(":") || candidate.split(":").length < 4)) {
            const cut = startIdx + partialIdx;
            const emit = buffer.slice(0, cut);
            buffer = buffer.slice(cut);
            return emit;
          }
        }
        for (const pfx of ["cx1", "cx", "c"]) {
          if (buffer.endsWith(pfx)) {
            const emit = buffer.slice(0, -pfx.length);
            buffer = pfx;
            return emit;
          }
        }
        const out = buffer;
        buffer = "";
        return out;
      },
      flush: (): string => {
        const out = this.restoreText(buffer);
        buffer = "";
        return out;
      },
    };
  }

  /** Returns counts & rule labels ONLY — zero plaintext ever leaves this method. */
  getHitSummary(): PrivacyHit[] {
    const out: PrivacyHit[] = [];
    for (const [id, count] of this.counts.entries()) {
      if (count > 0) {
        out.push({ id, label: RULE_LABELS[id] ?? id, count });
      }
    }
    return out;
  }
}
