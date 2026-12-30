import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { SecretStore } from "@cortex/contracts";
import { getPlatformAdapter } from "./adapters/registry.ts";

export class MemorySecretStore implements SecretStore {
  private readonly map = new Map<string, string>();

  async get(key: string): Promise<string | null> {
    return this.map.get(key) ?? null;
  }
  async set(key: string, value: string): Promise<void> {
    this.map.set(key, value);
  }
  async delete(key: string): Promise<void> {
    this.map.delete(key);
  }
  async has(key: string): Promise<boolean> {
    return this.map.has(key);
  }
  async healthCheck(): Promise<boolean> {
    return true;
  }
}

interface VaultPayload {
  iv: string;
  tag: string;
  data: string;
}

async function loadOrCreateMasterKey(keyFilePath: string): Promise<Buffer> {
  const pf = getPlatformAdapter();

  // 1. Prefer OS-native key vault (macOS Keychain / Windows DPAPI)
  const existing = await pf.keyVault.readMasterKey(keyFilePath);
  if (existing) {
    return existing;
  }

  const fresh = randomBytes(32);
  if (await pf.keyVault.writeMasterKey(keyFilePath, fresh)) {
    return fresh;
  }

  // 2. Local keyfile fallback (used in tests / headless sessions / CORTEX_DISABLE_KEYCHAIN=1)
  try {
    const raw = (await readFile(keyFilePath, "utf8")).trim();
    if (/^[0-9a-f]{64}$/i.test(raw)) {
      return Buffer.from(raw, "hex");
    }
  } catch {
    // create below
  }
  await mkdir(path.dirname(keyFilePath), { recursive: true });
  await writeFile(keyFilePath, fresh.toString("hex"), { mode: 0o600 });
  return fresh;
}

/**
 * Envelope-encrypted local SecretStore (AES-256-GCM 0600 vault file + OS Keychain master key).
 */
export class EnvelopeSecretStore implements SecretStore {
  private readonly vaultPath: string;
  private readonly keyFilePath: string;
  private masterKey: Buffer | null = null;
  private cache: Map<string, string> | null = null;

  constructor(vaultPath: string) {
    this.vaultPath = vaultPath;
    this.keyFilePath = `${vaultPath}.key`;
  }

  private async ensureLoaded(): Promise<void> {
    if (this.cache && this.masterKey) return;
    this.masterKey = await loadOrCreateMasterKey(this.keyFilePath);
    try {
      const raw = await readFile(this.vaultPath, "utf8");
      const payload = JSON.parse(raw) as VaultPayload;
      const decipher = createDecipheriv(
        "aes-256-gcm",
        this.masterKey,
        Buffer.from(payload.iv, "base64"),
      );
      decipher.setAuthTag(Buffer.from(payload.tag, "base64"));
      const plain = Buffer.concat([
        decipher.update(Buffer.from(payload.data, "base64")),
        decipher.final(),
      ]).toString("utf8");
      const obj = JSON.parse(plain) as Record<string, string>;
      this.cache = new Map(Object.entries(obj));
    } catch {
      this.cache = new Map();
    }
  }

  private async flush(): Promise<void> {
    if (!this.masterKey || !this.cache) return;
    await mkdir(path.dirname(this.vaultPath), { recursive: true });
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.masterKey, iv);
    const plain = JSON.stringify(Object.fromEntries(this.cache.entries()));
    const enc = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    const payload: VaultPayload = {
      iv: iv.toString("base64"),
      tag: tag.toString("base64"),
      data: enc.toString("base64"),
    };
    const tmp = `${this.vaultPath}.tmp.${process.pid}`;
    await writeFile(tmp, JSON.stringify(payload), { mode: 0o600 });
    await getPlatformAdapter().fs.replaceFileAtomic(tmp, this.vaultPath);
  }

  async get(key: string): Promise<string | null> {
    await this.ensureLoaded();
    return this.cache!.get(key) ?? null;
  }

  async set(key: string, value: string): Promise<void> {
    await this.ensureLoaded();
    this.cache!.set(key, value);
    await this.flush();
  }

  async delete(key: string): Promise<void> {
    await this.ensureLoaded();
    if (this.cache!.delete(key)) {
      await this.flush();
    }
  }

  async has(key: string): Promise<boolean> {
    await this.ensureLoaded();
    return this.cache!.has(key);
  }

  async healthCheck(): Promise<boolean> {
    try {
      await this.ensureLoaded();
      const probeKey = "__cortex_healthcheck__";
      await this.set(probeKey, "ok");
      const val = await this.get(probeKey);
      await this.delete(probeKey);
      return val === "ok";
    } catch {
      return false;
    }
  }
}
