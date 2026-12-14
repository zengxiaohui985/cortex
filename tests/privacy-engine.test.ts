import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCiphers } from "node:crypto";
import {
  assertSivSupport,
  createPrivacySession,
  PrivacyKeyring,
  PrivacyLimitError,
  PrivacySecurityError,
  resolvePolicy,
  validatePolicy,
  type PrivacySession,
} from "../packages/privacy/index.ts";

function makePolicy(rules: string[], extra: Record<string, unknown> = {}) {
  return resolvePolicy({
    privacy: { enabled: true, preset: "custom", rules, ...extra },
  });
}

async function makeSession(
  rules: string[],
  scope = "user-a",
  extra: Record<string, unknown> = {},
): Promise<PrivacySession> {
  return createPrivacySession(makePolicy(rules, extra), scope);
}

function payloadOf(wrapper: string, regex: RegExp): string {
  const match = wrapper.match(regex);
  assert.ok(match, `expected wrapper ${wrapper} to match ${regex}`);
  return match[1];
}

test("policy presets, legacy migration and validation", () => {
  const basic = resolvePolicy({ privacy: { enabled: true, preset: "basic" } });
  assert.deepEqual(basic.rules, ["api_key", "secret"]);
  const standard = resolvePolicy({
    privacy: { enabled: true, preset: "standard" },
  });
  assert.deepEqual(standard.rules, [
    "api_key",
    "secret",
    "email",
    "phone",
    "id",
  ]);
  const custom = resolvePolicy({
    privacy: { enabled: true, preset: "custom", rules: ["domain", "ip"] },
  });
  assert.deepEqual(custom.rules, ["domain", "ip"]);
  const legacy = resolvePolicy({ privacyMasking: true });
  assert.equal(legacy.enabled, true);
  assert.equal(legacy.preset, "custom");
  assert.deepEqual(legacy.rules, ["api_key", "secret", "email", "phone"]);
  const legacyOff = resolvePolicy({ privacyMasking: false });
  assert.equal(legacyOff.enabled, false);

  assert.throws(() =>
    validatePolicy({ enabled: true, preset: "basic", rules: ["nope"] }),
  );
  assert.throws(() =>
    validatePolicy({ enabled: true, preset: "strict", rules: [] }),
  );
  assert.throws(() =>
    validatePolicy({
      enabled: true,
      preset: "basic",
      rules: ["email", "email"],
    }),
  );
  assert.throws(() =>
    validatePolicy({ enabled: true, preset: "custom", rules: [] }),
  );
  assert.throws(() =>
    resolvePolicy({ privacy: { enabled: true, preset: "strict" } }),
  );
});

test("native AES-256-SIV is present and self-tests", () => {
  assert.ok(getCiphers().includes("aes-256-siv"));
  assert.doesNotThrow(() => assertSivSupport());
  assert.doesNotThrow(() => assertSivSupport());
});

test("masking is deterministic across sessions and serialized key restarts", async () => {
  const keyring = PrivacyKeyring.generate(1);
  const policy = makePolicy(["email"], { keyring });
  const first = await createPrivacySession(policy, "user-a");
  const second = await createPrivacySession(policy, "user-a");
  const source = "contact alice@corp.com today";
  const masked = first.mask(source);
  assert.equal(second.mask(source), masked);
  assert.match(masked, /cx1-e-[A-Za-z0-9_-]+@example\.com/);

  const restored = PrivacyKeyring.fromSerialized(keyring.serialize());
  const restarted = await createPrivacySession(
    makePolicy(["email"], { keyring: restored }),
    "user-a",
  );
  assert.equal(restarted.mask(source), masked);
  assert.equal(restarted.restore(masked), source);
});

