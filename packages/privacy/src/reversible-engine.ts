import { createHash } from "node:crypto";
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
const PLACEHOLDER_PREFIX = "cx1:";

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

/**
 * Reversible per-request/session privacy vault for the exact 6 finalized rules.
 * Encrypts sensitive strings outbound into `cx1:<rule>:<token>:` and restores them
 * seamlessly in response text, reasoning, SSE chunks, and tool call arguments.
 */
export class PrivacySession {
  private readonly settings: PrivacySettings;
  private readonly plainToPlaceholder = new Map<string, string>();
  private readonly placeholderToPlain = new Map<string, string>();
  private readonly counts = new Map<PrivacyRuleId, number>();

  constructor(settings: PrivacySettings) {
    this.settings = settings;
  }

  private tokenFor(ruleId: PrivacyRuleId, plain: string): string {
    const cacheKey = `${ruleId}\0${plain}`;
    const existing = this.plainToPlaceholder.get(cacheKey);
    if (existing) {
      this.counts.set(ruleId, (this.counts.get(ruleId) ?? 0) + 1);
      return existing;
    }
    const digest = createHash("sha256").update(cacheKey).digest("base64url").slice(0, 14);
    const placeholder = `cx1:${ruleId}:${digest}:`;
    this.plainToPlaceholder.set(cacheKey, placeholder);
    this.placeholderToPlain.set(placeholder, plain);
    this.counts.set(ruleId, (this.counts.get(ruleId) ?? 0) + 1);
    return placeholder;
  }

  private replaceIfEnabled(ruleId: PrivacyRuleId, plain: string): string {
    if (!this.settings.enabled || !this.settings.rules[ruleId]) return plain;
    if (!plain || plain.includes(PLACEHOLDER_PREFIX)) return plain;
    return this.tokenFor(ruleId, plain);
  }

  encryptText(input: string): string {
    if (!this.settings.enabled || !input) return input;
    let out = input;

    // 1. Account passwords: DB connection URLs first (before generic tokens)
    if (this.settings.rules.account_password) {
      // jdbc:mysql://... or mysql://user:pass@host
      out = out.replace(
        /\b((?:jdbc:)?(?:mysql|postgresql|postgres|mongodb(?:\+srv)?|redis|amqp):\/\/)([^\s"'<>]+)/gi,
        (full, scheme: string, rest: string) => {
          // Skip pure env placeholder URL like jdbc:mysql://${HOST}:${PORT}/db
          if (/^\$\{[^:}]+}/.test(rest) && !/:[^/${}@]+@/.test(rest)) return full;
          return this.replaceIfEnabled("account_password", full);
        },
      );

      // Env var with default value e.g. ${ENV_REDIS_PSWD_LY:Asdf3.14} (skip pure ${ENV_VAR})
      out = out.replace(
        /(\$\{[A-Za-z0-9_.-]*(?:PSWD|PASS|PASSWORD|PWD|SECRET|TOKEN)[A-Za-z0-9_.-]*:)([^}]+)(\})/gi,
        (full, pre: string, defVal: string, post: string) => {
          if (!defVal.trim()) return full;
          return `${pre}${this.replaceIfEnabled("account_password", defVal)}${post}`;
        },
      );

      // YAML/KV password/pwd/secret assignments (skip pure ${VAR} and already-masked placeholders)
      out = out.replace(
        /\b((?:password|passwd|pwd|app_?secret|secret|db_?pass(?:word)?)\s*[:=]\s*)(['"]?)([^'"\s,\r\n#]+)(\2)/gi,
        (full, lead: string, quote: string, val: string, trail: string) => {
          if (isPureEnvPlaceholder(val) || val.startsWith(PLACEHOLDER_PREFIX)) return full;
          // If value itself is ${ENV_VAR:default}, let the rule above handle the default only
          if (/^\$\{[^}]+:[^}]+\}$/.test(val)) return full;
          if (val.length < 4) return full;
          return `${lead}${quote}${this.replaceIfEnabled("account_password", val)}${trail}`;
        },
      );
    }

    // 2. API Key / Token / Secret
    if (this.settings.rules.api_key_token) {
      out = out.replace(
        /\b(sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35})\b/g,
        (m) => this.replaceIfEnabled("api_key_token", m),
      );
      out = out.replace(
        /\b(Bearer\s+)([A-Za-z0-9._-]{20,})\b/gi,
        (full, pre: string, tok: string) => {
          if (tok.startsWith(PLACEHOLDER_PREFIX)) return full;
          return `${pre}${this.replaceIfEnabled("api_key_token", tok)}`;
        },
      );
    }

    // 3. China ID card (18 chars + checksum)
    if (this.settings.rules.id_card) {
      out = out.replace(/\b([1-9]\d{16}[\dXx])\b/g, (m) =>
        isValidChinaIdCard(m) ? this.replaceIfEnabled("id_card", m) : m,
      );
    }

    // 4. Bank card (13-19 digits + Luhn)
    if (this.settings.rules.bank_card) {
      out = out.replace(/\b([3-6]\d{12,18})\b/g, (m) =>
        luhnCheck(m) ? this.replaceIfEnabled("bank_card", m) : m,
      );
    }

    // 5. Email
    if (this.settings.rules.email) {
      out = out.replace(
        /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
        (m) => this.replaceIfEnabled("email", m),
      );
    }

    // 6. Phone (China mainland 11-digit mobile)
    if (this.settings.rules.phone) {
      out = out.replace(/(?<!\d)(1[3-9]\d{9})(?!\d)/g, (m) =>
        this.replaceIfEnabled("phone", m),
      );
    }

    return out;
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

  restoreToolCall(call: ToolCall): ToolCall {
    if (this.placeholderToPlain.size === 0) return call;
    return { ...call, arguments: this.restoreText(call.arguments) };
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
        // Restore any complete placeholders first
        buffer = this.restoreText(buffer);
        // Hold back trailing potential partial placeholder starting with "c", "cx", "cx1", "cx1:..."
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
        out.push({ id, label: RULE_LABELS[id], count });
      }
    }
    return out;
  }
}
