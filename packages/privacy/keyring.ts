import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { Worker } from "node:worker_threads";
import {
  PrivacyConfigError,
  PrivacyEngineError,
  type ResolvedPrivacyPolicy,
} from "./types.ts";
import { SIV_KEY_BYTES } from "./crypto.ts";
import {
  createMemoryKeyStore,
  createRestrictedFileKeyStore,
  createSystemKeyStore,
  KEYRING_MARKER_INITIALIZING,
  KEYRING_MARKER_READY,
  type KeyStoreAdapter,
} from "./system-keys.ts";

export interface SerializedKeyring {
  schema: 1;
  active: number;
  keys: Record<string, string>;
}

type Persist = (keyring: PrivacyKeyring) => void;

export interface KeyringWorkerOptions {
  /**
   * Test-only: load through a temporary restricted file store instead of the
   * native system store. Production callers must never set this.
   */
  filePath?: string;
  /**
   * Test-only: block inside the worker to emulate a slow native key store.
   * This proves the caller's event loop is not held up during first init.
   */
  delayMs?: number;
  /**
   * Test-only: return non-sensitive worker diagnostics (execArgv, argv and
   * environment variable names) so the isolation contract can be asserted.
   */
  testMeta?: boolean;
}

export interface KeyringLoadOptions {
  /**
   * Test-only storage injection. Production callers must leave this unset so
   * the platform system key store (or the explicit restricted file store) is
   * used. Tests may pass a temporary-file or in-memory adapter.
   */
  store?: KeyStoreAdapter;
  /** Test-only: force a worker-backed load against a temporary file store. */
  workerTest?: KeyringWorkerOptions;
}

export interface KeyringWorkerLoadResult {
  keyring: PrivacyKeyring;
  meta?: {
    execArgv: string[];
    argv: string[];
    envKeys: string[];
  };
}

interface KeyringWorkerMessage {
  ok?: boolean;
  serialized?: unknown;
  meta?: {
    execArgv?: unknown;
    argv?: unknown;
    envKeys?: unknown;
  };
}

const SYNC_INIT_RETRIES = 10;
const SYNC_INIT_RETRY_MS = 10;
const ASYNC_INIT_TIMEOUT_MS = 5_000;
const ASYNC_INIT_POLL_MS = 25;
const WORKER_LOAD_TIMEOUT_MS = 30_000;
const WORKER_ENV_KEYS = [
  "PATH",
  "Path",
  "PATHEXT",
  "SystemRoot",
  "windir",
  "ComSpec",
  "TEMP",
  "TMP",
  "TMPDIR",
  "USERNAME",
  "USER",
  "HOME",
  "LOCALAPPDATA",
  "APPDATA",
] as const;

function decodeKey(value: Buffer | string): Buffer {
  const key = Buffer.isBuffer(value)
    ? Buffer.from(value)
    : Buffer.from(value, "base64");
  if (key.length !== SIV_KEY_BYTES) {
    throw new PrivacyConfigError("privacy key must be exactly 64 bytes");
  }
  return key;
}

function validVersion(version: number): void {
  if (!Number.isInteger(version) || version < 1 || version > 999) {
    throw new PrivacyConfigError(
      "privacy key version must be an integer between 1 and 999",
    );
  }
}

export class PrivacyKeyring {
  private readonly keyMap = new Map<number, Buffer>();
  private activeVersionValue = 1;
  private persist: Persist | null = null;

  constructor(
    entries: Record<string | number, Buffer | string>,
    active?: number,
    persist?: Persist,
  ) {
    for (const [rawVersion, value] of Object.entries(entries)) {
      const version = Number(rawVersion);
      validVersion(version);
      this.keyMap.set(version, decodeKey(value));
    }
    if (this.keyMap.size === 0) {
      throw new PrivacyConfigError(
        "privacy keyring must contain at least one key",
      );
    }
    const selected = active ?? Math.max(...this.keyMap.keys());
    validVersion(selected);
    if (!this.keyMap.has(selected)) {
      throw new PrivacyConfigError(
        "active privacy key version is not present in the keyring",
      );
    }
    this.activeVersionValue = selected;
    if (persist) this.persist = persist;
  }

