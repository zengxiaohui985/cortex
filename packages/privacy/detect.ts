import type { PrivacyRule } from "./types.ts";

export interface SensitiveMatch {
  start: number;
  end: number;
  type: PrivacyRule;
  priority: number;
  text: string;
}

interface Pattern {
  type: PrivacyRule;
  priority: number;
  regex: RegExp;
  validate?: (value: string) => boolean;
  valueGroup?: number;
}

function matchSpan(
  match: RegExpExecArray,
  valueGroup: number | undefined,
): { start: number; end: number; text: string } {
  if (!valueGroup) {
    return {
      start: match.index,
      end: match.index + match[0].length,
      text: match[0],
    };
  }
  const raw = match[valueGroup];
  if (raw === undefined) {
    return {
      start: match.index,
      end: match.index + match[0].length,
      text: match[0],
    };
  }
  let start = match.index + match[0].lastIndexOf(raw);
  let end = start + raw.length;
  let text = raw;
  if (
    raw.length >= 2 &&
    ((raw[0] === '"' && raw[raw.length - 1] === '"') ||
      (raw[0] === "'" && raw[raw.length - 1] === "'"))
  ) {
    start += 1;
    end -= 1;
    text = raw.slice(1, -1);
  }
  return { start, end, text };
}

const CHINESE_ID_WEIGHTS = [
  7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2,
];
const CHINESE_ID_CHECK = "10X98765432";

function validChineseId(value: string): boolean {
  let sum = 0;
  for (let index = 0; index < 17; index++) {
    sum += Number(value[index]) * CHINESE_ID_WEIGHTS[index];
  }
  return CHINESE_ID_CHECK[sum % 11] === value[17].toUpperCase();
}

function validDomain(value: string): boolean {
  if (value.length > 253) return false;
  const labels = value.split(".");
  for (const label of labels) {
    if (label.length === 0 || label.length > 63) return false;
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(label)) return false;
  }
  return true;
}

const PATTERNS: Pattern[] = [
  {
    type: "secret",
    priority: 100,
    regex:
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  },
  {
    type: "secret",
    priority: 99,
    valueGroup: 1,
    regex:
      /\bAuthorization\s*[:=]\s*["']?((?:Bearer|Basic|Token|Digest)\s+[^\s"'`,;]{4,}|[^\s"'`,;]{8,})["']?/gi,
  },
  {
    type: "secret",
    priority: 98,
    valueGroup: 1,
    regex:
      /(?<![A-Za-z0-9_])["']?(?:client[_-]?secret|api[_-]?secret|access[_-]?token|refresh[_-]?token|auth[_-]?token|private[_-]?key|api[_-]?key|apikey|password|passwd|pwd|secret|token)["']?\s*[:=]\s*("(?:\\.|[^"\\\r\n]){4,}"|'(?:\\.|[^'\\\r\n]){4,}'|[^\s"'`,;]{4,})/gi,
  },
  {
    type: "secret",
    priority: 96,
    valueGroup: 1,
    regex: /\b(?:Cookie|Set-Cookie)\s*:\s*([^\r\n]{4,})/gi,
  },
  {
    type: "secret",
    priority: 95,
    valueGroup: 1,
    regex: /\bBearer\s+([A-Za-z0-9._~+/=:-]{8,})/gi,
  },
  {
    type: "secret",
    priority: 94,
    regex: /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\b/g,
  },
  {
    type: "api_key",
    priority: 99,
    regex:
      /(?<![A-Za-z0-9_-])(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}|github_pat_[A-Za-z0-9_]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|ASIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{16,})/g,
  },
  {
    type: "email",
    priority: 70,
    regex: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
  },
  {
    type: "id",
    priority: 65,
    regex:
      /(?<!\d)[1-9]\d{5}(?:18|19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?!\d)/g,
    validate: validChineseId,
  },
  {
    type: "ip",
    priority: 60,
    regex:
      /(?<!\d)(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?!\d)/g,
  },
  {
    type: "phone",
    priority: 55,
    regex: /(?<!\d)(?:\+?86[-\s]?)?1[3-9]\d{9}(?!\d)/g,
  },
  {
    type: "phone",
    priority: 54,
    regex: /(?<!\d)\+?1[-.\s]?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}(?!\d)/g,
  },
  {
    type: "domain",
    priority: 40,
    regex:
      /(?<![A-Za-z0-9@._-])(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+(?:com|net|org|io|ai|dev|app|co|cn|us|uk|de|jp|fr|ru|br|in|au|ca|info|biz|xyz|me|tv|cc|cloud|tech|example|local|internal)(?![A-Za-z0-9-])/gi,
    validate: validDomain,
  },
];

function overlaps(
  left: { start: number; end: number },
  right: { start: number; end: number },
): boolean {
  return left.start < right.end && right.start < left.end;
}

export function findSensitive(
  text: string,
  rules: readonly PrivacyRule[],
): SensitiveMatch[] {
  if (!text) return [];
  const enabled = new Set(rules);
  const candidates: SensitiveMatch[] = [];
  for (const pattern of PATTERNS) {
    if (!enabled.has(pattern.type)) continue;
    pattern.regex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.regex.exec(text))) {
      if (match[0].length === 0) {
        pattern.regex.lastIndex += 1;
        continue;
      }
      if (pattern.validate && !pattern.validate(match[0])) continue;
      const span = matchSpan(match, pattern.valueGroup);
      if (span.end <= span.start) continue;
      candidates.push({
        start: span.start,
        end: span.end,
        type: pattern.type,
        priority: pattern.priority,
        text: span.text,
      });
    }
  }
  candidates.sort((left, right) => {
    if (left.priority !== right.priority) return right.priority - left.priority;
    const leftLength = left.end - left.start;
    const rightLength = right.end - right.start;
    if (leftLength !== rightLength) return rightLength - leftLength;
    return left.start - right.start;
  });
  const selected: SensitiveMatch[] = [];
  for (const candidate of candidates) {
    if (selected.some((item) => overlaps(item, candidate))) continue;
    selected.push(candidate);
  }
  selected.sort((left, right) => left.start - right.start);
  return selected;
}

export const VENDOR_PREFIXES = [
  "github_pat_",
  "sk-ant-",
  "sk-proj-",
  "sk_live_",
  "sk_test_",
  "pk_live_",
  "pk_test_",
  "rk_live_",
  "rk_test_",
  "xoxb-",
  "xoxp-",
  "xoxa-",
  "xoxr-",
  "xoxs-",
  "ghp_",
  "gho_",
  "ghu_",
  "ghs_",
  "ghr_",
  "AKIA",
  "ASIA",
  "AIza",
  "sk-",
].sort((left, right) => right.length - left.length);

export function splitVendorPrefix(value: string): {
  prefix: string;
  body: string;
} {
  for (const prefix of VENDOR_PREFIXES) {
    if (value.startsWith(prefix) && value.length > prefix.length) {
      return { prefix, body: value.slice(prefix.length) };
    }
  }
  return { prefix: "", body: value };
}
