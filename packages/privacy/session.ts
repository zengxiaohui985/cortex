import {
  base32Decode,
  base32Encode,
  base64UrlDecode,
  base64UrlEncode,
  buildAad,
  sivDecrypt,
  sivEncrypt,
} from "./crypto.ts";
import { findSensitive, splitVendorPrefix, VENDOR_PREFIXES } from "./detect.ts";
import { PrivacyKeyring } from "./keyring.ts";
import {
  HIGH_RISK_RULES,
  PrivacyConfigError,
  PrivacyLimitError,
  PrivacySecurityError,
  type PrivacyChannel,
  type PrivacyRule,
  type PrivacySession,
  type ResolvedPrivacyPolicy,
} from "./types.ts";

interface CipherCandidate {
  start: number;
  end: number;
  version: number;
  dataType: PrivacyRule;
  payload: string;
  encoding: "b64u" | "b32";
  vendorPrefix: string;
}

interface AuthenticatedCandidate {
  candidate: CipherCandidate;
  plaintext: Buffer;
}

const MAX_STREAM_HOLD = 1600;
const EMAIL_REGEX = /cx(\d+)-e-([A-Za-z0-9_-]+)@example\.com/g;
const DOMAIN_REGEX = /cx(\d+)-d\.([a-z2-7]+(?:\.[a-z2-7]+)*)\.example/gi;
const API_KEY_REGEX = /cx(\d+)-k-([A-Za-z0-9_-]+)/g;
const TYPED_REGEX =
  /cx(\d+):(email|domain|api_key|secret|password|access_token|cookie|private_key|certificate|db_connection|phone|id|passport|bank_card|name|address|ip|mac_address|custom_keyword):([A-Za-z0-9_-]*):/g;

function boundaryBefore(text: string, index: number): boolean {
  if (index <= 0) return true;
  return !/[A-Za-z0-9_-]/.test(text[index - 1]);
}

function vendorPrefixBefore(text: string, index: number): string {
  for (const prefix of VENDOR_PREFIXES) {
    const start = index - prefix.length;
    if (
      start >= 0 &&
      text.slice(start, index) === prefix &&
      boundaryBefore(text, start)
    ) {
      return prefix;
    }
  }
  return "";
}