  static generate(version = 1): PrivacyKeyring {
    validVersion(version);
    return new PrivacyKeyring(
      { [version]: randomBytes(SIV_KEY_BYTES) },
      version,
    );
  }

  static fromSerialized(value: SerializedKeyring): PrivacyKeyring {
    if (
      !value ||
      value.schema !== 1 ||
      typeof value.keys !== "object" ||
      value.keys === null
    ) {
      throw new PrivacyConfigError("invalid serialized privacy keyring");
    }
    const entries: Record<number, Buffer> = {};
    for (const [rawVersion, encoded] of Object.entries(value.keys)) {
      if (typeof encoded !== "string") {
        throw new PrivacyConfigError("invalid serialized privacy key");
      }
      entries[Number(rawVersion)] = decodeKey(encoded);
    }
    return new PrivacyKeyring(entries, value.active);
  }

  get activeVersion(): number {
    return this.activeVersionValue;
  }

  get versions(): number[] {
    return [...this.keyMap.keys()].sort((a, b) => a - b);
  }

  key(version: number): Buffer | undefined {
    const value = this.keyMap.get(version);
    return value ? Buffer.from(value) : undefined;
  }

  has(version: number): boolean {
    return this.keyMap.has(version);
  }

  add(version: number, key: Buffer | string): void {
    validVersion(version);
    if (this.keyMap.has(version)) {
      throw new PrivacyConfigError(
        `privacy key version ${version} already exists`,
      );
    }
    this.keyMap.set(version, decodeKey(key));
    this.save();
  }

  rotate(): number {
    const next = Math.max(...this.keyMap.keys()) + 1;
    validVersion(next);
    this.keyMap.set(next, randomBytes(SIV_KEY_BYTES));
    this.activeVersionValue = next;
    this.save();
    return next;
  }

  revoke(version: number): void {
    if (version === this.activeVersionValue) {
      throw new PrivacyConfigError(
        "cannot revoke the active privacy key version",
      );
    }
    if (!this.keyMap.has(version)) return;
    this.keyMap.delete(version);
    if (this.keyMap.size === 0) {
      throw new PrivacyConfigError(
        "cannot revoke the last privacy key version",
      );
    }
    this.save();
  }

  serialize(): SerializedKeyring {
    const keys: Record<string, string> = {};
    for (const [version, key] of this.keyMap) {
      keys[String(version)] = key.toString("base64");
    }
    return { schema: 1, active: this.activeVersionValue, keys };
  }

  metadata(): { active: number; versions: number[]; keyBytes: number } {
    return {
      active: this.activeVersionValue,
      versions: this.versions,
      keyBytes: SIV_KEY_BYTES,
    };
  }

  setPersistence(persist: Persist | null): void {
    this.persist = persist;
  }

  private save(): void {
    if (this.persist) this.persist(this);
  }
}

function sleepSync(milliseconds: number): void {
  const shared = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(shared, 0, 0, milliseconds);
}

function parseSerialized(raw: string): PrivacyKeyring {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new PrivacyEngineError(
      "privacy key material is unreadable or malformed; refusing to regenerate it",
    );
  }
  try {
    return PrivacyKeyring.fromSerialized(parsed as SerializedKeyring);
  } catch {
    throw new PrivacyEngineError(
      "privacy key material is invalid; refusing to regenerate it",
    );
  }
}

function attachPersistence(
  keyring: PrivacyKeyring,
  store: KeyStoreAdapter,
  id: string,
): void {
  keyring.setPersistence((next) => {
    store.write(id, JSON.stringify(next.serialize()));
    store.updateMarker(id, KEYRING_MARKER_READY);
  });
}

function cacheKey(store: KeyStoreAdapter, id: string): string {
  return `${store.kind}:${store.label}:${id}`;
}

const processKeyrings = new Map<string, PrivacyKeyring>();
const pendingWorkerLoads = new Map<string, Promise<KeyringWorkerLoadResult>>();