test("scope isolation, key rotation and historical decryption", async () => {
  const keyring = PrivacyKeyring.generate(1);
  const source = "alice@corp.com";
  const a = await makeSession(["email"], "user-a", { keyring });
  const b = await makeSession(["email"], "user-b", { keyring });
  const maskedA = a.mask(source);
  assert.notEqual(b.mask(source), maskedA);
  assert.equal(b.restore(maskedA), maskedA);

  const version = keyring.rotate();
  assert.equal(version, 2);
  assert.deepEqual(keyring.versions, [1, 2]);
  const after = await makeSession(["email"], "user-a", { keyring });
  const masked2 = after.mask(source);
  assert.match(masked2, /^cx2-e-/);
  assert.notEqual(masked2, maskedA);
  assert.equal(after.restore(maskedA), source);
  assert.equal(after.restore(masked2), source);

  keyring.revoke(1);
  assert.equal(after.restore(maskedA), maskedA);
  assert.deepEqual(keyring.metadata().versions, [2]);
});

test("mask is idempotent and forged cx1 wrappers do not bypass detection", async () => {
  const session = await makeSession(["api_key", "secret", "email"]);
  const key = "sk-" + "B".repeat(32);
  const source = `mail alice@corp.com token ${key}`;
  const once = session.mask(source);
  assert.equal(session.mask(once), once);
  assert.ok(!once.includes(key));

  const phoneOnly = await makeSession(["phone"]);
  const emailCipher = session.mask("alice@corp.com");
  assert.equal(phoneOnly.mask(emailCipher), emailCipher);

  const forged = `cx1:api_key:${key}:`;
  const maskedForged = session.mask(forged);
  assert.notEqual(maskedForged, forged);
  assert.ok(!maskedForged.includes(key));
  assert.match(maskedForged, /sk-cx1-k-/);
});

test("email and domain wrappers keep shape within limits and degrade when oversized", async () => {
  const session = await makeSession(["email", "domain"]);
  const email = "alice@corp.com";
  const emailMasked = session.mask(email);
  assert.match(emailMasked, /^cx1-e-[A-Za-z0-9_-]+@example\.com$/);
  assert.equal(session.restore(emailMasked), email);

  const longEmail = `${"a".repeat(30)}@corp.com`;
  const longMasked = session.mask(longEmail);
  assert.match(longMasked, /^cx1:email:[A-Za-z0-9_-]+:$/);
  assert.equal(session.restore(longMasked), longEmail);

  const domain = "Sub.Example.COM";
  const domainMasked = session.mask(domain);
  assert.match(domainMasked, /^cx1-d\.([a-z2-7]+\.)*[a-z2-7]+\.example$/);
  assert.equal(session.restore(domainMasked), domain);

  const multiSegmentDomain = `${"a".repeat(30)}.${"b".repeat(20)}.com`;
  const multiSegmentMasked = session.mask(multiSegmentDomain);
  const segments = payloadOf(
    multiSegmentMasked,
    /^cx1-d\.([a-z2-7.]+)\.example$/,
  ).split(".");
  assert.ok(segments.length >= 2);
  assert.ok(segments.every((segment) => segment.length <= 60));
  assert.equal(session.restore(multiSegmentMasked), multiSegmentDomain);

  const longDomain = `${"a".repeat(60)}.${"b".repeat(60)}.${"c".repeat(40)}.com`;
  const longDomainMasked = session.mask(longDomain);
  assert.match(longDomainMasked, /^cx1:domain:[A-Za-z0-9_-]+:$/);
  assert.equal(session.restore(longDomainMasked), longDomain);
});

test("phone, ip, id and secret classification round-trip in preview text", async () => {
  const session = await createPrivacySession(
    makePolicy(["phone", "ip", "id", "secret"]),
    "user-a",
    true,
  );
  const phone = "13800138000";
  const ip = "192.168.1.10";
  const id = "11010519491231002X";
  const secret = "password=SuperSecret123";
  const source = `${phone} ${ip} ${id} ${secret}`;
  const masked = session.mask(source);
  assert.match(masked, /cx1:phone:[A-Za-z0-9_-]+:/);
  assert.match(masked, /cx1:ip:[A-Za-z0-9_-]+:/);
  assert.match(masked, /cx1:id:[A-Za-z0-9_-]+:/);
  assert.match(masked, /cx1:secret:[A-Za-z0-9_-]+:/);
  assert.equal(session.restore(masked), source);

  const production = await makeSession(["secret"]);
  const secretMasked = production.mask(secret);
  assert.notEqual(secretMasked, secret);
  assert.equal(production.restore(secretMasked), secret);
});

