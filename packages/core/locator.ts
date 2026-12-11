import {discoverTraeCliWindows,findInstalledDesktop} from "../backend-adapters/desktop-layout.mjs";
import { existsSync } from "node:fs";
import { homedir, platform as osPlatform } from "node:os";
import { delimiter, join } from "node:path";

export type ClientDiscoverySource =
  "override" | "env" | "auto" | "not_found" | "unsupported_platform";

export type ClientOverrideConfig = Record<string, { path?: string }>;

export type ClientLocation = {
  id: string;
  name: string;
  platform: NodeJS.Platform;
  supportedPlatforms: NodeJS.Platform[];
  found: boolean;
  path: string | null;
  source: ClientDiscoverySource;
  envVar: string;
  overridePath: string | null;
  hint: string;
  desktopPath?: string | null;
  desktopFound?: boolean;
};

export type LocateOptions = {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  rootDir?: string;
  exists?: (p: string) => boolean;
  readdir?: (p: string) => string[];
};

const originalEnvValues = new Map<string, string | undefined>();

function findOnPath(
  names: string[],
  env: NodeJS.ProcessEnv,
  plat: NodeJS.Platform,
  exists: (p: string) => boolean,
): string | null {
  const pathVal = env.PATH || env.Path || "";
  const sep = plat === "win32" ? ";" : delimiter;
  for (const dir of pathVal.split(sep)) {
    if (!dir) continue;
    for (const name of names) {
      const candidate = join(dir, name);
      if (exists(candidate)) return candidate;
    }
  }
  return null;
}

type ClientSpec = {
  id: string;
  name: string;
  envVar: string;
  supportedPlatforms: NodeJS.Platform[];
  hint: string;
  auto: (
    plat: NodeJS.Platform,
    env: NodeJS.ProcessEnv,
    exists: (p: string) => boolean,
  ) => string | null;
};