export function clearKeyringCache(store?: KeyStoreAdapter, id?: string): void {
  if (!store || id === undefined) {
    processKeyrings.clear();
    pendingWorkerLoads.clear();
    return;
  }
  const key = cacheKey(store, id);
  processKeyrings.delete(key);
  pendingWorkerLoads.delete(key);
}

function markReady(store: KeyStoreAdapter, id: string): void {
  if (!store.claimMarker(id, KEYRING_MARKER_INITIALIZING)) {
    // Marker already exists (legacy or crashed initialisation); upgrade it.
  }
  store.updateMarker(id, KEYRING_MARKER_READY);
}

function adoptParsedKeyring(
  store: KeyStoreAdapter,
  id: string,
  keyring: PrivacyKeyring,
  marker: string | null,
): PrivacyKeyring {
  if (marker !== KEYRING_MARKER_READY) markReady(store, id);
  attachPersistence(keyring, store, id);
  processKeyrings.set(cacheKey(store, id), keyring);
  return keyring;
}

function adoptKeyring(
  store: KeyStoreAdapter,
  id: string,
  raw: string,
  marker: string | null,
): PrivacyKeyring {
  return adoptParsedKeyring(store, id, parseSerialized(raw), marker);
}

function createFreshKeyring(
  store: KeyStoreAdapter,
  id: string,
): PrivacyKeyring {
  let created: PrivacyKeyring;
  try {
    created = PrivacyKeyring.generate(1);
    store.write(id, JSON.stringify(created.serialize()));
    store.updateMarker(id, KEYRING_MARKER_READY);
  } catch (error) {
    // Leave the marker in place: a failed first write must not silently reset
    // the key on the next attempt. Recovery is an explicit reset only.
    clearKeyringCache(store, id);
    if (error instanceof PrivacyEngineError) throw error;
    throw new PrivacyEngineError(
      "privacy key could not be persisted; privacy protection is blocked",
    );
  }
  attachPersistence(created, store, id);
  processKeyrings.set(cacheKey(store, id), created);
  return created;
}

function syncAwaitKey(store: KeyStoreAdapter, id: string): string | null {
  for (let attempt = 0; attempt < SYNC_INIT_RETRIES; attempt++) {
    sleepSync(SYNC_INIT_RETRY_MS);
    const appeared = store.read(id);
    if (appeared !== null) return appeared;
  }
  return null;
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolveDelay) => {
    setTimeout(resolveDelay, milliseconds);
  });
}

async function asyncAwaitKey(
  store: KeyStoreAdapter,
  id: string,
): Promise<string | null> {
  const deadline = Date.now() + ASYNC_INIT_TIMEOUT_MS;
  for (;;) {
    const appeared = store.read(id);
    if (appeared !== null) return appeared;
    if (Date.now() >= deadline) return null;
    await delay(ASYNC_INIT_POLL_MS);
  }
}

/**
 * Loads an existing keyring or initialises the first one. Initialisation is
 * guarded by an independent marker so a missing key with an existing marker is
 * a hard failure instead of a silent regeneration ("key loss reset").
 *
 * This synchronous variant is kept for compatibility (the file-backed loader
 * and CLI use it). It only polls briefly so callers that may race with another
 * process during first initialisation should prefer
 * {@link openKeyringFromStoreAsync}, which waits without blocking the event
 * loop. The store operations themselves remain synchronous.
 */
export function openKeyringFromStore(
  store: KeyStoreAdapter,
  id: string,
): PrivacyKeyring {
  const key = cacheKey(store, id);
  const cached = processKeyrings.get(key);
  if (cached) return cached;

  const marker = store.marker(id);
  const raw = store.read(id);

  if (raw !== null) return adoptKeyring(store, id, raw, marker);

  if (marker !== null) {
    if (marker === KEYRING_MARKER_INITIALIZING) {
      const appeared = syncAwaitKey(store, id);
      if (appeared !== null) {
        return adoptKeyring(store, id, appeared, KEYRING_MARKER_INITIALIZING);
      }
    }
    throw new PrivacyEngineError(
      "privacy key material is missing but the key store marker exists; refusing to regenerate the key (use an explicit reset to recover)",
    );
  }

  if (!store.claimMarker(id, KEYRING_MARKER_INITIALIZING)) {
    const appeared = syncAwaitKey(store, id);
    if (appeared !== null) {
      return adoptKeyring(store, id, appeared, KEYRING_MARKER_INITIALIZING);
    }
    throw new PrivacyEngineError(
      "privacy key initialisation is already in progress or the key is unavailable",
    );
  }

  return createFreshKeyring(store, id);
}