test("ciphertext restores automatically across text and tool channels unless tool restore is disabled", async () => {
  const keyring = PrivacyKeyring.generate(1);
  const rules = ["api_key", "secret", "email"];
  const session = await makeSession(rules, "user-a", { keyring });
  const key = "sk-" + "C".repeat(32);
  const maskedKey = session.mask(key);
  assert.match(maskedKey, /^sk-cx1-k-/);
  assert.equal(session.restore(maskedKey), key);
  assert.equal(session.restore(maskedKey, "tool"), key);

  const emailMasked = session.mask("alice@corp.com");
  assert.equal(session.restore(emailMasked, "tool"), "alice@corp.com");

  const blocking = await makeSession(rules, "user-a", {
    keyring,
    allowToolRestore: false,
  });
  assert.throws(
    () => blocking.restore(emailMasked, "tool"),
    PrivacySecurityError,
  );
  assert.throws(
    () => blocking.restore(maskedKey, "tool"),
    (error: unknown) =>
      error instanceof PrivacySecurityError && !error.message.includes(key),
  );
});

test("preview uses an independent temporary key and cannot decrypt production data", async () => {
  const production = await makeSession(["api_key", "email"], "user-a");
  const preview = await createPrivacySession(
    makePolicy(["api_key", "email"]),
    "user-a",
    true,
  );
  const key = "sk-" + "D".repeat(32);
  const previewMasked = preview.mask(key);
  assert.equal(preview.restore(previewMasked), key);

  const productionMasked = production.mask(key);
  assert.equal(production.restore(productionMasked), key);
  assert.equal(preview.restore(productionMasked), productionMasked);
  assert.equal(production.restore(previewMasked), previewMasked);
});

test("tampering, truncation and cross-type replay are rejected without changing structure", async () => {
  const session = await makeSession(["email", "phone", "domain"]);
  const emailMasked = session.mask("alice@corp.com");
  const emailPayload = payloadOf(
    emailMasked,
    /^cx1-e-([A-Za-z0-9_-]+)@example\.com$/,
  );
  const flippedChar = emailPayload[0] === "A" ? "B" : "A";
  const flipped = `cx1-e-${flippedChar}${emailPayload.slice(1)}@example.com`;
  assert.equal(session.restore(flipped), flipped);

  const truncated = emailMasked.slice(0, -1);
  assert.equal(session.restore(truncated), truncated);

  const phoneMasked = session.mask("13800138000");
  const phonePayload = payloadOf(phoneMasked, /^cx1:phone:([A-Za-z0-9_-]+):$/);
  const replayed = `cx1:email:${phonePayload}:`;
  assert.equal(session.restore(replayed), replayed);

  const preview = await createPrivacySession(
    makePolicy(["api_key"]),
    "user-a",
    true,
  );
  const apiMasked = preview.mask("sk-" + "Z".repeat(32));
  assert.equal(preview.restore(apiMasked), "sk-" + "Z".repeat(32));
  const tamperedPrefix = apiMasked.replace(/^sk-/, "pk-");
  assert.equal(preview.restore(tamperedPrefix), tamperedPrefix);
  const apiPayload = payloadOf(apiMasked, /^sk-cx1-k-([A-Za-z0-9_-]+)$/);
  const flippedApi = `sk-cx1-k-${apiPayload[0] === "A" ? "B" : "A"}${apiPayload.slice(1)}`;
  assert.equal(preview.restore(flippedApi), flippedApi);
});

