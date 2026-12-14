import { isIP } from "node:net";
import type { PrivacyRule } from "./types.ts";

export interface SensitiveMatch {
  sourceStart?: number;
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
  validateValue?: (value: string) => boolean;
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
      (raw[0] === "'" && raw[raw.length - 1] === "'") ||
      (raw[0] === "“" && raw[raw.length - 1] === "”") ||
      (raw[0] === "‘" && raw[raw.length - 1] === "’"))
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

function luhnValid(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let index = digits.length - 1; index >= 0; index--) {
    let value = Number(digits[index]);
    if (double) {
      value *= 2;
      if (value > 9) value -= 9;
    }
    sum += value;
    double = !double;
  }
  return sum % 10 === 0;
}

function looksLikeChineseId(value: string): boolean {
  return /^[1-9]\d{5}(?:18|19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx]$/.test(
    value,
  );
}

function validBankCard(value: string): boolean {
  const digits = value.replace(/[ -]/g, "");
  if (!/^\d{16,19}$/.test(digits)) return false;
  if (!/^[2-6]/.test(digits)) return false;
  if (/^(\d)\1+$/.test(digits)) return false;
  if (digits.length === 18 && looksLikeChineseId(digits)) return false;
  return luhnValid(digits);
}

const NAME_STOPWORDS = new Set([
  "电话",
  "手机",
  "邮箱",
  "邮件",
  "地址",
  "公司",
  "单位",
  "部门",
  "客户",
  "联系",
  "收件",
  "寄件",
  "姓名",
  "备注",
  "无",
  "未知",
  "待定",
  "本人",
  "用户",
  "账号",
  "账户",
  "先生",
  "女士",
  "老师",
  "经理",
  "联系人",
  "收件人",
  "寄件人",
  "申请人",
  "持卡人",
  "法定代表人",
]);

function validPersonName(value: string): boolean {
  const name = value.replace(/[·・]/g, "");
  if (name.length < 2 || name.length > 6) return false;
  if (NAME_STOPWORDS.has(name)) return false;
  if (/^(.)\1+$/.test(name)) return false;
  return /^[\u4e00-\u9fa5]+$/.test(name);
}

const ENGLISH_NAME_STOPWORDS = new Set([
  "hello",
  "world",
  "example",
  "sample",
  "test",
  "demo",
  "foo",
  "bar",
  "baz",
  "default",
  "unknown",
  "none",
  "null",
  "undefined",
  "string",
  "number",
  "boolean",
  "object",
  "array",
  "true",
  "false",
  "lorem",
  "ipsum",
  "acme",
  "company",
  "project",
]);

function validEnglishName(value: string): boolean {
  const parts = value.trim().split(/\s+/);
  if (parts.length < 2 || parts.length > 3) return false;
  for (const part of parts) {
    if (!/^[A-Z][a-z]{1,20}$/.test(part)) return false;
    if (ENGLISH_NAME_STOPWORDS.has(part.toLowerCase())) return false;
  }
  return true;
}

function validAddress(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length < 6 || trimmed.length > 80) return false;
  if (trimmed.includes("@")) return false;
  return /\d/.test(trimmed) || /[省市区县镇乡村路街道巷弄号栋幢楼室]/.test(trimmed);
}

const NON_SECRET_CODE_LITERALS = new Set([
  "null",
  "undefined",
  "none",
  "nil",
  "true",
  "false",
  "boolean",
  "string",
  "number",
]);

export function isNonSecretCodeLiteral(
  value: string,
  quoted: boolean,
): boolean {
  const trimmed = value.trim();
  if (!trimmed) return true;
  if (NON_SECRET_CODE_LITERALS.has(trimmed.toLowerCase())) return true;
  if (
    /^\$\{[A-Za-z0-9_.-]+(?::)?\}$/.test(trimmed) ||
    /^\{\{[^}\r\n]+\}\}$/.test(trimmed) ||
    /^%[sdv]$/.test(trimmed)
  ) {
    return true;
  }
  if (/^\$\{[A-Za-z0-9_.-]+\}\//.test(trimmed) || /^https?:\/\//i.test(trimmed)) {
    return true;
  }
  if (!quoted) {
    if (
      /^[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)+$/.test(
        trimmed,
      ) ||
      /^[A-Za-z_$][A-Za-z0-9_$.]*\([^)\r\n]*\)$/.test(trimmed) ||
      /^[A-Za-z_$][A-Za-z0-9_$.]*\[[^\]\r\n]+\]$/.test(trimmed)
    ) {
      return true;
    }
  }
  return false;
}