const CLIENT_SPECS: ClientSpec[] = [
  {
    id: "minimax-client",
    name: "MiniMax Code CLI",
    envVar: "CORTEX_MINIMAX_CLI",
    supportedPlatforms: ["darwin", "win32", "linux"],
    hint: "请自行安装官方 MiniMax Code CLI 并登录，Cortex 只发现和连接，不安装或更新。支持 PATH 中的 mcode，也可手动指定路径；当前已验证 0.8.2。",
    auto(plat, env, exists) {
      if (plat === "win32") {
        // npm's Windows shim is a .cmd file; resolve the official JS entry beside it.
        const dirs = [
          ...(env.PATH || env.Path || "").split(";"),
          ...(env.APPDATA ? [join(env.APPDATA, "npm")] : []),
        ];
        for (const dir of dirs.filter(Boolean)) {
          const entry = join(
            dir,
            "node_modules",
            "@minimax-ai",
            "code",
            "cli.js",
          );
          if (exists(entry)) return entry;
        }
        return null;
      }
      const onPath = findOnPath(["mcode"], env, plat, exists);
      if (onPath) return onPath;
      // System services may have a shorter PATH than the user's shell.
      const home = env.HOME || homedir();
      for (const dir of [
        "/opt/homebrew/bin",
        "/usr/local/bin",
        join(home, ".local", "bin"),
        join(home, ".npm-global", "bin"),
      ]) {
        const entry = join(dir, "mcode");
        if (exists(entry)) return entry;
      }
      return null;
    },
  },
  {
    id: "codex-client",
    name: "Codex CLI",
    envVar: "CODEX_BIN",
    supportedPlatforms: ["darwin", "win32", "linux"],
    hint: "安装 ChatGPT 桌面端或 @openai/codex CLI，或手动指定 codex 可执行文件路径。",
    auto(plat, env, exists) {
      if (plat === "darwin") {
        const known = [
          "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
          "/opt/homebrew/bin/codex",
          "/usr/local/bin/codex",
        ];
        for (const p of known) if (exists(p)) return p;
        return findOnPath(["codex"], env, plat, exists);
      }
      if (plat === "win32") {
        const fromPath = findOnPath(
          ["codex.exe", "codex.cmd", "codex"],
          env,
          plat,
          exists,
        );
        if (fromPath) return fromPath;
        const localApp = env.LOCALAPPDATA || "";
        const appData = env.APPDATA || "";
        const known = [
          localApp && join(localApp, "Programs", "Codex", "codex.exe"),
          appData && join(appData, "npm", "codex.cmd"),
        ].filter(Boolean) as string[];
        for (const p of known) if (exists(p)) return p;
        return null;
      }
      const fromPath = findOnPath(["codex"], env, plat, exists);
      if (fromPath) return fromPath;
      const known = [
        "/usr/local/bin/codex",
        join(homedir(), ".local", "bin", "codex"),
      ];
      for (const p of known) if (exists(p)) return p;
      return null;
    },
  },
  {
    id: "trae-client",
    name: "TRAE CLI",
    envVar: "CORTEX_TRAE_CLI",
    supportedPlatforms: ["darwin", "win32", "linux"],
    hint: "请自行安装并登录官方 TRAE CLI；Cortex 只发现系统中的 traecli / traex，不附带或安装 CLI。也可手动指定路径。",
    auto(plat, env, exists) {
      if (plat === "win32") return discoverTraeCliWindows(env, exists);
      const bins = ["traecli", "traex"];
      const onPath = findOnPath(bins, env, plat, exists);
      if (onPath) return onPath;
      const home = env.HOME || env.USERPROFILE || homedir();
      for (const dir of [
        "/opt/homebrew/bin",
        "/usr/local/bin",
        join(home, ".local", "bin"),
        join(home, ".trae", "bin"),
      ]) {
        for (const name of bins) {
          const candidate = join(dir, name);
          if (exists(candidate)) return candidate;
        }
      }
      return null;
    },
  },
  {
    id: "qoder-client",
    name: "Qoder",
    envVar: "GATEWAY_QODER_APP",
    supportedPlatforms: ["darwin", "win32"],
    hint: "复用用户安装的 Qoder 桌面客户端和随附运行时，不安装独立 CLI，不向工程复制 SDK。可指定 Qoder.app、Windows 安装目录或 Qoder.exe。",
    auto(plat, env, exists) {
      if (plat === "win32") return findInstalledDesktop("qoder", {platform:plat,env,exists})?.root ?? null;
      if (plat !== "darwin") return null;
      for (const app of [
        "/Applications/Qoder.app",
        join(env.HOME || homedir(), "Applications", "Qoder.app"),
      ]) {
        if (exists(app)) return app;
      }
      return null;
    },
  },
  {
    id: "antigravity-client",
    name: "Antigravity",
    envVar: "CORTEX_ANTIGRAVITY_BIN",
    supportedPlatforms: ["darwin"],
    hint: "启动本机 Antigravity 桌面客户端即可自动发现本地语言服务。",
    auto(plat, env, exists) {
      if (plat === "darwin") {
        const known = [
          "/Applications/Antigravity.app/Contents/Resources/bin/language_server",
          "/Applications/Antigravity.app",
        ];
        for (const p of known) if (exists(p)) return p;
      }
      if (plat === "win32" && env.LOCALAPPDATA) {
        const p = join(
          env.LOCALAPPDATA,
          "Programs",
          "Antigravity",
          "Antigravity.exe",
        );
        if (exists(p)) return p;
      }
      if (plat === "linux") {
        for (const p of [
          "/usr/bin/antigravity",
          "/opt/Antigravity/antigravity",
        ]) {
          if (exists(p)) return p;
        }
      }
      return null;
    },
  },
  {
    id: "workbuddy-client",
    name: "WorkBuddy",
    envVar: "CORTEX_WORKBUDDY_APP",
    supportedPlatforms: ["darwin"],
    hint: "启动并登录 WorkBuddy；允许官方登录初始化后，Cortex 自动启动独立执行器，无需先在客户端聊天。",
    auto(plat, env, exists) {
      if (plat === "darwin" && exists("/Applications/WorkBuddy.app")) {
        return "/Applications/WorkBuddy.app";
      }
      if (plat === "win32" && env.LOCALAPPDATA) {
        const p = join(
          env.LOCALAPPDATA,
          "Programs",
          "WorkBuddy",
          "WorkBuddy.exe",
        );
        if (exists(p)) return p;
      }
      return null;
    },
  },
  {
    id: "phanthy-client",
    name: "PhanthyWork",
    envVar: "CORTEX_PHANTHY_APP",
    supportedPlatforms: ["darwin"],
    hint: "启动本机 PhanthyWork / Aether 桌面端并登录账号即可自动接入。",
    auto(plat, env, exists) {
      if (plat === "darwin") {
        for (const p of [
          "/Applications/Aether.app",
          "/Applications/PhanthyWork.app",
        ]) {
          if (exists(p)) return p;
        }
      }
      if (plat === "win32" && env.LOCALAPPDATA) {
        const p = join(env.LOCALAPPDATA, "Programs", "Aether", "Aether.exe");
        if (exists(p)) return p;
      }
      return null;
    },
  },
];

