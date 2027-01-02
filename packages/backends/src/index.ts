import path from "node:path";
import type {
  Backend,
  BackendAdmin,
  ChannelRegistryReader,
  SecretStore,
} from "@cortex/contracts";
import { AntigravityBackend, type AntigravityBackendOptions } from "./families/antigravity/index.ts";
import { CodexBackend, type CodexBackendOptions } from "./families/codex/index.ts";
import { LobsterAIBackend, type LobsterAIBackendOptions } from "./families/lobsterai/index.ts";
import { OpenAIHttpBackend, type OpenAIHttpConfig } from "./families/openai-http/index.ts";
import { PhanthyBackend, type PhanthyBackendOptions } from "./families/phanthy/index.ts";
import { TraeBackend, type TraeBackendOptions } from "./families/trae/index.ts";
import { WorkBuddyBackend, type WorkBuddyBackendOptions } from "./families/workbuddy/index.ts";

export { AntigravityBackend, CodexBackend, LobsterAIBackend, OpenAIHttpBackend, PhanthyBackend, TraeBackend, WorkBuddyBackend };
export type { AntigravityBackendOptions };

export interface ChannelCatalogEntry {
  id: string;
  name: string;
  family: string;
  hostExec: boolean;
  nativeHttp: boolean;
  checkinMode: "none" | "auto" | "desktop_launch_only";
  singleton: boolean;
  icon: string;
}

export const CHANNEL_CATALOG: readonly ChannelCatalogEntry[] = [
  { id: "codex", name: "Codex", family: "App-Server", hostExec: true, nativeHttp: false, checkinMode: "none", singleton: true, icon: "openai.svg" },
  { id: "trae-bridge", name: "TRAE", family: "Bridge", hostExec: false, nativeHttp: false, checkinMode: "auto", singleton: true, icon: "trae-color.svg" },
  { id: "phanthy", name: "PhanthyWork", family: "Desktop HTTP", hostExec: false, nativeHttp: true, checkinMode: "desktop_launch_only", singleton: true, icon: "phanthy.svg" },
  { id: "workbuddy-cn", name: "WorkBuddy 国内版", family: "ACP", hostExec: false, nativeHttp: false, checkinMode: "auto", singleton: true, icon: "workbuddy-cn.svg" },
  { id: "workbuddy-intl", name: "WorkBuddy 国际版", family: "ACP", hostExec: false, nativeHttp: false, checkinMode: "auto", singleton: true, icon: "workbuddy-intl.svg" },
  { id: "lobsterai", name: "LobsterAI", family: "HTTP", hostExec: false, nativeHttp: true, checkinMode: "auto", singleton: true, icon: "lobsterai.svg" },
  { id: "antigravity", name: "Antigravity", family: "ACP", hostExec: false, nativeHttp: false, checkinMode: "none", singleton: true, icon: "gemini-color.svg" },
  { id: "openai-custom", name: "自定义 OpenAI", family: "OpenAI HTTP", hostExec: false, nativeHttp: true, checkinMode: "none", singleton: false, icon: "openai-custom.svg" },
];

export class DynamicChannelRegistry implements ChannelRegistryReader {
  private readonly backends = new Map<string, Backend & BackendAdmin>();
  private readonly traceFile?: string;

  constructor(traceFile?: string) {
    this.traceFile = traceFile;
  }

  register(backend: Backend & BackendAdmin): void {
    this.backends.set(backend.descriptor.id, backend);
  }

  unregister(id: string): void {
    this.backends.delete(id);
  }

  list(): Backend[] {
    return [...this.backends.values()];
  }

  get(id: string): Backend | undefined {
    return this.backends.get(id);
  }

  getAdmin(id: string): BackendAdmin | undefined {
    return this.backends.get(id);
  }

  async closeAll(): Promise<void> {
    const tasks: Array<Promise<void> | void> = [];
    for (const b of this.backends.values()) {
      if (b.close) tasks.push(b.close());
    }
    await Promise.allSettled(tasks);
  }

  registerOpenAIInstance(cfg: OpenAIHttpConfig, secrets: SecretStore): OpenAIHttpBackend {
    const inst = new OpenAIHttpBackend(
      this.traceFile && !cfg.traceFile ? { ...cfg, traceFile: this.traceFile } : cfg,
      secrets,
    );
    this.register(inst);
    return inst;
  }
}

export interface DefaultRegistryOptions {
  dataDir?: string;
  codexOpts?: CodexBackendOptions;
  antigravityOpts?: AntigravityBackendOptions;
  traeOpts?: TraeBackendOptions;
  phanthyOpts?: PhanthyBackendOptions;
  lobsterOpts?: LobsterAIBackendOptions;
  workbuddyCnOpts?: WorkBuddyBackendOptions;
  workbuddyIntlOpts?: WorkBuddyBackendOptions;
}

export function createDefaultRegistry(
  secrets: SecretStore,
  openAIInstances: OpenAIHttpConfig[],
  opts?: DefaultRegistryOptions | CodexBackendOptions,
): DynamicChannelRegistry {
  // Backwards-compatible with direct CodexBackendOptions passed previously
  const isRegOpts =
    opts &&
    ("dataDir" in opts ||
      "codexOpts" in opts ||
      "antigravityOpts" in opts ||
      "traeOpts" in opts ||
      "phanthyOpts" in opts ||
      "lobsterOpts" in opts ||
      "workbuddyCnOpts" in opts ||
      "workbuddyIntlOpts" in opts);
  const regOpts: DefaultRegistryOptions = isRegOpts
    ? (opts as DefaultRegistryOptions)
    : { codexOpts: opts as CodexBackendOptions | undefined };

  const traceFile = regOpts.dataDir
    ? path.join(regOpts.dataDir, "debug-traces", "latest.jsonl")
    : undefined;
  const registry = new DynamicChannelRegistry(traceFile);
  const extraBlocked = regOpts.dataDir
    ? [regOpts.dataDir, ...(regOpts.codexOpts?.extraBlockedPaths ?? [])]
    : regOpts.codexOpts?.extraBlockedPaths;
  registry.register(
    new CodexBackend({
      ...regOpts.codexOpts,
      ...(extraBlocked?.length ? { extraBlockedPaths: extraBlocked } : {}),
    }),
  );
  registry.register(
    new AntigravityBackend({
      ...(traceFile ? { traceFile } : {}),
      ...regOpts.antigravityOpts,
    }),
  );
  registry.register(
    new TraeBackend({
      ...(regOpts.dataDir ? { bridgeRoot: path.join(regOpts.dataDir, "trae-bridge") } : {}),
      ...(traceFile ? { traceFile } : {}),
      ...regOpts.traeOpts,
    }),
  );
  registry.register(
    new PhanthyBackend({
      ...(traceFile ? { traceFile } : {}),
      ...regOpts.phanthyOpts,
    }),
  );
  registry.register(
    new LobsterAIBackend({
      ...(traceFile ? { traceFile } : {}),
      ...regOpts.lobsterOpts,
    }),
  );
  registry.register(
    new WorkBuddyBackend({
      region: "cn",
      secrets,
      ...(traceFile ? { traceFile } : {}),
      ...regOpts.workbuddyCnOpts,
    }),
  );
  registry.register(
    new WorkBuddyBackend({
      region: "intl",
      secrets,
      ...(traceFile ? { traceFile } : {}),
      ...regOpts.workbuddyIntlOpts,
    }),
  );
  for (const oa of openAIInstances) {
    registry.registerOpenAIInstance(oa, secrets);
  }
  return registry;
}