/**
 * Non-blocking counterpart of {@link openKeyringFromStore}. Use this from
 * async request paths (for example `createPrivacySession`) so a concurrent
 * first initialisation does not block the main event loop for up to the sync
 * retry budget. The marker/claim protocol is identical, so mixing the sync and
 * async loaders across processes remains safe.
 */
export async function openKeyringFromStoreAsync(
  store: KeyStoreAdapter,
  id: string,
): Promise<PrivacyKeyring> {
  const key = cacheKey(store, id);
  const cached = processKeyrings.get(key);
  if (cached) return cached;

  const marker = store.marker(id);
  const raw = store.read(id);

  if (raw !== null) return adoptKeyring(store, id, raw, marker);

  if (marker !== null) {
    if (marker === KEYRING_MARKER_INITIALIZING) {
      const appeared = await asyncAwaitKey(store, id);
      if (appeared !== null) {
        return adoptKeyring(store, id, appeared, KEYRING_MARKER_INITIALIZING);
      }
    }
    throw new PrivacyEngineError(
      "privacy key material is missing but the key store marker exists; refusing to regenerate the key (use an explicit reset to recover)",
    );
  }

  if (!store.claimMarker(id, KEYRING_MARKER_INITIALIZING)) {
    const appeared = await asyncAwaitKey(store, id);
    if (appeared !== null) {
      return adoptKeyring(store, id, appeared, KEYRING_MARKER_INITIALIZING);
    }
    throw new PrivacyEngineError(
      "privacy key initialisation is already in progress or the key is unavailable",
    );
  }

  return createFreshKeyring(store, id);
}

function workerEnvironment(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of WORKER_ENV_KEYS) {
    const value = process.env[key];
    if (typeof value === "string") env[key] = value;
  }
  return env;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string");
}

function workerMeta(
  message: KeyringWorkerMessage,
): KeyringWorkerLoadResult["meta"] {
  const meta = message.meta;
  if (!meta || typeof meta !== "object") return undefined;
  return {
    execArgv: stringList(meta.execArgv),
    argv: stringList(meta.argv),
    envKeys: stringList(meta.envKeys),
  };
}

function runKeyringWorker(
  id: string,
  options: KeyringWorkerOptions,
): Promise<KeyringWorkerMessage> {
  const workerData: Record<string, unknown> = { id };
  if (typeof options.filePath === "string" && options.filePath.length > 0) {
    workerData.filePath = options.filePath;
  }
  if (typeof options.delayMs === "number" && options.delayMs > 0) {
    workerData.delayMs = options.delayMs;
  }
  if (options.testMeta === true) workerData.testMeta = true;

  return new Promise((resolveWorker, rejectWorker) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const worker = new Worker(new URL("./key-worker.ts", import.meta.url), {
      // Never inherit --eval/--inspect or other debug CLI flags.
      execArgv: [],
      argv: [],
      // Only pass the minimum environment needed to find native helpers; no
      // application configuration or credential is forwarded to the worker.
      env: workerEnvironment(),
      workerData,
      stdout: true,
      stderr: true,
    });
    worker.stdout?.resume();
    worker.stderr?.resume();

    const finish = (action: () => void): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      worker.removeAllListeners();
      // Swallow a late error from forced termination so it can never become an
      // uncaught exception after we have already settled the load.
      worker.on("error", () => {});
      worker.stdout?.removeAllListeners();
      worker.stderr?.removeAllListeners();
      void worker.terminate();
      action();
    };

    timer = setTimeout(() => {
      finish(() => {
        rejectWorker(
          new PrivacyEngineError(
            "privacy key worker timed out; privacy protection is blocked",
          ),
        );
      });
    }, WORKER_LOAD_TIMEOUT_MS);

    worker.once("message", (message: KeyringWorkerMessage) => {
      finish(() => resolveWorker(message));
    });
    worker.once("error", () => {
      // Do not forward the worker error: it may contain native helper details.
      finish(() => {
        rejectWorker(
          new PrivacyEngineError(
            "privacy key worker failed; privacy protection is blocked",
          ),
        );
      });
    });
    worker.once("exit", (code) => {
      finish(() => {
        rejectWorker(
          new PrivacyEngineError(
            code === 0
              ? "privacy key worker ended without a result; privacy protection is blocked"
              : "privacy key worker failed; privacy protection is blocked",
          ),
        );
      });
    });
  });
}