export const CLIENT_IDS = CLIENT_SPECS.map((s) => s.id);

export function locateClients(
  overrides: ClientOverrideConfig = {},
  options: LocateOptions = {},
): ClientLocation[] {
  const plat = options.platform ?? osPlatform();
  const env = options.env ?? process.env;
  const exists = options.exists ?? existsSync;

  return CLIENT_SPECS.map((spec): ClientLocation => {
    const overridePath = overrides?.[spec.id]?.path?.trim() || null;
    const supported = spec.supportedPlatforms.includes(plat);

    // 1. User explicit override in config.local.json
    if (overridePath) {
      const ok = exists(overridePath);
      return {
        id: spec.id,
        name: spec.name,
        platform: plat,
        supportedPlatforms: spec.supportedPlatforms,
        found: ok,
        path: overridePath,
        source: ok ? "override" : "not_found",
        envVar: spec.envVar,
        overridePath,
        hint: ok ? spec.hint : `手动指定的路径不存在：${overridePath}`,
      };
    }

    // 2. Environment variable
    const envPath = env[spec.envVar]?.trim();
    if (envPath) {
      const ok = exists(envPath);
      return {
        id: spec.id,
        name: spec.name,
        platform: plat,
        supportedPlatforms: spec.supportedPlatforms,
        found: ok,
        path: envPath,
        source: ok ? "env" : "not_found",
        envVar: spec.envVar,
        overridePath: null,
        hint: ok
          ? spec.hint
          : `环境变量 ${spec.envVar} 指向的路径不存在：${envPath}`,
      };
    }

    if (!supported) {
      return {
        id: spec.id,
        name: spec.name,
        platform: plat,
        supportedPlatforms: spec.supportedPlatforms,
        found: false,
        path: null,
        source: "unsupported_platform",
        envVar: spec.envVar,
        overridePath: null,
        hint: `当前系统 (${plat}) 暂不支持该桌面端自动接入，建议使用 CLI 客户端或 OpenAI 兼容直连渠道。`,
      };
    }

    // 3. Discover user-installed software; never provision a runtime.
    const autoPath = spec.auto(plat, env, exists);
    if (autoPath) {
      return {
        id: spec.id,
        name: spec.name,
        platform: plat,
        supportedPlatforms: spec.supportedPlatforms,
        found: true,
        path: autoPath,
        source: "auto",
        envVar: spec.envVar,
        overridePath: null,
        hint: spec.hint,
      };
    }

    return {
      id: spec.id,
      name: spec.name,
      platform: plat,
      supportedPlatforms: spec.supportedPlatforms,
      found: false,
      path: null,
      source: "not_found",
      envVar: spec.envVar,
      overridePath: null,
      hint: spec.hint,
    };
  }).map(client => {
    if (client.id !== "trae-client") return client;
    const desktop = findInstalledDesktop("trae", {platform:plat,env,exists});
    return {...client, desktopFound:!!desktop, desktopPath:desktop?.root ?? null,
      hint:desktop ? client.hint + " 已发现 TRAE CN 桌面端，可用于独立的签到与积分查询：" + desktop.root : client.hint};
  });
}

export function applyClientOverrides(
  overrides: ClientOverrideConfig = {},
): void {
  const mappings: Array<[string, string]> = [
    ["codex-client", "CODEX_BIN"],
    ["trae-client", "CORTEX_TRAE_CLI"],
    ["qoder-client", "GATEWAY_QODER_APP"],
    ["minimax-client", "CORTEX_MINIMAX_CLI"],
    ["antigravity-client", "CORTEX_ANTIGRAVITY_BIN"],
    ["workbuddy-client", "CORTEX_WORKBUDDY_APP"],
    ["phanthy-client", "CORTEX_PHANTHY_APP"],
  ];
  for (const [id, envVar] of mappings) {
    if (!originalEnvValues.has(envVar)) {
      originalEnvValues.set(envVar, process.env[envVar]);
    }
    const customPath = overrides?.[id]?.path?.trim();
    if (customPath) {
      process.env[envVar] = customPath;
    } else {
      const orig = originalEnvValues.get(envVar);
      if (orig === undefined) delete process.env[envVar];
      else process.env[envVar] = orig;
    }
  }
}
