import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { mkdir, open, readFile, rm } from "node:fs/promises";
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

function isEnoent(err: unknown): boolean {
  return Boolean(
    err && typeof err === "object" && "code" in err && (err as { code: unknown }).code === "ENOENT",
  );
}

async function readLocalKeyFile(keyFilePath: string): Promise<Buffer | null> {
  try {
    const raw = (await readFile(keyFilePath, "utf8")).trim();
    if (/^[0-9a-f]{64}$/i.test(raw)) {
      return Buffer.from(raw, "hex");
    }
    throw new Error(`本地密钥文件格式损坏: ${keyFilePath}`);
  } catch (err) {
    if (isEnoent(err)) return null;
    throw err;
  }
}

async function loadOrCreateMasterKey(
  keyFilePath: string,
  vaultExists: boolean,
): Promise<Buffer> {
  const pf = getPlatformAdapter();

  // 1. Prefer OS-native key vault (macOS Keychain / Windows DPAPI).
  //    Transient errors/locked keychains throw here rather than silently rotating the key.
  const existingVaultKey = await pf.keyVault.readMasterKey(keyFilePath);
  if (existingVaultKey) {
    return existingVaultKey;
  }

  // 2. Check existing local keyfile BEFORE generating anything new (preserves vaults created under CORTEX_DISABLE_KEYCHAIN=1).
  const existingLocalKey = await readLocalKeyFile(keyFilePath);
  if (existingLocalKey) {
    return existingLocalKey;
  }

  // 3. Invariant I1: NEVER generate or overwrite a master key if an encrypted vault already exists on disk.
  if (vaultExists) {
    throw new Error(
      `检测到已存在的加密保险箱 (${path.basename(path.dirname(keyFilePath))}) 但无法读取主密钥，已拒绝覆盖`,
    );
  }

  const fresh = randomBytes(32);
  if (await pf.keyVault.writeMasterKey(keyFilePath, fresh)) {
    return fresh;
  }

  // Local keyfile fallback (tests / headless sessions / CORTEX_DISABLE_KEYCHAIN=1)
  await mkdir(path.dirname(keyFilePath), { recursive: true, mode: 0o700 });
  const fh = await open(
    keyFilePath,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0),
    0o600,
  );
  try {
    await fh.writeFile(fresh.toString("hex"), "utf8");
    await fh.sync();
  } finally {
    await fh.close();
  }
  return fresh;
}

/**
 * Envelope-encrypted local SecretStore (AES-256-GCM 0600 vault file + OS Keychain/DPAPI master key).
 */
export class EnvelopeSecretStore implements SecretStore {
  private readonly vaultPath: string;
  private readonly keyFilePath: string;
  private masterKey: Buffer | null = null;
  private cache: Map<string, string> | null = null;
  private loadPromise: Promise<void> | null = null;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(vaultPath: string) {
    this.vaultPath = vaultPath;
    this.keyFilePath = `${vaultPath}.key`;
  }

  private async readExistingVaultRaw(): Promise<string | null> {
    try {
      return await readFile(this.vaultPath, "utf8");
    } catch (err) {
      if (isEnoent(err)) return null;
      throw err;
    }
  }

  private async ensureLoaded(): Promise<void> {
    if (this.cache && this.masterKey) return;
    if (!this.loadPromise) {
      this.loadPromise = (async () => {
        const raw = await this.readExistingVaultRaw();
        const masterKey = await loadOrCreateMasterKey(this.keyFilePath, raw !== null);
        if (raw === null) {
          this.masterKey = masterKey;
          this.cache = new Map();
          return;
        }
        const payload = JSON.parse(raw) as VaultPayload;
        const decipher = createDecipheriv(
          "aes-256-gcm",
          masterKey,
          Buffer.from(payload.iv, "base64"),
        );
        decipher.setAuthTag(Buffer.from(payload.tag, "base64"));
        const plain = Buffer.concat([
          decipher.update(Buffer.from(payload.data, "base64")),
          decipher.final(),
        ]).toString("utf8");
        const obj = JSON.parse(plain) as Record<string, unknown>;
        if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
          throw new Error("secrets.vault 明文结构非法");
        }
        const loaded = new Map<string, string>();
        for (const [k, v] of Object.entries(obj)) {
          if (typeof v === "string") loaded.set(k, v);
        }
        this.masterKey = masterKey;
        this.cache = loaded;
      })().finally(() => {
        this.loadPromise = null;
      });
    }
    await this.loadPromise;
  }

  private async flush(): Promise<void> {
    if (!this.masterKey || !this.cache) return;
    await mkdir(path.dirname(this.vaultPath), { recursive: true, mode: 0o700 });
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
    const tmp = `${this.vaultPath}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`;
    const fh = await open(
      tmp,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0),
      0o600,
    );
    try {
      await fh.writeFile(JSON.stringify(payload), "utf8");
      await fh.sync();
    } catch (err) {
      await fh.close().catch(() => {});
      await rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
    await fh.close();
    await getPlatformAdapter().fs.replaceFileAtomic(tmp, this.vaultPath);
  }

  private runSerializedWrite(fn: () => Promise<void>): Promise<void> {
    const next = this.writeQueue.then(fn, fn);
    this.writeQueue = next.catch(() => {});
    return next;
  }

  async get(key: string): Promise<string | null> {
    await this.ensureLoaded();
    return this.cache!.get(key) ?? null;
  }

  async set(key: string, value: string): Promise<void> {
    await this.runSerializedWrite(async () => {
      await this.ensureLoaded();
      const hadPrev = this.cache!.has(key);
      const prev = this.cache!.get(key);
      this.cache!.set(key, value);
      try {
        await this.flush();
      } catch (err) {
        if (hadPrev) this.cache!.set(key, prev!);
        else this.cache!.delete(key);
        throw err;
      }
    });
  }

  async delete(key: string): Promise<void> {
    await this.runSerializedWrite(async () => {
      await this.ensureLoaded();
      if (!this.cache!.has(key)) return;
      const prev = this.cache!.get(key)!;
      this.cache!.delete(key);
      try {
        await this.flush();
      } catch (err) {
        this.cache!.set(key, prev);
        throw err;
      }
    });
  }

  async has(key: string): Promise<boolean> {
    await this.ensureLoaded();
    return this.cache!.has(key);
  }

  async healthCheck(): Promise<boolean> {
    try {
      await this.ensureLoaded();
      if (!this.masterKey) return false;
      // Verify AES-256-GCM roundtrip strictly in memory without mutating disk on startup
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", this.masterKey, iv);
      const enc = Buffer.concat([cipher.update("cortex-vault-probe", "utf8"), cipher.final()]);
      const decipher = createDecipheriv("aes-256-gcm", this.masterKey, iv);
      decipher.setAuthTag(cipher.getAuthTag());
      const dec = Buffer.concat([decipher.update(enc), decipher.final()]).toString("utf8");
      return dec === "cortex-vault-probe";
    } catch {
      return false;
    }
  }
}