function decodeWorkerKeyring(message: KeyringWorkerMessage): PrivacyKeyring {
  if (
    !message ||
    message.ok !== true ||
    !message.serialized ||
    typeof message.serialized !== "object"
  ) {
    throw new PrivacyEngineError(
      "privacy key worker returned no usable key material; privacy protection is blocked",
    );
  }
  try {
    return PrivacyKeyring.fromSerialized(
      message.serialized as SerializedKeyring,
    );
  } catch {
    throw new PrivacyEngineError(
      "privacy key worker returned invalid key material; privacy protection is blocked",
    );
  }
}

/**
 * Performs native-store initialisation inside a short-lived worker thread.
 *
 * The system stores (macOS keychain helper, Windows DPAPI) still run their
 * helper synchronously, which is fine inside this worker: the request event
 * loop stays free while the first key is created or read. Concurrent callers
 * share a single in-flight promise; only a successfully decoded keyring is
 * cached. Every failure clears the in-flight/cached state and is rethrown, so
 * there is no fallback to a fresh or plaintext key.
 */
export async function loadKeyringViaWorker(
  store: KeyStoreAdapter,
  id: string,
  options: KeyringWorkerOptions = {},
): Promise<KeyringWorkerLoadResult> {
  const key = cacheKey(store, id);
  const cached = processKeyrings.get(key);
  if (cached) return { keyring: cached };

  const pending = pendingWorkerLoads.get(key);
  if (pending) return await pending;

  const load = (async (): Promise<KeyringWorkerLoadResult> => {
    const message = await runKeyringWorker(id, options);
    const keyring = decodeWorkerKeyring(message);
    const adopted = adoptParsedKeyring(
      store,
      id,
      keyring,
      KEYRING_MARKER_READY,
    );
    pendingWorkerLoads.delete(key);
    return { keyring: adopted, meta: workerMeta(message) };
  })();
  pendingWorkerLoads.set(key, load);

  try {
    return await load;
  } catch (error) {
    pendingWorkerLoads.delete(key);
    processKeyrings.delete(key);
    throw error instanceof PrivacyEngineError
      ? error
      : new PrivacyEngineError(
          "privacy key worker failed; privacy protection is blocked",
        );
  }
}

export function createFileKeyring(path: string): PrivacyKeyring {
  const store = createRestrictedFileKeyStore(path);
  return openKeyringFromStore(store, resolve(path));
}

const testStores = new Map<string, KeyStoreAdapter>();

function isTestRuntime(): boolean {
  const context = process.env.NODE_TEST_CONTEXT;
  return typeof context === "string" && context.length > 0;
}

function defaultStoreForPolicy(policy: ResolvedPrivacyPolicy): KeyStoreAdapter {
  // The Node.js test runner gets an in-process fake store so the suite never
  // reads or writes the real OS keychain. Production defaults to the system
  // store and fails closed when that store is unavailable.
  if (isTestRuntime()) {
    const id = policy.keyStoreId || "default";
    let store = testStores.get(id);
    if (!store) {
      store = createMemoryKeyStore();
      testStores.set(id, store);
    }
    return store;
  }
  return createSystemKeyStore();
}

