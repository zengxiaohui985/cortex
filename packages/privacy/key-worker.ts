import { parentPort, workerData } from "node:worker_threads";
import { openKeyringFromStoreAsync } from "./keyring.ts";
import {
  createRestrictedFileKeyStore,
  createSystemKeyStore,
} from "./system-keys.ts";

interface KeyWorkerInput {
  id?: unknown;
  filePath?: unknown;
  delayMs?: unknown;
  testMeta?: unknown;
}

function sleepSync(milliseconds: number): void {
  if (!Number.isFinite(milliseconds) || milliseconds <= 0) return;
  const shared = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(shared, 0, 0, Math.min(milliseconds, 10_000));
}

async function main(): Promise<void> {
  const input = (workerData ?? {}) as KeyWorkerInput;
  if (typeof input.id !== "string" || input.id.length === 0) {
    throw new Error("invalid key store id");
  }
  if (typeof input.delayMs === "number") sleepSync(input.delayMs);

  const store =
    typeof input.filePath === "string" && input.filePath.length > 0
      ? createRestrictedFileKeyStore(input.filePath)
      : createSystemKeyStore();
  const keyring = await openKeyringFromStoreAsync(store, input.id);

  const message: {
    ok: boolean;
    serialized?: unknown;
    meta?: unknown;
  } = { ok: true, serialized: keyring.serialize() };
  if (input.testMeta === true) {
    message.meta = {
      execArgv: process.execArgv.slice(),
      argv: process.argv.slice(2),
      envKeys: Object.keys(process.env),
    };
  }
  parentPort?.postMessage(message);
}

main().catch(() => {
  // Never include native helper output or key material in the failure message.
  parentPort?.postMessage({ ok: false });
});