function unwrapSpringEnvDefault(
  span: { start: number; end: number; text: string },
): { start: number; end: number; text: string } {
  const m = span.text.match(/^\$\{[A-Za-z0-9_.-]+:([^}\r\n]+)\}$/);
  if (!m || !m[1]) return span;
  const inner = m[1];
  const offset = span.text.indexOf(":") + 1;
  return {
    start: span.start + offset,
    end: span.start + offset + inner.length,
    text: inner,
  };
}

function validDbConnection(value: string): boolean {
  const schemeEnd = value.indexOf("://");
  if (schemeEnd < 0) return false;
  const rest = value.slice(schemeEnd + 3);
  const authority = rest.split(/[/?#]/, 1)[0] ?? "";
  // Skip pure env-placeholder templates like jdbc:mysql://${IP}:${PORT}/db
  if (
    /^\$\{[^}\r\n]+\}(?::\$\{[^}\r\n]+\})?$/.test(authority) &&
    !authority.includes("@")
  ) {
    return false;
  }
  return true;
}

const SECRET_KEY_WORDS = String.raw`client[_-]?secret|api[_-]?secret|access[_-]?token|refresh[_-]?token|auth[_-]?token|private[_-]?key|x[_-]?api[_-]?key|api[_-]?key|apikey|passphrase|passcode|password|passwd|pwd|authorization|set[_-]?cookie|cookie|session[_-]?id|credential|credentials|session|secret|token|bearer|密码|口令|密钥|秘钥|私钥|令牌`;

/** Prose keys keep an explicit env-var prefix chain: DATABASE_PASSWORD, MYSQL_ROOT_PASSWORD. */
export const SENSITIVE_KEY_SOURCE = String.raw`(?:[A-Za-z][A-Za-z0-9]*[_-])*(?:${SECRET_KEY_WORDS})`;

/** Whole JSON/tool keys may also carry a non-ASCII prefix such as 数据库密码. */
export const SENSITIVE_KEY_NAME_SOURCE = String.raw`(?:${SENSITIVE_KEY_SOURCE}|[\p{Script=Han}]+(?:密码|口令|密钥|秘钥|私钥|令牌))`;

export interface FindSensitiveOptions {
  customKeywords?: readonly string[];
  whitelist?: readonly string[];
}

