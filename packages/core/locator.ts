import { existsSync } from "node:fs";
import { homedir, platform as osPlatform } from "node:os";
import { delimiter, join } from "node:path";
import { desktopAppCandidates } from "./platform.ts";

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
};

export type LocateOptions = {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  rootDir?: string;
  exists?: (p: string) => boolean;
  readdir?: (p: string) => string[];
};

const originalEnvValues = new Map<string, string | undefined>();

function windowsNodeGlobalBins(
  names: string[],
  env: NodeJS.ProcessEnv,
): string[] {
  const home = env.USERPROFILE || homedir();
  const appData = env.APPDATA || "";
  const localApp = env.LOCALAPPDATA || "";
  const fnmDir = env.FNM_DIR || "";
  const nvmSymlink = env.NVM_SYMLINK || "";
  const voltaHome = env.VOLTA_HOME || "";
  const dirs = [
    appData && join(appData, "npm"),
    fnmDir && join(fnmDir, "aliases", "default"),
    home && join(home, "scoop", "apps", "fnm", "current", "aliases", "default"),
    appData && join(appData, "fnm", "aliases", "default"),
    localApp && join(localApp, "fnm", "aliases", "default"),
    nvmSymlink,
    home && join(home, "scoop", "shims"),
    voltaHome && join(voltaHome, "bin"),
    localApp && join(localApp, "Volta", "bin"),
  ].filter(Boolean) as string[];
  const out: string[] = [];
  for (const dir of dirs) {
    for (const name of names) out.push(join(dir, name));
  }
  return out;
}

function findOnPath(
  names: string[],
  env: NodeJS.ProcessEnv,
  plat: NodeJS.Platform,
  exists: (p: string) => boolean,
): string | null {
  const pathVal = env.PATH || env.Path || "";
  const sep = plat === "win32" ? ";" : delimiter;
  for (const rawDir of pathVal.split(sep)) {
    const dir = plat === "win32" ? rawDir.replace(/^"|"$/g, "") : rawDir;
    if (!dir) continue;
    for (const name of names) {
      const candidate = join(dir, name);
      if (exists(candidate)) return candidate;
    }
  }
  return null;
}

export function windowsVersionCommand(
  name: "opencode" | "codex",
  env: NodeJS.ProcessEnv = process.env,
  exists: (p: string) => boolean = existsSync,
) {
  return (
    findOnPath(
      [name + ".exe", name + ".cmd", name + ".bat"],
      env,
      "win32",
      exists,
    ) ?? name
  );
}

function firstExisting(
  candidates: string[],
  exists: (p: string) => boolean,
): string | null {
  for (const p of candidates) {
    if (exists(p)) return p;
  }
  return null;
}