test("streaming delta holds split wrappers and restores byte-by-byte splits", async () => {
  const keyring = PrivacyKeyring.generate(1);
  const rules = ["email", "phone", "ip", "domain", "api_key"];
  const masking = await makeSession(rules, "user-a", { keyring });
  const restoring = await makeSession(rules, "user-a", { keyring });
  const source =
    "mail alice@corp.com phone 13800138000 ip 10.0.0.7 site Example.COM key sk-" +
    "E".repeat(32);
  const masked = masking.mask(source);
  const expected = restoring.restore(masked);
  assert.ok(expected.includes("alice@corp.com"));
  assert.ok(expected.includes("sk-" + "E".repeat(32)));

  let output = "";
  for (const char of masked) {
    output += restoring.delta(char, false, "content");
  }
  output += restoring.delta("", true, "content");
  assert.equal(output, expected);
});

test("streaming delta restores inside JSON strings and preserves JSON.parse", async () => {
  const keyring = PrivacyKeyring.generate(1);
  const session = await makeSession(["email"], "user-a", { keyring });
  const cipher = (await makeSession(["email"], "user-a", { keyring })).mask(
    "alice@corp.com",
  );
  const json = JSON.stringify({
    arguments: { note: `send ${cipher} now`, value: "+" },
  });
  let output = "";
  for (let index = 0; index < json.length; index += 3) {
    output += session.delta(json.slice(index, index + 3), false, "content");
  }
  output += session.delta("", true, "content");
  assert.equal(
    output,
    JSON.stringify({
      arguments: { note: "send alice@corp.com now", value: "+" },
    }),
  );
  const parsed = JSON.parse(output);
  assert.equal(parsed.arguments.note, "send alice@corp.com now");
});

test("streaming tool channel restores ciphertext by default and blocks when disabled", async () => {
  const session = await makeSession(["api_key", "email"]);
  const emailMasked = session.mask("alice@corp.com");
  assert.equal(session.delta(emailMasked, true, "tool"), "alice@corp.com");
  const apiKey = "sk-" + "F".repeat(32);
  const apiMasked = session.mask(apiKey);
  assert.equal(session.delta(apiMasked, true, "tool"), apiKey);

  const blocking = await makeSession(["api_key", "email"], "user-a", {
    allowToolRestore: false,
  });
  const blockedEmail = blocking.mask("alice@corp.com");
  assert.throws(
    () => blocking.delta(blockedEmail, true, "tool"),
    PrivacySecurityError,
  );
});

test("counts are per data type and resetStreamState drops buffered tails", async () => {
  const session = await makeSession(["email", "phone"]);
  const masked = session.mask("a@b.com c@d.com 13800138000");
  assert.equal(session.counts.email, 2);
  assert.equal(session.counts.phone, 1);

  const partial = masked.slice(0, Math.min(10, masked.length));
  session.delta(partial, false, "content");
  session.resetStreamState();
  assert.equal(session.delta("", true, "content"), "");
});

test("oversized values fail closed with a typed limit error", async () => {
  const session = await makeSession(["secret"]);
  const source = `password=${"x".repeat(1100)}`;
  assert.throws(
    () => session.mask(source),
    (error: unknown) =>
      error instanceof PrivacyLimitError &&
      error.dataType === "secret" &&
      error.bytes > 1024 &&
      !error.message.includes("x".repeat(32)),
  );
});

test("disabled policy is a no-op and never requires encryption keys", async () => {
  const session = await createPrivacySession(
    resolvePolicy({ privacy: { enabled: false, preset: "basic" } }),
    "user-a",
  );
  const source = "alice@corp.com sk-" + "G".repeat(32);
  assert.equal(session.mask(source), source);
  assert.equal(session.restore(source), source);
  assert.equal(session.delta(source, false, "content"), source);
  assert.deepEqual(session.counts, {});
});