function storeForPolicy(policy: ResolvedPrivacyPolicy): {
  store: KeyStoreAdapter;
  id: string;
} {
  if (policy.allowFileKeyStore && policy.keyStorePath) {
    return {
      store: createRestrictedFileKeyStore(policy.keyStorePath),
      id: resolve(policy.keyStorePath),
    };
  }
  if (policy.allowFileKeyStore) {
    throw new PrivacyConfigError(
      "privacy file key store requires an explicit keyStorePath",
    );
  }
  return {
    store: defaultStoreForPolicy(policy),
    id: policy.keyStoreId || "default",
  };
}

export function keyringForPolicy(
  policy: ResolvedPrivacyPolicy,
  options?: KeyringLoadOptions,
): PrivacyKeyring {
  if (policy.keyring instanceof PrivacyKeyring) return policy.keyring;
  if (policy.keyring && typeof policy.keyring === "object") {
    return PrivacyKeyring.fromSerialized(policy.keyring as SerializedKeyring);
  }
  if (options?.store) {
    return openKeyringFromStore(options.store, policy.keyStoreId || "default");
  }
  const { store, id } = storeForPolicy(policy);
  return openKeyringFromStore(store, id);
}

export async function keyringForPolicyAsync(
  policy: ResolvedPrivacyPolicy,
  options?: KeyringLoadOptions,
): Promise<PrivacyKeyring> {
  if (policy.keyring instanceof PrivacyKeyring) return policy.keyring;
  if (policy.keyring && typeof policy.keyring === "object") {
    return PrivacyKeyring.fromSerialized(policy.keyring as SerializedKeyring);
  }
  const id = policy.keyStoreId || "default";
  if (options?.workerTest) {
    const store = createRestrictedFileKeyStore(
      options.workerTest.filePath ?? "",
    );
    const loaded = await loadKeyringViaWorker(store, id, options.workerTest);
    return loaded.keyring;
  }
  if (options?.store) {
    return openKeyringFromStoreAsync(options.store, id);
  }
  const { store, id: storeId } = storeForPolicy(policy);
  // Explicit file stores, synthetic test stores and previews keep using the
  // existing loader. Only the production default system store needs the
  // worker: its native helper is invoked through spawnSync and would otherwise
  // block every request while the first key is initialised.
  if ((policy.allowFileKeyStore && policy.keyStorePath) || isTestRuntime()) {
    return openKeyringFromStoreAsync(store, storeId);
  }
  return (await loadKeyringViaWorker(store, storeId)).keyring;
}

/**
 * Explicitly destroys and recreates the keyring in a store. The process cache
 * is invalidated before anything destructive happens and on every failure, so
 * a partly failed reset can never leave an old keyring usable in memory.
 */
export function resetKeyringInStore(
  store: KeyStoreAdapter,
  id: string,
): PrivacyKeyring {
  const key = cacheKey(store, id);
  processKeyrings.delete(key);
  try {
    store.remove(id);
    if (!store.claimMarker(id, KEYRING_MARKER_INITIALIZING)) {
      throw new PrivacyEngineError(
        "privacy key store could not be claimed for an explicit reset",
      );
    }
    return createFreshKeyring(store, id);
  } catch (error) {
    clearKeyringCache(store, id);
    if (error instanceof PrivacyEngineError) throw error;
    throw new PrivacyEngineError(
      "privacy key reset could not be persisted; privacy protection is blocked",
    );
  }
}

export function resetKeyringForPolicy(
  policy: ResolvedPrivacyPolicy,
  options?: KeyringLoadOptions,
): PrivacyKeyring {
  if (policy.keyring instanceof PrivacyKeyring) {
    return PrivacyKeyring.generate(1);
  }
  if (!options?.store && policy.keyring && typeof policy.keyring === "object") {
    return PrivacyKeyring.generate(1);
  }
  const { store, id } = options?.store
    ? { store: options.store, id: policy.keyStoreId || "default" }
    : storeForPolicy(policy);
  return resetKeyringInStore(store, id);
}
