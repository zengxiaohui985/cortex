import { resolveEffortForModel } from "./routing-pool.ts";
import {
  inspectMiniMax,
  verifyMiniMaxBinary,
} from "../backend-adapters/minimax-client.ts";
import {
  inspectLobsterAI,
  readLobsterAIDesktopVersion,
} from "../backend-adapters/lobsterai-client.ts";
import {
  inspectDoubao,
  verifyDoubaoBinary,
} from "../backend-adapters/doubao-client.ts";
import { inspectQoder } from "../backend-adapters/qoder-client.ts";
import {
  inspectTrae,
  verifyTraeBinary,
} from "../backend-adapters/trae-client.ts";
import { inspectTraeDirect } from "../backend-adapters/trae-direct-client.ts";
import {
  discoverCodeBuddyCli,
  discoverWorkBuddyDesktop,
  workBuddyDormantMessage,
  inspectCodeBuddyIntl,
  inspectWorkBuddy,
} from "../backend-adapters/workbuddy-client.ts";
import { inspectPhanthy } from "../backend-adapters/phanthy.ts";
import {
  findInstalledDesktop,
  readDesktopVersion,
} from "../backend-adapters/desktop-layout.mjs";
import { locateClients, windowsVersionCommand } from "./locator.ts";
import { resolveCliSpawn } from "./platform.ts";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { inspectCodex, sharedCodexServer } from "../backend-adapters/codex.ts";
import {
  antigravityModels,
  verifyAgyBinary,
} from "../backend-adapters/antigravity.ts";
import { BackendError } from "../backend-adapters/error.ts";
const exec = promisify(execFile);
/** Historical tested versions for diagnostics only; never an allowlist. */
export const verifiedClients = {
  codex: "0.165.0-alpha.1.2",
  antigravity: "1.5.30",
  opencode: "1.18.31",
  phanthy: "2.56.1",
  workbuddy: "5.8.3",
  trae: "0.218.0",
  qoder: "0.6.1",
  minimax: "0.8.2",
};
export async function installedClientVersions() {
  const commands: { id: string; file: string; args: string[] }[] = [
    { id: "codex", file: "codex", args: ["--version"] },
    { id: "opencode", file: "opencode", args: ["--version"] },
    {
      id: "phanthy",
      file: "/usr/bin/plutil",
      args: [
        "-extract",
        "CFBundleShortVersionString",
        "raw",
        "-o",
        "-",
        "/Applications/PhanthyWork.app/Contents/Info.plist",
      ],
    },
  ];
  const locations = process.platform === "win32" ? locateClients() : [];
  const versions = Object.fromEntries(
    await Promise.all(
      commands.map(async (c) => {
        try {
          const located = locations.find(
            (item) => item.id === c.id + "-client" && item.found,
          )?.path;
          if (c.file === "/usr/bin/plutil" && process.platform !== "darwin") {
            if (!located || process.platform !== "win32") return [c.id, null];
            const { stdout } = await exec(
              "powershell.exe",
              [
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "$v = (Get-Item -LiteralPath $env:CORTEX_VERSION_FILE).VersionInfo; if ($v.ProductVersion) { $v.ProductVersion } else { $v.FileVersion }",
              ],
              {
                timeout: 5000,
                windowsHide: true,
                maxBuffer: 8192,
                env: { ...process.env, CORTEX_VERSION_FILE: located },
              },
            );
            return [c.id, stdout.match(/\d+\.\d+[^\s]*/)?.[0] ?? null];
          }
          const binary =
            located ||
            (process.platform === "win32" &&
            (c.id === "opencode" || c.id === "codex")
              ? windowsVersionCommand(c.id)
              : c.file);
          const target = resolveCliSpawn(binary, c.args);
          const r = await exec(target.command, target.args, {
            windowsHide: true,
            timeout: 3000,
            maxBuffer: 8192,
          });
          return [c.id, r.stdout.match(/\d+\.\d+[^\s]*/)?.[0] ?? null];
        } catch {
          return [c.id, null];
        }
      }),
    ),
  );
  const antigravity = await verifyAgyBinary().catch(() => null);
  const workbuddy =
    (await discoverCodeBuddyCli().then(
      (c) => (c ? `cli ${c.version}` : null),
      () => null,
    )) ??
    (await discoverWorkBuddyDesktop().then(
      (e) => e.version,
      () => null,
    ));
  const trae = await verifyTraeBinary().catch(() => null);
  const minimax = await verifyMiniMaxBinary().catch(() => null);
  const lobsterai = await readLobsterAIDesktopVersion().catch(() => null);
  const doubao = await verifyDoubaoBinary().catch(() => null);
  let qoder: string | null = null;
  try {
    const layout = findInstalledDesktop("qoder");
    if (layout) qoder = readDesktopVersion(layout);
  } catch {}
  return {
    ...versions,
    antigravity,
    workbuddy,
    trae,
    minimax,
    qoder,
    lobsterai,
    doubao,
  };
}
export type BackendInspection = { loginRequired?: boolean; models: any[] };
type Check = {
  backend: string;
  ready: boolean;
  code: string;
  checkedAt: string;
  modelCount: number;
  models: any[];
};
export class ReadinessService {
  private cache = new Map<
    string,
    { freshUntil: number; staleUntil: number; value: Check }
  >();
  private pending = new Map<string, Promise<Check>>();
  private probes: Record<
    string,
    (refresh?: boolean) => Promise<BackendInspection>
  >;
  private versions: () => Promise<Record<string, string | null>>;
  private versionsPromise?: Promise<Record<string, string | null>>;
  private now: () => number;
  private freshTtlMs: number;
  private maxStaleMs: number;
  constructor(
    options: {
      probes?: Record<
        string,
        (refresh?: boolean) => Promise<BackendInspection>
      >;
      versions?: () => Promise<Record<string, string | null>>;
      now?: () => number;
      freshTtlMs?: number;
      maxStaleMs?: number;
      useSharedPool?: boolean;
      phanthyProbe?: (refresh?: boolean) => Promise<BackendInspection>;
    } = {},
  ) {
    this.probes = options.probes ?? {
      "codex-client": () =>
        inspectCodex(options.useSharedPool ? sharedCodexServer : undefined),
      "workbuddy-client": () => inspectWorkBuddy(),
      "codebuddy-intl-client": () => inspectCodeBuddyIntl(),
      "phanthy-client": options.phanthyProbe ?? inspectPhanthy,
      "trae-client": () => inspectTrae(options.useSharedPool === true),
      "trae-direct-client": (refresh = false) => inspectTraeDirect(refresh),
      "qoder-client": () => inspectQoder(),
      "minimax-client": (refresh = false) => inspectMiniMax(refresh),
      "lobsterai-client": (refresh = false) => inspectLobsterAI(refresh),
      "doubao-client": (refresh = false) => inspectDoubao(refresh),
      "antigravity-client": async (refresh = false) => ({
        models: await antigravityModels(undefined, refresh),
      }),
    };
    this.versions = options.versions ?? installedClientVersions;
    this.now = options.now ?? Date.now;
    this.freshTtlMs = options.freshTtlMs ?? 60_000;
    this.maxStaleMs = Math.max(this.freshTtlMs, options.maxStaleMs ?? 300_000);
  }
  invalidate(backend: string) {
    this.cache.delete(backend);
    this.pending.delete(backend);
  }
  private async inspect(backend: string, refresh = false): Promise<Check> {
    const now = this.now();
    const existing = this.cache.get(backend);
    if (!refresh && existing) {
      if (existing.freshUntil > now) return existing.value;
      if (existing.value.ready && existing.staleUntil > now) {
        if (!this.pending.has(backend))
          void this.refreshBackend(backend, false).catch(() => {});
        return existing.value;
      }
    }
    const pending = this.pending.get(backend);
    if (pending) return pending;
    return this.refreshBackend(backend, refresh);
  }
  private async refreshBackend(
    backend: string,
    refresh: boolean,
  ): Promise<Check> {
    const work = Promise.resolve().then(async () => {
      let value: Check;
      try {
        const probe = this.probes[backend];
        if (!probe) throw new Error("unsupported");
        const out = await probe(refresh);
        if (!Array.isArray(out.models)) throw new Error("invalid catalog");
        const models = out.models
          .filter((m) => m && typeof m.id === "string" && m.id.length <= 180)
          .slice(0, 512)
          .map((m) => ({
            id: m.id,
            rpcModel: typeof m.rpcModel === "string" ? m.rpcModel : undefined,
            inputModalities: Array.isArray(m.inputModalities)
              ? m.inputModalities.filter((x: any) => typeof x === "string")
              : undefined,
            reasoningEfforts: Array.isArray(m.reasoningEfforts)
              ? m.reasoningEfforts.flatMap((x: any) => {
                  const effort =
                    typeof x === "string"
                      ? x
                      : (x?.reasoningEffort ?? x?.effort);
                  return typeof effort === "string" ? [effort] : [];
                })
              : [],
          }));
        value = {
          backend,
          ready: !out.loginRequired && models.length > 0,
          code: out.loginRequired
            ? "login_required"
            : models.length
              ? "ready"
              : "empty_catalog",
          checkedAt: new Date(this.now()).toISOString(),
          modelCount: models.length,
          models,
        };
      } catch (error) {
        value = {
          backend,
          ready: false,
          code:
            error instanceof BackendError &&
            error.code === "trae_unavailable" &&
            error.reason?.startsWith("trae_direct_")
              ? error.reason
              : error instanceof BackendError &&
                  error.code === "invalid_upstream_response"
                ? "catalog_incompatible"
              : error instanceof BackendError &&
                  error.code === "workbuddy_runtime_dormant"
                ? "workbuddy_runtime_dormant"
                : error instanceof BackendError &&
                    (error.code === "workbuddy_initialization_failed" ||
                      error.code === "phanthy_unavailable")
                  ? error.reason || error.code
                  : error instanceof BackendError &&
                      [
                        "codex_unavailable",
                        "codex_disconnected",
                        "trae_unavailable",
                        "minimax_unavailable",
                        "phanthy_unavailable",
                        "qoder_unavailable",
                        "workbuddy_unavailable",
                        "lobsterai_unavailable",
                        "client_not_found",
                        "ambiguous_client",
                      ].includes(error.code)
                    ? error.code
                    : "client_unavailable",
          checkedAt: new Date(this.now()).toISOString(),
          modelCount: 0,
          models: [],
        };
      }
      const checkedAt = this.now();
      // A client change can invalidate an in-flight catalog probe.
      if (this.pending.get(backend) !== work) return value;
      this.cache.set(backend, {
        value,
        freshUntil: checkedAt + (value.ready ? this.freshTtlMs : 2000),
        staleUntil: checkedAt + (value.ready ? this.maxStaleMs : 2000),
      });
      return value;
    });
    this.pending.set(backend, work);
    try {
      return await work;
    } finally {
      if (this.pending.get(backend) === work) this.pending.delete(backend);
    }
  }
  async assertRoute(
    route: any,
    request: { images?: boolean; effort?: string; adaptEffort?: boolean } = {},
  ): Promise<{ effort?: string } | void> {
    const backend = await this.inspect(route.adapter);
    if (!backend.ready)
      throw new BackendError(
        "backend_not_ready",
        backend.code === "workbuddy_runtime_dormant"
          ? workBuddyDormantMessage
          : backend.code === "catalog_incompatible"
            ? "The client model catalog is incompatible with this adapter. Recheck client versions and compatibility before submitting inference."
            : backend.code === "login_required"
              ? "Sign in to the configured local client, then retry this unsubmitted request."
              : "The local model client or its catalog is unavailable. Open the client and check its connection before retrying.",
        backend.code,
      );
    const model = backend.models.find(
      (m) => m.id === route.model || m.rpcModel === route.model,
    );
    if (!model)
      throw new BackendError(
        "model_unavailable",
        "Configured backend model is absent from the current client catalog. Refresh the model list and update the mapping.",
        "model_missing_from_catalog",
      );
    if (
      request.images &&
      Array.isArray(model.inputModalities) &&
      !model.inputModalities.includes("image")
    )
      throw new BackendError(
        "unsupported_image",
        "The current client catalog does not declare image input for this model. Choose an image-capable model.",
        "catalog_image_unsupported",
      );
    const efforts = (
      Array.isArray(model.reasoningEfforts) ? model.reasoningEfforts : []
    )
      .map((x: any) =>
        typeof x === "string" ? x : (x.reasoningEffort ?? x.effort),
      )
      .filter(Boolean);
    if (request.adaptEffort) {
      return {
        effort: resolveEffortForModel(request.effort, efforts),
      };
    }
    if (request.effort && efforts.length && !efforts.includes(request.effort))
      throw new BackendError(
        "unsupported_parameter",
        "Requested reasoning effort is absent from the current model catalog. Refresh the model configuration.",
        "catalog_effort_unsupported",
      );
    return { effort: request.effort };
  }
  async report(aliases: Record<string, any>, refresh = false) {
    const routes = Object.entries(aliases).filter(([, r]) => r.enabled);
    const ids = [...new Set(routes.map(([, r]) => r.adapter))];
    const checks = await Promise.all(
      ids.map((id) => this.inspect(id, refresh)),
    );
    if (refresh) this.versionsPromise = this.versions().catch(() => ({}));
    this.versionsPromise ??= this.versions().catch(() => ({}));
    const versions = await this.versionsPromise;
    const warnings = Object.entries(verifiedClients).flatMap(
      ([client, expected]) =>
        versions[client]
          ? []
          : [
              {
                code: "client_version_unknown",
                client,
                installed: versions[client],
                verified: expected,
              },
            ],
    );
    const mappings = routes.map(([alias, r]) => {
      const check = checks.find((c) => c.backend === r.adapter)!;
      const model = check.models.find(
        (m) => m.id === r.model || m.rpcModel === r.model,
      );
      const imageMismatch =
        !!model &&
        !!r.capabilities?.images &&
        Array.isArray(model.inputModalities) &&
        !model.inputModalities.includes("image");
      const efforts = (
        Array.isArray(model?.reasoningEfforts) ? model.reasoningEfforts : []
      )
        .map((x: any) =>
          typeof x === "string" ? x : (x.reasoningEffort ?? x.effort),
        )
        .filter(Boolean);
      const effortMismatch =
        !!r.effort && efforts.length > 0 && !efforts.includes(r.effort);
      return {
        alias,
        backend: r.adapter,
        model: r.model,
        ready: check.ready && !!model && !imageMismatch && !effortMismatch,
        code: !check.ready
          ? check.code
          : !model
            ? "model_missing_from_catalog"
            : imageMismatch
              ? "catalog_image_unsupported"
              : effortMismatch
                ? "catalog_effort_unsupported"
                : "ready",
      };
    });
    return {
      checkedAt: new Date(this.now()).toISOString(),
      ready: mappings.length > 0 && mappings.every((m) => m.ready),
      inferencePerformed: false,
      versions,
      verifiedVersions: verifiedClients,
      warnings,
      backends: checks.map(({ models: _models, ...c }) => c),
      mappings,
    };
  }
}
