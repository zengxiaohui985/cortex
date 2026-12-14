import { createCipheriv, createDecipheriv, getCiphers } from "node:crypto";
import { PrivacyEngineError } from "./types.ts";

type SivCipher = ReturnType<typeof createCipheriv> & {
  setAAD(aad: Buffer): void;
  getAuthTag(): Buffer;
};

type SivDecipher = ReturnType<typeof createDecipheriv> & {
  setAAD(aad: Buffer): void;
  setAuthTag(tag: Buffer): void;
};

const SIV_ALGORITHM = "aes-256-siv";
const SIV_TAG_BYTES = 16;
const KEY_BYTES = 64;
const BASE32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

let verified = false;

function rawEncrypt(key: Buffer, aad: Buffer, plaintext: Buffer): Buffer {
  const cipher = createCipheriv(
    SIV_ALGORITHM,
    key,
    Buffer.alloc(0),
  ) as SivCipher;
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  if (tag.length !== SIV_TAG_BYTES) {
    throw new PrivacyEngineError(
      "unexpected AES-SIV authentication tag length",
    );
  }
  return Buffer.concat([tag, ciphertext]);
}

function rawDecrypt(key: Buffer, aad: Buffer, sealed: Buffer): Buffer | null {
  if (sealed.length < SIV_TAG_BYTES + 1) return null;
  try {
    const tag = sealed.subarray(0, SIV_TAG_BYTES);
    const ciphertext = sealed.subarray(SIV_TAG_BYTES);
    const decipher = createDecipheriv(
      SIV_ALGORITHM,
      key,
      Buffer.alloc(0),
    ) as SivDecipher;
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    return null;
  }
}

/**
 * Fail closed if the runtime does not provide the native RFC 5297 AES-256-SIV
 * primitive. GCM-SIV is explicitly not accepted as a substitute.
 */
export function assertSivSupport(): void {
  if (verified) return;
  if (!getCiphers().includes(SIV_ALGORITHM)) {
    throw new PrivacyEngineError(
      "native aes-256-siv is unavailable in this Node.js runtime; privacy protection is blocked",
    );
  }
  const key = Buffer.alloc(KEY_BYTES, 0x5a);
  const aad = Buffer.from("cortex-privacy-selftest", "utf8");
  const plaintext = Buffer.from("cortex-siv-self-test-value", "utf8");
  const first = rawEncrypt(key, aad, plaintext);
  const second = rawEncrypt(key, aad, plaintext);
  if (!first.equals(second)) {
    throw new PrivacyEngineError("AES-SIV self-test is not deterministic");
  }
  const roundTrip = rawDecrypt(key, aad, first);
  if (!roundTrip || !roundTrip.equals(plaintext)) {
    throw new PrivacyEngineError("AES-SIV self-test round-trip failed");
  }
  const tampered = Buffer.from(first);
  tampered[tampered.length - 1] ^= 0x01;
  if (rawDecrypt(key, aad, tampered) !== null) {
    throw new PrivacyEngineError(
      "AES-SIV self-test accepted tampered ciphertext",
    );
  }
  const wrongAad = rawDecrypt(key, Buffer.from("other-aad", "utf8"), first);
  if (wrongAad !== null) {
    throw new PrivacyEngineError("AES-SIV self-test accepted mismatched AAD");
  }
  verified = true;
}

export function sivEncrypt(
  key: Buffer,
  aad: Buffer,
  plaintext: Buffer,
): Buffer {
  if (key.length !== KEY_BYTES) {
    throw new PrivacyEngineError("AES-SIV key must be exactly 64 bytes");
  }
  return rawEncrypt(key, aad, plaintext);
}

export function sivDecrypt(
  key: Buffer,
  aad: Buffer,
  sealed: Buffer,
): Buffer | null {
  if (key.length !== KEY_BYTES) return null;
  return rawDecrypt(key, aad, sealed);
}

export function buildAad(
  version: number,
  scopeId: string,
  dataType: string,
  vendorPrefix: string,
): Buffer {
  const fields = [
    "cortex-privacy",
    `v${version}`,
    scopeId,
    dataType,
    vendorPrefix,
  ];
  const parts: Buffer[] = [];
  for (const field of fields) {
    const bytes = Buffer.from(field, "utf8");
    const length = Buffer.alloc(4);
    length.writeUInt32BE(bytes.length, 0);
    parts.push(length, bytes);
  }
  return Buffer.concat(parts);
}

export function base64UrlEncode(value: Buffer): string {
  return value.toString("base64url");
}

export function base64UrlDecode(value: string): Buffer {
  if (!/^[A-Za-z0-9_-]+$/.test(value) || value.length % 4 === 1) {
    throw new Error("invalid base64url");
  }
  const decoded = Buffer.from(value, "base64url");
  if (decoded.toString("base64url") !== value) {
    throw new Error("non-canonical base64url");
  }
  return decoded;
}

export function base32Encode(value: Buffer): string {
  let accumulator = 0;
  let bits = 0;
  let output = "";
  for (const byte of value) {
    accumulator = (accumulator << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(accumulator >>> (bits - 5)) & 31];
      bits -= 5;
    }
    accumulator &= bits === 0 ? 0 : (1 << bits) - 1;
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(accumulator << (5 - bits)) & 31];
  }
  return output;
}

export function base32Decode(value: string): Buffer {
  const normalized = value.toLowerCase();
  if (!/^[a-z2-7]+$/.test(normalized)) {
    throw new Error("invalid base32");
  }
  const remainder = normalized.length % 8;
  if (remainder === 1 || remainder === 3 || remainder === 6) {
    throw new Error("invalid base32 length");
  }
  let accumulator = 0;
  let bits = 0;
  const bytes: number[] = [];
  for (const char of normalized) {
    const index = BASE32_ALPHABET.indexOf(char);
    if (index < 0) throw new Error("invalid base32");
    accumulator = (accumulator << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bytes.push((accumulator >>> (bits - 8)) & 0xff);
      bits -= 8;
      accumulator &= bits === 0 ? 0 : (1 << bits) - 1;
    }
  }
  const decoded = Buffer.from(bytes);
  if (base32Encode(decoded) !== normalized) {
    throw new Error("non-canonical base32");
  }
  return decoded;
}

export const SIV_OVERHEAD_BYTES = SIV_TAG_BYTES;
export const SIV_KEY_BYTES = KEY_BYTES;
