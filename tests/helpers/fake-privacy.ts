import type {
  PrivacyEngine,
  PrivacyPolicy,
  PrivacySession,
} from "../../packages/core/privacy-pipeline.ts";

type Rule = "api_key" | "secret" | "email" | "phone" | "id" | "ip" | "domain";

const RULES: readonly Rule[] = [
  "api_key",
  "secret",
  "email",
  "phone",
  "id",
  "ip",
  "domain",
];

const PATTERNS: Record<Rule, RegExp> = {
  api_key:
    /\b(?:sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})\b/g,
  secret: /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/g,
  email: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
  phone: /(?<!\d)1[3-9]\d{9}(?!\d)/g,
  id: /(?<!\d)\d{17}[\dXx](?!\d)/g,
  ip: /\b(?:\d{1,3}\.){3}\d{1,3}\b/g,
  domain: /\b(?:[A-Za-z0-9-]+\.)+(?:com|cn|io|dev|net|org)\b/g,
};

const TOKEN_RE =
  /cx1:(api_key|secret|email|phone|id|ip|domain):([A-Za-z0-9_-]+):/g;

function encode(value: string): string {
  return Buffer.from(value, "utf8").toString("base64url");
}

function decode(value: string): string {
  return Buffer.from(value, "base64url").toString("utf8");
}

export class FakePrivacySession implements PrivacySession {
  counts: Record<string, number> = {};
  private buffers = new Map<string, string>();

  mask(text: string): string {
    let output = text;
    for (const rule of RULES) {
      const regex = PATTERNS[rule];
      regex.lastIndex = 0;
      output = output.replace(regex, (match) => {
        this.counts[rule] = (this.counts[rule] ?? 0) + 1;
        return `cx1:${rule}:${encode(match)}:`;
      });
    }
    return output;
  }

  restore(text: string, channel: "text" | "tool" = "text"): string {
    return text.replace(TOKEN_RE, (_all, rule: Rule, body: string) => {
      if (channel === "tool" && (rule === "api_key" || rule === "secret"))
        throw new Error(
          "high-risk secret cannot be restored in tool arguments",
        );
      return decode(body);
    });
  }

  delta(chunk: string, flush = false, channel = "content"): string {
    const combined = (this.buffers.get(channel) ?? "") + chunk;
    if (!flush) {
      this.buffers.set(channel, combined);
      return "";
    }
    this.buffers.delete(channel);
    return this.restore(combined, "text");
  }

  resetStreamState(): void {
    this.buffers.clear();
  }
}

export function makeFakePrivacyEngine(): PrivacyEngine {
  return {
    resolvePolicy(config: any): PrivacyPolicy {
      const privacy = config?.privacy;
      return {
        enabled:
          typeof privacy?.enabled === "boolean"
            ? privacy.enabled
            : config?.privacyMasking === true,
        preset: typeof privacy?.preset === "string" ? privacy.preset : "custom",
        rules: Array.isArray(privacy?.rules) ? [...privacy.rules] : [...RULES],
      };
    },
    validatePolicy(policy: any): void {
      if (!policy || typeof policy !== "object" || !Array.isArray(policy.rules))
        throw new Error("invalid privacy policy");
      if (policy.rules.some((rule: unknown) => !RULES.includes(rule as Rule)))
        throw new Error("unknown privacy rule");
    },
    async createPrivacySession(): Promise<PrivacySession> {
      return new FakePrivacySession();
    },
  };
}
