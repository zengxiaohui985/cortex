// Offline key lifecycle helper. Never prints key material and never talks to
// the network. All destructive actions require an explicit matching
// `--confirm <action>` flag.
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  createRestrictedFileKeyStore,
  createSystemKeyStore,
  type KeyStoreAdapter,
} from "../packages/privacy/system-keys.ts";
import {
  openKeyringFromStore,
  resetKeyringInStore,
} from "../packages/privacy/keyring.ts";
import { PrivacyConfigError } from "../packages/privacy/types.ts";

export interface KeyMetadata {
  store: string;
  active: number;
  versions: number[];
  keyBytes: number;
}

function requireConfirmation(action: string, confirmation?: string): void {
  if (confirmation !== action) {
    throw new PrivacyConfigError(
      `privacy key ${action} requires explicit confirmation: pass --confirm ${action}`,
    );
  }
}

function metadataFor(
  store: KeyStoreAdapter,
  keyring: ReturnType<typeof openKeyringFromStore>,
): KeyMetadata {
  const metadata = keyring.metadata();
  return {
    store: store.kind,
    active: metadata.active,
    versions: metadata.versions,
    keyBytes: metadata.keyBytes,
  };
}

export function commandMetadata(
  store: KeyStoreAdapter,
  id: string,
): KeyMetadata {
  const keyring = openKeyringFromStore(store, id);
  return metadataFor(store, keyring);
}

export function commandRotate(
  store: KeyStoreAdapter,
  id: string,
  confirmation?: string,
): KeyMetadata {
  requireConfirmation("rotate", confirmation);
  const keyring = openKeyringFromStore(store, id);
  keyring.rotate();
  return metadataFor(store, keyring);
}

export function commandRevoke(
  store: KeyStoreAdapter,
  id: string,
  version: number,
  confirmation?: string,
): KeyMetadata {
  requireConfirmation("revoke", confirmation);
  if (!Number.isInteger(version)) {
    throw new PrivacyConfigError("privacy key version must be an integer");
  }
  const keyring = openKeyringFromStore(store, id);
  keyring.revoke(version);
  return metadataFor(store, keyring);
}

export function commandReset(
  store: KeyStoreAdapter,
  id: string,
  confirmation?: string,
): KeyMetadata {
  requireConfirmation("reset", confirmation);
  const keyring = resetKeyringInStore(store, id);
  return metadataFor(store, keyring);
}

interface ParsedArgs {
  command: string;
  storeKind: "system" | "file";
  path?: string;
  id: string;
  confirmation?: string;
  version?: number;
}

const USAGE = `Usage: node scripts/privacy-keys.ts <command> [options]

Commands:
  metadata                 Show active version / version list (never keys)
  rotate --confirm rotate   Create a new active key version
  revoke --version N --confirm revoke
                            Revoke an old key version
  reset --confirm reset     Destroy and recreate the keyring

Options:
  --store system|file       Key store (default: system)
  --path PATH               Required for --store file (absolute path)
  --id ID                   Logical key id (default: default)
`;

function parseArgs(argv: string[]): ParsedArgs {
  const parsed: ParsedArgs = {
    command: "",
    storeKind: "system",
    id: "default",
  };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    const next = (): string => {
      const value = argv[index + 1];
      if (value === undefined) {
        throw new PrivacyConfigError(`missing value for ${arg}`);
      }
      index++;
      return value;
    };
    switch (arg) {
      case "--store": {
        const value = next();
        if (value !== "system" && value !== "file") {
          throw new PrivacyConfigError(
            "privacy key store must be system or file",
          );
        }
        parsed.storeKind = value;
        break;
      }
      case "--path":
        parsed.path = resolve(next());
        break;
      case "--id": {
        const value = next();
        if (value.length === 0) {
          throw new PrivacyConfigError("privacy key id must not be empty");
        }
        parsed.id = value;
        break;
      }
      case "--confirm":
        parsed.confirmation = next();
        break;
      case "--version": {
        const value = Number(next());
        if (!Number.isInteger(value)) {
          throw new PrivacyConfigError(
            "privacy key version must be an integer",
          );
        }
        parsed.version = value;
        break;
      }
      case "--help":
      case "-h":
        parsed.command = "help";
        break;
      default:
        if (arg.startsWith("-")) {
          throw new PrivacyConfigError(`unknown option: ${arg}`);
        }
        if (parsed.command) {
          throw new PrivacyConfigError(`unexpected argument: ${arg}`);
        }
        parsed.command = arg;
    }
  }
  return parsed;
}

function storeForArgs(parsed: ParsedArgs): {
  store: KeyStoreAdapter;
  id: string;
} {
  if (parsed.storeKind === "file") {
    if (!parsed.path) {
      throw new PrivacyConfigError(
        "privacy file key store requires an explicit --path",
      );
    }
    return {
      store: createRestrictedFileKeyStore(parsed.path),
      id: resolve(parsed.path),
    };
  }
  return { store: createSystemKeyStore(), id: parsed.id };
}

export async function runCli(argv: string[]): Promise<number> {
  let parsed: ParsedArgs;
  try {
    parsed = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`);
    return 2;
  }

  if (parsed.command === "help" || parsed.command === "") {
    process.stdout.write(USAGE);
    return 0;
  }

  try {
    const { store, id } = storeForArgs(parsed);
    let result: KeyMetadata;
    switch (parsed.command) {
      case "metadata":
        result = commandMetadata(store, id);
        break;
      case "rotate":
        result = commandRotate(store, id, parsed.confirmation);
        break;
      case "revoke":
        if (parsed.version === undefined) {
          throw new PrivacyConfigError("privacy key revoke requires --version");
        }
        result = commandRevoke(store, id, parsed.version, parsed.confirmation);
        break;
      case "reset":
        result = commandReset(store, id, parsed.confirmation);
        break;
      default:
        throw new PrivacyConfigError(`unknown command: ${parsed.command}`);
    }
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`);
    return 1;
  }
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (invokedDirectly) {
  runCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      process.stderr.write(`${(error as Error).message}\n`);
      process.exitCode = 1;
    },
  );
}