function scanCipherCandidates(text: string): CipherCandidate[] {
  const found: CipherCandidate[] = [];
  EMAIL_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = EMAIL_REGEX.exec(text))) {
    found.push({
      start: match.index,
      end: match.index + match[0].length,
      version: Number(match[1]),
      dataType: "email",
      payload: match[2],
      encoding: "b64u",
      vendorPrefix: "",
    });
  }
  DOMAIN_REGEX.lastIndex = 0;
  while ((match = DOMAIN_REGEX.exec(text))) {
    found.push({
      start: match.index,
      end: match.index + match[0].length,
      version: Number(match[1]),
      dataType: "domain",
      payload: match[2].replace(/\./g, "").toLowerCase(),
      encoding: "b32",
      vendorPrefix: "",
    });
  }
  API_KEY_REGEX.lastIndex = 0;
  while ((match = API_KEY_REGEX.exec(text))) {
    const prefix = vendorPrefixBefore(text, match.index);
    const start = match.index - prefix.length;
    found.push({
      start,
      end: match.index + match[0].length,
      version: Number(match[1]),
      dataType: "api_key",
      payload: match[2],
      encoding: "b64u",
      vendorPrefix: prefix,
    });
  }
  TYPED_REGEX.lastIndex = 0;
  while ((match = TYPED_REGEX.exec(text))) {
    found.push({
      start: match.index,
      end: match.index + match[0].length,
      version: Number(match[1]),
      dataType: match[2] as PrivacyRule,
      payload: match[3],
      encoding: "b64u",
      vendorPrefix: "",
    });
  }
  const seen = new Set<string>();
  return found
    .filter((candidate) => {
      const key = `${candidate.start}:${candidate.end}:${candidate.dataType}:${candidate.vendorPrefix}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((left, right) => {
      if (left.start !== right.start) return left.start - right.start;
      return right.end - left.end;
    });
}

function uncoveredSpans(
  start: number,
  end: number,
  covered: readonly { start: number; end: number }[],
): { start: number; end: number }[] {
  const gaps: { start: number; end: number }[] = [];
  let cursor = start;
  for (const span of covered) {
    if (span.end <= cursor || span.start >= end) continue;
    if (span.start > cursor) gaps.push({ start: cursor, end: span.start });
    cursor = Math.max(cursor, span.end);
    if (cursor >= end) break;
  }
  if (cursor < end) gaps.push({ start: cursor, end });
  return gaps;
}

function buildWrapper(
  dataType: PrivacyRule,
  version: number,
  sealed: Buffer,
  vendorPrefix: string,
): string {
  if (dataType === "email") {
    const payload = base64UrlEncode(sealed);
    const local = `cx${version}-e-${payload}`;
    if (local.length <= 64) return `${local}@example.com`;
    return `cx${version}:email:${payload}:`;
  }
  if (dataType === "domain") {
    const payload = base32Encode(sealed);
    const segments = payload.match(/.{1,60}/g) ?? [payload];
    const wrapped = `cx${version}-d.${segments.join(".")}.example`;
    if (wrapped.length <= 253) return wrapped;
    return `cx${version}:domain:${base64UrlEncode(sealed)}:`;
  }
  if (dataType === "api_key" && vendorPrefix) {
    return `${vendorPrefix}cx${version}-k-${base64UrlEncode(sealed)}`;
  }
  return `cx${version}:${dataType}:${base64UrlEncode(sealed)}:`;
}

function decodeUtf8(value: Buffer): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(value);
  } catch {
    return null;
  }
}

function openerSuffix(text: string): string {
  const partial = text.match(
    /c(?:x(?:\d*(?:-(?:e-?|d\.?|k-?)?|:(?:[a-z_]*)?)?)?)?$/,
  );
  if (partial) {
    const baseStart = text.length - partial[0].length;
    for (const prefix of VENDOR_PREFIXES) {
      const start = baseStart - prefix.length;
      if (
        start >= 0 &&
        text.slice(start, baseStart) === prefix &&
        boundaryBefore(text, start)
      ) {
        return prefix + partial[0];
      }
    }
    return partial[0];
  }
  for (const prefix of VENDOR_PREFIXES) {
    const start = text.length - prefix.length;
    if (
      start >= 0 &&
      text.slice(start) === prefix &&
      boundaryBefore(text, start)
    ) {
      return prefix;
    }
  }
  let best = "";
  for (const prefix of VENDOR_PREFIXES) {
    for (let length = 1; length < prefix.length; length++) {
      const suffix = prefix.slice(0, length);
      if (
        suffix.length > best.length &&
        text.endsWith(suffix) &&
        boundaryBefore(text, text.length - suffix.length)
      ) {
        best = suffix;
      }
    }
  }
  return best;
}

function isClosedWrapper(value: string): boolean {
  if (/^cx\d+-e-/.test(value)) {
    return /^cx\d+-e-[A-Za-z0-9_-]+@example\.com/.test(value);
  }
  if (/^cx\d+-d\./i.test(value)) {
    return /^cx\d+-d\.[a-z2-7]+(?:\.[a-z2-7]+)*\.example/i.test(value);
  }
  if (/^cx\d+-k-/.test(value)) {
    const api = value.match(/^cx\d+-k-[A-Za-z0-9_-]+/);
    return api !== null && api[0].length < value.length;
  }
  if (
    /^cx\d+:(?:email|domain|api_key|secret|password|access_token|cookie|private_key|certificate|db_connection|phone|id|passport|bank_card|name|address|ip|mac_address|custom_keyword):/i.test(
      value,
    )
  ) {
    return /^cx\d+:(?:email|domain|api_key|secret|password|access_token|cookie|private_key|certificate|db_connection|phone|id|passport|bank_card|name|address|ip|mac_address|custom_keyword):[A-Za-z0-9_-]*:/i.test(
      value,
    );
  }
  return true;
}

function splitStreaming(value: string): { emit: string; hold: string } {
  const opener =
    /cx\d+(?:-e-|-d\.|-k-|:(?:email|domain|api_key|secret|password|access_token|cookie|private_key|certificate|db_connection|phone|id|passport|bank_card|name|address|ip|mac_address|custom_keyword):)/gi;
  let lastIndex = -1;
  let lastOpener = "";
  let match: RegExpExecArray | null;
  while ((match = opener.exec(value))) {
    lastIndex = match.index;
    lastOpener = match[0];
  }
  if (lastIndex >= 0) {
    let start = lastIndex;
    for (const prefix of VENDOR_PREFIXES) {
      const candidateStart = lastIndex - prefix.length;
      if (
        candidateStart >= 0 &&
        value.slice(candidateStart, lastIndex) === prefix &&
        boundaryBefore(value, candidateStart)
      ) {
        start = candidateStart;
        break;
      }
    }
    const openerText = value.slice(lastIndex, lastIndex + lastOpener.length);
    const afterOpener = value.slice(lastIndex + openerText.length);
    const syntactic = lastOpener + afterOpener;
    if (!isClosedWrapper(syntactic)) {
      if (syntactic.length > MAX_STREAM_HOLD) return { emit: value, hold: "" };
      return { emit: value.slice(0, start), hold: value.slice(start) };
    }
  }
  const hold = openerSuffix(value);
  if (hold) return { emit: value.slice(0, value.length - hold.length), hold };
  return { emit: value, hold: "" };
}

export class PrivacySessionImpl implements PrivacySession {
  readonly counts: Record<string, number> = {};
  private readonly policy: ResolvedPrivacyPolicy;
  private readonly scope: string;
  private readonly keyring: PrivacyKeyring;
  private readonly preview: boolean;
  private readonly enabled: boolean;
  private readonly allowToolRestore: boolean;
  private readonly maxValueBytes: number;
  private readonly tails = new Map<string, string>();

  constructor(
    policy: ResolvedPrivacyPolicy,
    scope: string,
    keyring: PrivacyKeyring,
    preview: boolean,
  ) {
    this.policy = policy;
    this.scope = scope;
    this.keyring = keyring;
    this.preview = preview;
    this.enabled = policy.enabled;
    this.allowToolRestore = policy.allowToolRestore;
    this.maxValueBytes = policy.maxValueBytes;
  }

  mask(text: string): string {
    if (!this.enabled || !text) return text;
    const valid = scanCipherCandidates(text)
      .map((candidate) => this.authenticate(candidate))
      .filter((item): item is AuthenticatedCandidate => item !== null)
      .map((item) => item.candidate);
    const matches = findSensitive(text, this.policy.rules, {
      customKeywords: this.policy.customKeywords,
      whitelist: this.policy.whitelist,
    });
    if (matches.length === 0) return text;
    const version = this.keyring.activeVersion;
    const key = this.keyring.key(version);
    if (!key) {
      throw new PrivacySecurityError("active privacy key is unavailable");
    }
    const replacements: { start: number; end: number; text: string }[] = [];
    for (const match of matches) {
      const gaps = uncoveredSpans(match.start, match.end, valid);
      for (const gap of gaps) {
        const value = text.slice(gap.start, gap.end);
        if (!value) continue;
        const { prefix, body } =
          match.type === "api_key"
            ? splitVendorPrefix(value)
            : { prefix: "", body: value };
        if (!body) continue;
        const bytes = Buffer.byteLength(body, "utf8");
        if (bytes > this.maxValueBytes) {
          throw new PrivacyLimitError(match.type, bytes);
        }
        const aad = buildAad(version, this.scope, match.type, prefix);
        const sealed = sivEncrypt(key, aad, Buffer.from(body, "utf8"));
        replacements.push({
          start: gap.start,
          end: gap.end,
          text: buildWrapper(match.type, version, sealed, prefix),
        });
        this.counts[match.type] = (this.counts[match.type] ?? 0) + 1;
      }
    }
    if (replacements.length === 0) return text;
    let output = text;
    for (let index = replacements.length - 1; index >= 0; index--) {
      const replacement = replacements[index];
      output =
        output.slice(0, replacement.start) +
        replacement.text +
        output.slice(replacement.end);
    }
    return output;
  }

  maskLiteral(value: string, type: PrivacyRule): string {
    if (!this.enabled || !value) return value;
    const valid = scanCipherCandidates(value)
      .map((candidate) => this.authenticate(candidate))
      .filter((item): item is AuthenticatedCandidate => item !== null);
    if (
      valid.length === 1 &&
      valid[0].candidate.start === 0 &&
      valid[0].candidate.end === value.length
    ) {
      return value;
    }
    if (valid.length > 0) {
      throw new PrivacySecurityError(
        "cannot re-mask authenticated ciphertext mixed with plaintext",
      );
    }
    const version = this.keyring.activeVersion;
    const key = this.keyring.key(version);
    if (!key) {
      throw new PrivacySecurityError("active privacy key is unavailable");
    }
    const { prefix, body } =
      type === "api_key"
        ? splitVendorPrefix(value)
        : { prefix: "", body: value };
    if (!body) return value;
    const bytes = Buffer.byteLength(body, "utf8");
    if (bytes > this.maxValueBytes) {
      throw new PrivacyLimitError(type, bytes);
    }
    const aad = buildAad(version, this.scope, type, prefix);
    const sealed = sivEncrypt(key, aad, Buffer.from(body, "utf8"));
    this.counts[type] = (this.counts[type] ?? 0) + 1;
    return buildWrapper(type, version, sealed, prefix);
  }

  restore(text: string, channel: PrivacyChannel = "text"): string {
    if (!this.enabled || !text) return text;
    const authenticated = scanCipherCandidates(text)
      .map((candidate) => this.authenticate(candidate))
      .filter((item): item is AuthenticatedCandidate => item !== null);
    if (authenticated.length === 0) return text;
    const replacements: { start: number; end: number; text: string }[] = [];
    let lastEnd = -1;
    for (const item of authenticated) {
      const { candidate } = item;
      if (candidate.start < lastEnd) continue;
      lastEnd = candidate.end;
      if (channel === "tool" && !this.allowToolRestore) {
        throw new PrivacySecurityError(
          "ciphertext is not allowed in tool arguments when tool restore is disabled",
        );
      }
      const plaintext = decodeUtf8(item.plaintext);
      if (plaintext === null) continue;
      replacements.push({
        start: candidate.start,
        end: candidate.end,
        text: candidate.vendorPrefix + plaintext,
      });
    }
    if (replacements.length === 0) return text;
    let output = text;
    for (let index = replacements.length - 1; index >= 0; index--) {
      const replacement = replacements[index];
      output =
        output.slice(0, replacement.start) +
        replacement.text +
        output.slice(replacement.end);
    }
    return output;
  }

  delta(chunk: string, flush = false, channel = "text"): string {
    if (!this.enabled) return chunk;
    const privacyChannel: PrivacyChannel =
      channel === "tool" || channel.startsWith("tool") ? "tool" : "text";
    const previous = this.tails.get(channel) ?? "";
    const combined = previous + chunk;
    if (flush) {
      this.tails.delete(channel);
      return this.restore(combined, privacyChannel);
    }
    const { emit, hold } = splitStreaming(combined);
    if (hold) this.tails.set(channel, hold);
    else this.tails.delete(channel);
    return this.restore(emit, privacyChannel);
  }

  resetStreamState(): void {
    this.tails.clear();
  }

  private authenticate(
    candidate: CipherCandidate,
  ): AuthenticatedCandidate | null {
    if (!Number.isInteger(candidate.version) || candidate.version < 1)
      return null;
    const key = this.keyring.key(candidate.version);
    if (!key) return null;
    let sealed: Buffer;
    try {
      sealed =
        candidate.encoding === "b64u"
          ? base64UrlDecode(candidate.payload)
          : base32Decode(candidate.payload);
    } catch {
      return null;
    }
    if (sealed.length < 17) return null;
    const aad = buildAad(
      candidate.version,
      this.scope,
      candidate.dataType,
      candidate.vendorPrefix,
    );
    const plaintext = sivDecrypt(key, aad, sealed);
    if (!plaintext) return null;
    return { candidate, plaintext };
  }
}

export function assertScope(scope: string): void {
  if (typeof scope !== "string" || scope.length === 0 || scope.length > 512) {
    throw new PrivacyConfigError("privacy scope must be a non-empty string");
  }
  if (scope.trim() !== scope) {
    throw new PrivacyConfigError(
      "privacy scope must not have leading or trailing whitespace",
    );
  }
  if (scope === "." || scope === "..") {
    throw new PrivacyConfigError(
      "privacy scope must be an identity, not a path",
    );
  }
  if (/[/\\\u0000-\u001f\u007f]/.test(scope)) {
    throw new PrivacyConfigError(
      "privacy scope must not contain path separators or control characters",
    );
  }
}