test("key file storage requires explicit opt-in, is 0600, and persists across sessions", async () => {
  const root = await mkdtemp(join(tmpdir(), "privacy-keys-"));
  const path = join(root, "keys.json");
  const key = "sk-" + "H".repeat(32);
  try {
    const optedOut = await makeSession(["api_key"], "user-a", {
      keyStorePath: path,
      keyring: undefined,
    });
    optedOut.mask(key);
    assert.equal(existsSync(path), false);

    const policy = makePolicy(["api_key"], {
      allowFileKeyStore: true,
      keyStorePath: path,
    });
    const first = await createPrivacySession(policy, "user-a");
    const masked = first.mask(key);
    assert.equal(existsSync(path), true);
    const mode = (await stat(path)).mode & 0o777;
    assert.equal(mode, 0o600);
    const stored = await readFile(path, "utf8");
    assert.ok(!stored.includes(key));
    assert.ok(stored.includes('"schema":1'));

    const second = await createPrivacySession(policy, "user-a");
    assert.equal(second.mask(key), masked);
    assert.equal(second.restore(masked), key);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("preset rules survive empty overrides and resolved policies keep options", () => {
  const fromEmpty = resolvePolicy({
    privacy: { enabled: true, preset: "basic", rules: [] },
  });
  assert.deepEqual(fromEmpty.rules, ["api_key", "secret"]);

  const keyring = PrivacyKeyring.generate(1);
  const resolved = resolvePolicy({
    privacy: {
      enabled: true,
      preset: "custom",
      rules: ["email"],
      allowToolRestore: true,
      allowFileKeyStore: true,
      keyStorePath: "/tmp/privacy-key.json",
      keyStoreId: "svc",
      maxValueBytes: 2048,
      keyring,
    },
  });
  const again = resolvePolicy(resolved as any);
  assert.equal(again.enabled, true);
  assert.equal(again.preset, "custom");
  assert.deepEqual(again.rules, ["email"]);
  assert.equal(again.allowToolRestore, true);
  assert.equal(again.allowFileKeyStore, true);
  assert.equal(again.keyStorePath, "/tmp/privacy-key.json");
  assert.equal(again.keyStoreId, "svc");
  assert.equal(again.maxValueBytes, 2048);
  assert.equal(again.keyring, keyring);
});

test("masks JSON passwords, assignments, Authorization, Cookie, Bearer, JWT and PEM", async () => {
  const session = await createPrivacySession(
    makePolicy(["secret"]),
    "user-a",
    true,
  );
  const json = '{"password":"secretvalue","name":"bob"}';
  const maskedJson = session.mask(json);
  const parsed = JSON.parse(maskedJson) as { password: string; name: string };
  assert.equal(parsed.name, "bob");
  assert.match(parsed.password, /^cx1:secret:[A-Za-z0-9_-]+:$/);
  assert.ok(!maskedJson.includes("secretvalue"));
  assert.equal(session.mask(maskedJson), maskedJson);
  assert.equal(session.restore(maskedJson), json);

  const assignment = session.mask("password=1234");
  assert.match(assignment, /^password=cx1:secret:[A-Za-z0-9_-]+:$/);
  assert.equal(session.restore(assignment), "password=1234");

  const quoted = session.mask('password="correct horse"');
  assert.match(quoted, /^password="cx1:secret:[A-Za-z0-9_-]+:"$/);
  assert.equal(session.restore(quoted), 'password="correct horse"');

  const auth = session.mask("Authorization: Bearer mysecrettoken1234");
  assert.match(auth, /^Authorization: cx1:secret:[A-Za-z0-9_-]+:$/);
  assert.equal(
    session.restore(auth),
    "Authorization: Bearer mysecrettoken1234",
  );

  const cookie = session.mask("Cookie: session=abcde1234");
  assert.match(cookie, /^Cookie: cx1:secret:[A-Za-z0-9_-]+:$/);
  assert.equal(session.restore(cookie), "Cookie: session=abcde1234");

  const bearer = session.mask("Bearer mysecrettoken1234");
  assert.match(bearer, /^Bearer cx1:secret:[A-Za-z0-9_-]+:$/);
  assert.equal(session.restore(bearer), "Bearer mysecrettoken1234");

  const jwt =
    "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U";
  const maskedJwt = session.mask(`token ${jwt}`);
  assert.ok(!maskedJwt.includes(jwt));
  assert.equal(session.restore(maskedJwt), `token ${jwt}`);

  const pem = [
    "-----BEGIN RSA PRIVATE KEY-----",
    "MIIBOgIBAAJBAKj34GkxFhD90vcNLYLInFEX6Ppy1tPf9Cnzj4p4WGeKLs1Pt8Qu",
    "KUpRKfFLfRYC9AIKjbJTWit+CqvjWYzvQwECAwEAAQJAIJLixBy2qpFoS4DSmoEm",
    "-----END RSA PRIVATE KEY-----",
  ].join("\n");
  const maskedPem = session.mask(pem);
  assert.ok(
    !maskedPem.includes(
      "MIIBOgIBAAJBAKj34GkxFhD90vcNLYLInFEX6Ppy1tPf9Cnzj4p4WGeKLs1Pt8Qu",
    ),
  );
  assert.match(maskedPem, /^cx1:secret:[A-Za-z0-9_-]+:$/);
  assert.equal(session.restore(maskedPem), pem);
});

test("plaintext touching an authenticated ciphertext is still masked", async () => {
  const keyring = PrivacyKeyring.generate(1);
  const email = await makeSession(["email"], "user-a", { keyring });
  const secret = await makeSession(["secret"], "user-a", { keyring });
  const emailCipher = email.mask("alice@corp.com");

  const trailing = `password=${emailCipher}XYZsecret12345`;
  const maskedTrailing = secret.mask(trailing);
  assert.ok(maskedTrailing.includes(emailCipher));
  assert.ok(!maskedTrailing.includes("XYZsecret12345"));
  assert.match(
    maskedTrailing,
    /^password=cx1-e-[A-Za-z0-9_-]+@example\.comcx1:secret:[A-Za-z0-9_-]+:$/,
  );
  assert.equal(secret.mask(maskedTrailing), maskedTrailing);

  const leading = `password=XYZsecret12345${emailCipher}`;
  const maskedLeading = secret.mask(leading);
  assert.ok(maskedLeading.includes(emailCipher));
  assert.ok(!maskedLeading.includes("XYZsecret12345"));
  assert.equal(secret.mask(maskedLeading), maskedLeading);
});

test("non-canonical base64url and base32 ciphertext is rejected", async () => {
  const email = await makeSession(["email"]);
  const masked = email.mask("alice1@corp.com");
  const payload = payloadOf(masked, /^cx1-e-([A-Za-z0-9_-]+)@example\.com$/);
  const base64Alphabet =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const b64 = [...payload];
  const b64Index = base64Alphabet.indexOf(b64[b64.length - 1]);
  assert.equal(b64Index % 16, 0);
  b64[b64.length - 1] = base64Alphabet[b64Index + 1];
  const nonCanonicalB64 = `cx1-e-${b64.join("")}@example.com`;
  assert.notEqual(nonCanonicalB64, masked);
  assert.equal(email.restore(nonCanonicalB64), nonCanonicalB64);

  const domain = await makeSession(["domain"]);
  const maskedDomain = domain.mask("Sub.Example.COM");
  const domainPayload = payloadOf(
    maskedDomain,
    /^cx1-d\.([a-z2-7.]+)\.example$/,
  ).replace(/\./g, "");
  const base32Alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  const b32 = [...domainPayload];
  const b32Index = base32Alphabet.indexOf(b32[b32.length - 1]);
  assert.equal(b32Index % 4, 0);
  b32[b32.length - 1] = base32Alphabet[b32Index + 1];
  const nonCanonicalB32 = `cx1-d.${b32.join("")}.example`;
  assert.notEqual(nonCanonicalB32, maskedDomain);
  assert.equal(domain.restore(nonCanonicalB32), nonCanonicalB32);
});

test("streaming keeps a complete vendor prefix that precedes a ciphertext", async () => {
  const keyring = PrivacyKeyring.generate(1);
  const session = await createPrivacySession(
    makePolicy(["api_key"], { keyring }),
    "user-a",
    true,
  );
  const source = "key sk-" + "E".repeat(32);
  const masked = session.mask(source);
  assert.match(masked, /^key sk-cx1-k-/);
  let output = "";
  for (const char of masked) output += session.delta(char, false, "content");
  output += session.delta("", true, "content");
  assert.equal(output, source);
});