const LEGACY_SECRET_SUBTYPES = new Set<PrivacyRule>([
  "password",
  "access_token",
  "cookie",
  "private_key",
]);

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function validMacAddress(value: string): boolean {
  return (
    /^(?:[0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}$/.test(value) ||
    /^(?:[0-9A-Fa-f]{2}-){5}[0-9A-Fa-f]{2}$/.test(value)
  );
}

const PATTERNS: Pattern[] = [
  {
    type: "private_key",
    priority: 100,
    regex:
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  },
  {
    type: "certificate",
    priority: 100,
    regex:
      /-----BEGIN [A-Z0-9 ]*CERTIFICATE-----[\s\S]*?-----END [A-Z0-9 ]*CERTIFICATE-----/g,
  },
  {
    type: "access_token",
    priority: 99,
    valueGroup: 1,
    regex:
      /\bAuthorization[ \t]*[:=][ \t]*["']?((?:Bearer|Basic|Token|Digest)[ \t]+[^\s"'`,;]{4,}|[^\s"'`,;]{8,})["']?/gi,
  },
  {
    type: "private_key",
    priority: 98,
    valueGroup: 1,
    validateValue: (value) => !isNonSecretCodeLiteral(value, false),
    regex:
      /(?<![A-Za-z0-9_-])["']?(?:[A-Za-z][A-Za-z0-9]*[_-])*(?:private[_-]?key|私钥)["']?[ \t]*[:=：][ \t]*("(?:\\.|[^"\\\r\n]){4,}"|'(?:\\.|[^'\\\r\n]){4,}'|[^\s"'`,;]{4,})/gi,
  },
  {
    type: "access_token",
    priority: 98,
    valueGroup: 1,
    validateValue: (value) => !isNonSecretCodeLiteral(value, false),
    regex:
      /(?<![A-Za-z0-9_-])["']?(?:[A-Za-z][A-Za-z0-9]*[_-])*(?:access[_-]?token|refresh[_-]?token|auth[_-]?token|authorization|token|bearer|令牌)["']?[ \t]*[:=：][ \t]*("(?:\\.|[^"\\\r\n]){4,}"|'(?:\\.|[^'\\\r\n]){4,}'|[^\s"'`,;]{4,})/gi,
  },
  {
    type: "cookie",
    priority: 98,
    valueGroup: 1,
    validateValue: (value) => !isNonSecretCodeLiteral(value, false),
    regex:
      /(?<![A-Za-z0-9_-])["']?(?:[A-Za-z][A-Za-z0-9]*[_-])*(?:set[_-]?cookie|cookie|session[_-]?id|session)["']?[ \t]*[:=：][ \t]*("(?:\\.|[^"\\\r\n]){4,}"|'(?:\\.|[^'\\\r\n]){4,}'|[^\s"'`,;]{4,})/gi,
  },
  {
    type: "password",
    priority: 98,
    valueGroup: 1,
    validateValue: (value) => !isNonSecretCodeLiteral(value, false),
    regex:
      /(?<![A-Za-z0-9_-])["']?(?:(?:[A-Za-z][A-Za-z0-9]*[_-])*(?:client[_-]?secret|api[_-]?secret|api[_-]?key|apikey|app[_-]?key|appkey|passphrase|passcode|password|passwd|pwd|credential|credentials|secret|密码|口令|密钥|秘钥)|[a-z][a-z0-9]*(?:Pwd|Password|Passwd|Secret|AppKey|ApiKey))["']?[ \t]*[:=：][ \t]*("(?:\\.|[^"\\\r\n]){4,}"|'(?:\\.|[^'\\\r\n]){4,}'|[^\s"'`,;]{4,})/gi,
  },
  {
    type: "db_connection",
    priority: 97,
    regex:
      /(?<![A-Za-z0-9_+-])(?:(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis(?:s)?|amqp(?:s)?|mssql|sqlserver|oracle|clickhouse):\/\/|jdbc:[a-z0-9+_-]+:\/\/)[^\s"'`<>()]{6,}/gi,
    validate: validDbConnection,
  },
  {
    type: "cookie",
    priority: 96,
    valueGroup: 1,
    regex: /\b(?:Cookie|Set-Cookie)[ \t]*:[ \t]*([^\r\n]{4,})/gi,
  },
  {
    type: "access_token",
    priority: 95,
    valueGroup: 1,
    regex: /\bBearer\s+([A-Za-z0-9._~+/=:-]{8,})/gi,
  },
  {
    type: "access_token",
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
    regex:
      /(?<![\p{L}\p{N}._%+-])[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.[\p{L}]{2,}(?![\p{L}\p{N}])/gu,
  },
  {
    type: "id",
    priority: 65,
    regex:
      /(?<!\d)[1-9]\d{5}(?:18|19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?!\d)/g,
    validate: validChineseId,
  },
  {
    type: "passport",
    priority: 68,
    valueGroup: 1,
    regex:
      /(?:护照号码|护照号|护照|往来港澳通行证|往来台湾通行证|港澳通行证|台湾通行证|通行证|证件号码|证件号|passport(?:\s*(?:no\.?|number))?)\s*[:：=]?\s*([EGDSPH]\d{8}|[A-Z]{1,2}\d{7,8})(?![\dA-Za-z])/gi,
  },
  {
    type: "passport",
    priority: 67,
    regex: /(?<![A-Za-z0-9_-])[EG]\d{8}(?!\d)/g,
  },
  {
    type: "passport",
    priority: 66,
    regex: /(?<![A-Za-z0-9_-])[HM]\d{8,10}(?!\d)/g,
  },
  {
    type: "bank_card",
    priority: 61,
    regex: /(?<!\d)(?:\d{4}[ -]){3,4}\d{1,4}(?!\d)/g,
    validate: validBankCard,
  },
  {
    type: "bank_card",
    priority: 60,
    regex: /(?<!\d)\d{16,19}(?!\d)/g,
    validate: validBankCard,
  },
  {
    type: "name",
    priority: 58,
    valueGroup: 1,
    validateValue: validPersonName,
    regex:
      /(?:真实姓名|客户姓名|员工姓名|法定代表人|联系人|收件人|寄件人|持卡人|申请人|户名|姓名|法人|(?:mother|father|user|real|full|contact|customer)[_-]?name)[ \t]*[:：=][ \t]*["'“‘]?([\u4e00-\u9fa5·]{2,6})["'”’]?/gi,
  },
  {
    type: "name",
    priority: 57,
    valueGroup: 1,
    validateValue: validPersonName,
    regex:
      /(?:我叫|本人叫|名叫)\s*([\u4e00-\u9fa5·]{2,4})(?=[，,。.、\s！!？?；;]|$)/g,
  },
  {
    type: "name",
    priority: 56,
    valueGroup: 1,
    validateValue: validEnglishName,
    regex:
      /(?<![A-Za-z0-9_-])(?:full[_-]?name|real[_-]?name|contact[_-]?name|recipient|cardholder|name)\s*[:：=]\s*["']?([A-Z][a-z]+(?:\s+[A-Z][a-z]+){1,2})["']?/g,
  },
  {
    type: "address",
    priority: 48,
    valueGroup: 1,
    validateValue: validAddress,
    regex:
      /(?<![A-Za-z])(?:收货地址|联系地址|家庭住址|居住地址|详细地址|通信地址|通讯地址|办公地址|公司地址|住址|地址|Address)\s*[:：=]\s*["'“‘]?([^\s"'”’，,;；。：:]{6,80})["'”’]?/gi,
  },
  {
    type: "address",
    priority: 46,
    regex:
      /(?<![\u4e00-\u9fa5A-Za-z0-9])(?:[\u4e00-\u9fa5]{2,8}(?:省|自治区))?(?:[\u4e00-\u9fa5]{2,8}(?:市|自治州|地区|盟))?[\u4e00-\u9fa5]{2,8}(?:市|区|县|旗)(?:[\u4e00-\u9fa5]{1,20}(?:大道|路|街|道|巷|胡同|村|镇)(?:[\u4e00-\u9fa5A-Za-z0-9-]{0,16}(?:\d{1,5}(?:号楼|号院|号|弄|栋|幢|楼|单元|室|层)|[A-Za-z]座[\dA-Za-z-]{0,8})|[\u4e00-\u9fa5]{0,15}(?:小区|大厦|广场|花园|中心|家园|园区|园))|[\u4e00-\u9fa5]{1,20}(?:软件园|科技园|产业园|工业园|创业园|高新区|园区|小区|花园|家园|社区|大厦|广场|中心|小镇)(?:[\u4e00-\u9fa5]{0,12}(?:[A-Za-z0-9]座|座|栋|幢|楼|期|区))?(?:[A-Za-z]?-?\d{1,5}(?:号楼|号|栋|幢|楼|单元|室|层)?|[A-Za-z]-\d{1,5})*)/g,
    validate: (value) =>
      value.length >= 8 &&
      /(?:大道|路|街|道|巷|胡同|村|镇|软件园|科技园|产业园|工业园|创业园|园区|小区|花园|家园|社区|大厦|广场|中心|小镇)/.test(
        value,
      ),
  },
  {
    type: "ip",
    priority: 63,
    regex:
      /(?<![0-9A-Za-z:.])(?:[0-9A-Fa-f]{0,4}:){2,7}(?:\d{1,3}\.){3}\d{1,3}(?![0-9A-Za-z:])/g,
    validate: (value) => isIP(value) === 6,
  },
  {
    type: "ip",
    priority: 62,
    regex:
      /(?<![0-9A-Za-z:])[0-9A-Fa-f]{0,4}(?::[0-9A-Fa-f]{0,4}){2,7}(?![0-9A-Za-z:])/g,
    validate: (value) =>
      value !== "::" && !/^[a-f]::[a-f]$/i.test(value) && isIP(value) === 6,
  },
  {
    type: "ip",
    priority: 60,
    regex:
      /(?<![A-Za-z0-9._-])(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?!\d)(?!\.\d)/g,
  },
  {
    type: "phone",
    priority: 56,
    regex: /(?<!\d)(?:\+?86[- ]?)?1[3-9]\d[- ]\d{4}[- ]\d{4}(?!\d)/g,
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
    type: "mac_address",
    priority: 52,
    regex:
      /(?<![0-9A-Fa-f:-])(?:[0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2}(?![0-9A-Fa-f:-])/g,
    validate: validMacAddress,
  },
  {
    type: "domain",
    priority: 40,
    regex:
      /(?<![A-Za-z0-9@._-])(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+(?:com|net|org|io|ai|dev|app|co|cn|us|uk|de|jp|fr|ru|br|in|au|ca|info|biz|xyz|me|tv|cc|cloud|tech|example|local|internal|corp|lan|intranet)(?![A-Za-z0-9-])/gi,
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
  options?: FindSensitiveOptions,
): SensitiveMatch[] {
  if (!text) return [];
  const enabled = new Set(rules);
  const legacySecret = enabled.has("secret");
  const whitelistSet = new Set(
    (options?.whitelist ?? [])
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean),
  );
  const candidates: SensitiveMatch[] = [];
  for (const pattern of PATTERNS) {
    const directEnabled = enabled.has(pattern.type);
    const viaLegacySecret =
      !directEnabled && legacySecret && LEGACY_SECRET_SUBTYPES.has(pattern.type);
    if (!directEnabled && !viaLegacySecret) continue;
    const outputType: PrivacyRule = viaLegacySecret ? "secret" : pattern.type;
    pattern.regex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.regex.exec(text))) {
      if (match[0].length === 0) {
        pattern.regex.lastIndex += 1;
        continue;
      }
      if (pattern.validate && !pattern.validate(match[0])) continue;
      let span = matchSpan(match, pattern.valueGroup);
      if (span.end <= span.start) continue;
      if (pattern.valueGroup && LEGACY_SECRET_SUBTYPES.has(pattern.type)) {
        span = unwrapSpringEnvDefault(span);
      }
      if (pattern.validateValue && !pattern.validateValue(span.text)) continue;
      if (whitelistSet.has(span.text.trim().toLowerCase())) continue;
      candidates.push({
        ...(pattern.valueGroup ? { sourceStart: match.index } : {}),
        start: span.start,
        end: span.end,
        type: outputType,
        priority: pattern.priority,
        text: span.text,
      });
    }
  }
  const keywords = [...(options?.customKeywords ?? [])]
    .map((item) => item.trim())
    .filter(Boolean)
    .sort((left, right) => right.length - left.length);
  for (const keyword of keywords) {
    if (whitelistSet.has(keyword.toLowerCase())) continue;
    const asciiWord = /^[A-Za-z0-9_]+$/.test(keyword);
    const source = asciiWord
      ? `(?<![A-Za-z0-9_])${escapeRegExp(keyword)}(?![A-Za-z0-9_])`
      : escapeRegExp(keyword);
    const regex = new RegExp(source, "gi");
    let match: RegExpExecArray | null;
    while ((match = regex.exec(text))) {
      if (match[0].length === 0) {
        regex.lastIndex += 1;
        continue;
      }
      if (whitelistSet.has(match[0].trim().toLowerCase())) continue;
      candidates.push({
        start: match.index,
        end: match.index + match[0].length,
        type: "custom_keyword",
        priority: 85,
        text: match[0],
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