export type ClientSpec = {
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
        const hit = firstExisting(known, exists);
        if (hit) return hit;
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
        return firstExisting(known, exists);
      }
      const fromPath = findOnPath(["codex"], env, plat, exists);
      if (fromPath) return fromPath;
      const known = [
        "/usr/local/bin/codex",
        join(homedir(), ".local", "bin", "codex"),
      ];
      return firstExisting(known, exists);
    },
  },
  {
    id: "trae-client",
    name: "TRAE CLI",
    envVar: "CORTEX_TRAE_CLI",
    supportedPlatforms: ["darwin", "win32", "linux"],
    hint: "请自行安装并登录官方 TRAE CLI；Cortex 只发现系统中的 traecli / traex，不附带或安装 CLI。也可手动指定路径。",
    auto(plat, env, exists) {
      const bins =
        plat === "win32"
          ? ["traex.exe", "traecli.exe", "traex.cmd", "traecli.cmd"]
          : ["traecli", "traex"];
      const onPath = findOnPath(bins, env, plat, exists);
      if (onPath) return onPath;
      const home = env.HOME || env.USERPROFILE || homedir();
      const extraDirs =
        plat === "win32"
          ? [
              ...(env.TRAECLI_INSTALL_DIR ? [env.TRAECLI_INSTALL_DIR] : []),
              join(home, ".trae", "bin"),
              join(home, ".local", "bin"),
              ...(env.APPDATA ? [join(env.APPDATA, "npm")] : []),
              ...(env.LOCALAPPDATA
                ? [
                    join(env.LOCALAPPDATA, "Programs", "TraeCLI", "bin"),
                    join(env.LOCALAPPDATA, "Programs", "TraeX", "bin"),
                    join(env.LOCALAPPDATA, "TraeCLI"),
                    join(env.LOCALAPPDATA, "Programs", "Trae CN", "bin"),
                    join(env.LOCALAPPDATA, "Programs", "Trae", "bin"),
                  ]
                : []),
            ]
          : [
              "/opt/homebrew/bin",
              "/usr/local/bin",
              join(home, ".local", "bin"),
              join(home, ".trae", "bin"),
            ];
      for (const dir of extraDirs) {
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
    hint: "复用用户安装的 Qoder 桌面客户端和随附运行时，不安装独立 CLI，不向工程复制 SDK。可指定 Qoder.app（macOS）、Windows 安装目录或 Qoder.exe。",
    auto(plat, env, exists) {
      return firstExisting(
        desktopAppCandidates(
          {
            darwin: ["/Applications/Qoder.app"],
            win32: { appDirs: ["Qoder"], exes: ["Qoder.exe", "Qoder-app.exe"] },
          },
          { platform: plat, env },
        ),
        exists,
      );
    },
  },
  {
    id: "antigravity-client",
    name: "Antigravity CLI",
    envVar: "CORTEX_ANTIGRAVITY_BIN",
    supportedPlatforms: ["darwin", "win32", "linux"],
    hint: "安装官方 Antigravity CLI（agy）并运行 agy login 登录即可通过 ACP 接入；支持 PATH 中的 agy，也可手动指定可执行文件路径。",
    auto(plat, env, exists) {
      if (plat === "win32") {
        const fromPath = findOnPath(
          ["agy.exe", "agy.cmd", "agy.bat", "agy"],
          env,
          plat,
          exists,
        );
        if (fromPath) return fromPath;
        const home = env.USERPROFILE || homedir();
        const localApp = env.LOCALAPPDATA || "";
        const appData = env.APPDATA || "";
        const known = [
          home && join(home, ".local", "bin", "agy.exe"),
          localApp && join(localApp, "Programs", "antigravity", "agy.exe"),
          localApp && join(localApp, "Programs", "Antigravity", "agy.exe"),
          appData && join(appData, "npm", "agy.cmd"),
        ].filter(Boolean) as string[];
        return firstExisting(known, exists);
      }
      const fromPath = findOnPath(["agy"], env, plat, exists);
      if (fromPath) return fromPath;
      const home = env.HOME || homedir();
      const known = [
        home && join(home, ".local", "bin", "agy"),
        "/opt/homebrew/bin/agy",
        "/usr/local/bin/agy",
        "/usr/bin/agy",
      ].filter(Boolean) as string[];
      return firstExisting(known, exists);
    },
  },
  {
    id: "workbuddy-client",
    name: "WorkBuddy",
    envVar: "CORTEX_WORKBUDDY_APP",
    supportedPlatforms: ["darwin", "win32", "linux"],
    hint: "优先使用独立 CodeBuddy CLI（npm i -g @tencent-ai/codebuddy-code 并登录后即可免开桌面端）；未安装时兼容 WorkBuddy 桌面端。签到与积分余额支持浏览器一键 OAuth 授权。",
    auto(plat, env, exists) {
      if (plat === "win32") {
        const fromPath = findOnPath(
          ["codebuddy.cmd", "codebuddy.exe", "codebuddy"],
          env,
          plat,
          exists,
        );
        if (fromPath) return fromPath;
        const localApp = env.LOCALAPPDATA || "";
        const cliKnown = [
          ...windowsNodeGlobalBins(["codebuddy.cmd", "codebuddy.exe"], env),
          localApp && join(localApp, "Programs", "codebuddy", "codebuddy.exe"),
        ].filter(Boolean) as string[];
        const foundCli = firstExisting(cliKnown, exists);
        if (foundCli) return foundCli;
      } else {
        const fromPath = findOnPath(
          ["codebuddy", "codebuddy-code"],
          env,
          plat,
          exists,
        );
        if (fromPath) return fromPath;
        const home = env.HOME || homedir();
        const cliKnown = [
          "/opt/homebrew/bin/codebuddy",
          "/usr/local/bin/codebuddy",
          "/usr/bin/codebuddy",
          home && join(home, ".npm-global", "bin", "codebuddy"),
          home && join(home, ".local", "bin", "codebuddy"),
        ].filter(Boolean) as string[];
        const foundCli = firstExisting(cliKnown, exists);
        if (foundCli) return foundCli;
      }
      return firstExisting(
        desktopAppCandidates(
          {
            darwin: ["/Applications/WorkBuddy.app"],
            win32: {
              appDirs: ["WorkBuddy"],
              exes: ["WorkBuddy.exe", "WorkBuddy-app.exe"],
            },
          },
          { platform: plat, env },
        ),
        exists,
      );
    },
  },
  {
    id: "codebuddy-intl-client",
    name: "WorkBuddy 国际版",
    envVar: "CORTEX_CODEBUDDY_INTL_CLI",
    supportedPlatforms: ["darwin", "win32", "linux"],
    hint: "与国内版共用本机 codebuddy CLI，自动隔离 ~/.codebuddy-intl 并连接 www.workbuddy.ai；签到与积分余额支持浏览器一键 OAuth 授权。",
    auto(plat, env, exists) {
      if (plat === "win32") {
        const fromPath = findOnPath(
          ["codebuddy.cmd", "codebuddy.exe", "codebuddy"],
          env,
          plat,
          exists,
        );
        if (fromPath) return fromPath;
        const localApp = env.LOCALAPPDATA || "";
        return firstExisting(
          [
            ...windowsNodeGlobalBins(["codebuddy.cmd", "codebuddy.exe"], env),
            localApp && join(localApp, "Programs", "codebuddy", "codebuddy.exe"),
          ].filter(Boolean) as string[],
          exists,
        );
      }
      const fromPath = findOnPath(
        ["codebuddy", "codebuddy-code"],
        env,
        plat,
        exists,
      );
      if (fromPath) return fromPath;
      const home = env.HOME || homedir();
      return firstExisting(
        [
          "/opt/homebrew/bin/codebuddy",
          "/usr/local/bin/codebuddy",
          "/usr/bin/codebuddy",
          home && join(home, ".npm-global", "bin", "codebuddy"),
          home && join(home, ".local", "bin", "codebuddy"),
        ].filter(Boolean) as string[],
        exists,
      );
    },
  },
  {
    id: "phanthy-client",
    name: "PhanthyWork",
    envVar: "CORTEX_PHANTHY_APP",
    supportedPlatforms: ["darwin", "win32"],
    hint: "通过 PhanthyWork 桌面客户端的本机 HTTP 网关直连；需打开并登录桌面端，并已启动模型网关（在桌面端发起一次任意内核会话）。",
    auto(plat, env, exists) {
      return firstExisting(
        desktopAppCandidates(
          {
            darwin: [
              "/Applications/Aether.app",
              "/Applications/PhanthyWork.app",
            ],
            win32: {
              appDirs: ["Aether", "PhanthyWork"],
              exes: ["Aether.exe", "PhanthyWork.exe"],
            },
          },
          { platform: plat, env },
        ),
        exists,
      );
    },
  },
  {
    id: "lobsterai-client",
    name: "LobsterAI",
    envVar: "CORTEX_LOBSTERAI_APP",
    supportedPlatforms: ["darwin", "win32"],
    hint: "登录本机 LobsterAI 桌面客户端后即可接入；客户端运行时优先走本地 Token Proxy，关闭客户端后自动只读本地凭证直连云端（支持 macOS 与 Windows）。",
    auto(plat, env, exists) {
      return firstExisting(
        desktopAppCandidates(
          {
            darwin: ["/Applications/LobsterAI.app"],
            win32: {
              appDirs: ["LobsterAI"],
              exes: ["LobsterAI.exe"],
            },
          },
          { platform: plat, env },
        ),
        exists,
      );
    },
  },
  {
    id: "doubao-client",
    name: "豆包 CLI",
    envVar: "CORTEX_DOUBAO_CLI",
    supportedPlatforms: ["darwin", "win32", "linux"],
    hint: "自行安装官方 @bytedance/doubao-cli 并运行 doubao login 扫码登录；支持 PATH 中的 doubao，也可手动指定可执行文件路径。",
    auto(plat, env, exists) {
      if (plat === "win32") {
        const fromPath = findOnPath(
          ["doubao.cmd", "doubao.exe", "doubao"],
          env,
          plat,
          exists,
        );
        if (fromPath) return fromPath;
        const appData = env.APPDATA || "";
        const localApp = env.LOCALAPPDATA || "";
        const known = [
          appData && join(appData, "npm", "doubao.cmd"),
          appData && join(appData, "npm", "doubao.exe"),
          localApp && join(localApp, "Programs", "doubao", "doubao.exe"),
        ].filter(Boolean) as string[];
        return firstExisting(known, exists);
      }
      const fromPath = findOnPath(["doubao"], env, plat, exists);
      if (fromPath) return fromPath;
      const home = env.HOME || homedir();
      const dirs =
        plat === "darwin"
          ? [
              "/opt/homebrew/bin",
              "/usr/local/bin",
              join(home, ".npm-global", "bin"),
              join(home, ".local", "bin"),
            ]
          : [
              "/usr/local/bin",
              join(home, ".npm-global", "bin"),
              join(home, ".local", "bin"),
            ];
      return firstExisting(
        dirs.map((d) => join(d, "doubao")),
        exists,
      );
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

  return CLIENT_SPECS.map((spec) => {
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
  });
}

export function applyClientOverrides(
  overrides: ClientOverrideConfig = {},
): void {
  for (const spec of CLIENT_SPECS) {
    const { id, envVar } = spec;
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
