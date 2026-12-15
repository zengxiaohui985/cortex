import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { locateClients } from "../packages/core/locator.ts";
import {
  buildIsolatedHelperEnv,
  desktopAppCandidates,
  resolveCliSpawn,
  resolveElectronAppLayout,
  userDataDir,
} from "../packages/core/platform.ts";
import {
  parseWin32ListeningPorts,
  parseWin32ProcessJson,
} from "../packages/backend-adapters/win32-process.ts";
import { installedQoderSdk } from "../packages/backend-adapters/qoder-sdk.ts";
import { queryTraeCredits } from "../packages/backend-adapters/trae-credits-helper.mjs";
import { queryTraeCheckin } from "../packages/backend-adapters/trae-checkin-helper.mjs";

test("locateClients enables and discovers all 9 clients on Windows (win32)", () => {
  const env: NodeJS.ProcessEnv = {
    APPDATA: "C:\\Users\\dev\\AppData\\Roaming",
    LOCALAPPDATA: "C:\\Users\\dev\\AppData\\Local",
    USERPROFILE: "C:\\Users\\dev",
    PATH: "C:\\Users\\dev\\AppData\\Roaming\\npm;C:\\Tools",
  };
  const norm = (p: string) => p.replace(/\\/g, "/");
  const installed = new Set([
    "C:/Users/dev/AppData/Roaming/npm/node_modules/@minimax-ai/code/cli.js",
    "C:/Users/dev/AppData/Roaming/npm/codex.cmd",
    "C:/Tools/traecli.exe",
    "C:/Users/dev/AppData/Local/Programs/Qoder/Qoder.exe",
    "C:/Users/dev/.local/bin/agy.exe",
    "C:/Users/dev/AppData/Local/Programs/WorkBuddy/WorkBuddy.exe",
    "C:/Users/dev/AppData/Roaming/npm/codebuddy.cmd",
    "C:/Users/dev/AppData/Local/Programs/Aether/Aether.exe",
    "C:/Users/dev/AppData/Local/Programs/LobsterAI/LobsterAI.exe",
    "C:/Users/dev/AppData/Roaming/npm/doubao.cmd",
  ]);
  const results = locateClients(
    {},
    {
      platform: "win32",
      env,
      exists: (p) => installed.has(norm(p)),
    },
  );
  assert.equal(results.length, 10);
  for (const item of results) {
    assert.ok(
      item.supportedPlatforms.includes("win32"),
      `${item.id} should support win32`,
    );
    assert.equal(item.source, "auto", `${item.id} should be auto-discovered`);
    assert.equal(item.found, true, `${item.id} should be found on win32`);
  }
  // Verify fnm scoop alias directory auto-discovery when PATH does not include fnm
  const fnmPath = "C:/Users/admin/scoop/apps/fnm/current/aliases/default/codebuddy.cmd";
  const fnmResults = locateClients(
    {},
    {
      platform: "win32",
      env: { USERPROFILE: "C:\\Users\\admin", PATH: "C:\\Windows\\System32" },
      exists: (p) => norm(p) === fnmPath,
    },
  );
  const wbFnm = fnmResults.find((c) => c.id === "workbuddy-client");
  const intlFnm = fnmResults.find((c) => c.id === "codebuddy-intl-client");
  assert.equal(wbFnm?.found, true);
  assert.equal(norm(wbFnm?.path ?? ""), fnmPath);
  assert.equal(intlFnm?.found, true);
  assert.equal(norm(intlFnm?.path ?? ""), fnmPath);
});

test("platform primitives resolve userDataDir, desktop candidates, Electron layouts, .cmd shims, and isolated Windows env", () => {
  assert.equal(
    userDataDir({
      platform: "win32",
      env: { APPDATA: "C:/Users/dev/AppData/Roaming" },
    }),
    "C:/Users/dev/AppData/Roaming",
  );
  assert.match(
    userDataDir({ platform: "darwin", home: "/Users/dev" }),
    /Library[\\/]Application Support$/,
  );

  const candidates = desktopAppCandidates(
    {
      win32: { appDirs: ["NewClient"], exes: ["NewClient.exe"] },
    },
    {
      platform: "win32",
      env: {
        LOCALAPPDATA: "C:/Users/dev/AppData/Local",
        ProgramFiles: "C:/Program Files",
      },
    },
  );
  assert.ok(
    candidates.some((c) => c.endsWith("Programs/NewClient/NewClient.exe")),
  );
  assert.ok(
    candidates.some((c) => c.endsWith("Program Files/NewClient/NewClient.exe")),
  );

  const winLayout = resolveElectronAppLayout("/win/Programs/Qoder/Qoder.exe", {
    platform: "win32",
    macExecutable: "Qoder",
    winExecutable: "Qoder.exe",
  });
  assert.match(winLayout.executable, /Qoder\.exe$/);
  assert.match(winLayout.asarPath, /resources[\\/]app\.asar$/);
  assert.match(winLayout.unpackedDir, /resources[\\/]app\.asar\.unpacked$/);

  // .cmd npm shim resolves to node + JS entry
  const resolvedJs = resolveCliSpawn(
    "/npm/codex.cmd",
    ["app-server", "--stdio"],
    {
      platform: "win32",
      nodeExecPath: "/node/node.exe",
      readText: () =>
        '@ECHO off\r\n"%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n',
      exists: (p) => p.endsWith("node_modules/@openai/codex/bin/codex.js"),
    },
  );
  assert.equal(resolvedJs.command, "/node/node.exe");
  assert.match(
    resolvedJs.args[0],
    /node_modules[\\/]@openai[\\/]codex[\\/]bin[\\/]codex\.js$/,
  );
  assert.deepEqual(resolvedJs.args.slice(1), ["app-server", "--stdio"]);

  // .cmd without JS entry falls back cleanly to cmd.exe
  const fallbackCmd = resolveCliSpawn("/bin/tool.cmd", ["--version"], {
    platform: "win32",
    env: { ComSpec: "C:\\Windows\\System32\\cmd.exe" },
    readText: () => "@echo off\r\ntool.exe %*\r\n",
  });
  assert.equal(fallbackCmd.command, "C:\\Windows\\System32\\cmd.exe");
  assert.deepEqual(fallbackCmd.args, [
    "/d",
    "/s",
    "/c",
    "/bin/tool.cmd",
    "--version",
  ]);

  // Isolated helper env preserves OS vars on win32 while stripping secrets
  const winEnv = buildIsolatedHelperEnv(
    { CORTEX_TRAE_CHECKIN: "1" },
    {
      APPDATA: "C:\\Users\\dev\\AppData\\Roaming",
      LOCALAPPDATA: "C:\\Users\\dev\\AppData\\Local",
      SYSTEMROOT: "C:\\Windows",
      GATEWAY_API_KEY: "SECRET_SHOULD_NOT_LEAK",
      OPENAI_API_KEY: "SECRET_2",
    },
    "win32",
  );
  assert.equal(winEnv.CORTEX_TRAE_CHECKIN, "1");
  assert.equal(winEnv.APPDATA, "C:\\Users\\dev\\AppData\\Roaming");
  assert.equal(winEnv.SYSTEMROOT, "C:\\Windows");
  assert.equal(winEnv.GATEWAY_API_KEY, undefined);
  assert.equal(winEnv.OPENAI_API_KEY, undefined);
});

test("win32-process parsers handle CIM JSON, PowerShell listening ports, netstat fallback, and Antigravity candidates", () => {
  const singleProc = parseWin32ProcessJson(
    JSON.stringify({
      ProcessId: 4242,
      ParentProcessId: 1000,
      Name: "language_server_windows_x64.exe",
      ExecutablePath:
        "C:\\Users\\dev\\AppData\\Local\\Programs\\Antigravity\\resources\\bin\\language_server_windows_x64.exe",
      CommandLine:
        '"C:\\Users\\dev\\AppData\\Local\\Programs\\Antigravity\\resources\\bin\\language_server_windows_x64.exe" --csrf_token=tok-win-1234 --read_host_bridge_token_from_stdin',
    }),
  );
  assert.equal(singleProc.length, 1);
  assert.equal(singleProc[0].pid, 4242);

  assert.deepEqual(
    parseWin32ListeningPorts("[51234, 51235, 51234]"),
    [51234, 51235],
  );
  const netstatOut = [
    "  TCP    127.0.0.1:49152        0.0.0.0:0              LISTENING       4242",
    "  TCP    127.0.0.1:49999        0.0.0.0:0              LISTENING       9999",
    "  TCP    [::1]:49153            [::]:0                 LISTENING       4242",
  ].join("\r\n");
  assert.deepEqual(parseWin32ListeningPorts(netstatOut, 4242), [49152, 49153]);
});

test("installedQoderSdk resolves Windows Qoder.exe Electron bundle layout", async () => {
  const checked: string[] = [];
  const install = await installedQoderSdk({
    platform: "win32",
    locateOptions: {
      env: { LOCALAPPDATA: "/win/Local" },
      exists: (p) => p === "/win/Local/Programs/Qoder/Qoder.exe",
    },
    accessImpl: async (p) => {
      checked.push(p);
    },
  });
  assert.equal(install.electron, "/win/Local/Programs/Qoder/Qoder.exe");
  assert.match(
    install.sdk,
    /resources[\\/]app\.asar[\\/]node_modules[\\/]@qoder-ai[\\/]qoder-agent-sdk[\\/]dist[\\/]index\.js$/,
  );
  assert.match(
    install.worker,
    /resources[\\/]app\.asar\.unpacked[\\/]node_modules[\\/]@qoder-ai[\\/]qoder-agent-sdk[\\/]dist[\\/]_worker[\\/]qoder-worker-runtime\.obf\.mjs$/,
  );
  assert.equal(checked.length, 3);
});

test("TRAE credits and checkin helpers resolve Windows APPDATA and resources/app paths", async () => {
  const reads: string[] = [];
  const storageJson = JSON.stringify({
    "iCubeAuthInfo://icube.cloudide": "ENC_BLOB",
    device_id: "win-dev-01",
  });
  const productJson = JSON.stringify({ packageType: "IDE_CN" });
  const env = {
    APPDATA: "/win/Roaming",
    LOCALAPPDATA: "/win/Local",
  };
  const creditResult = await queryTraeCredits({
    enabled: true,
    platform: "win32",
    env,
    readFile: async (p: string) => {
      reads.push(p);
      return p.endsWith("storage.json") ? storageJson : productJson;
    },
    codec: async () => ({
      decode: async () =>
        JSON.stringify({ token: "WIN_TOK", account: { scope: "marscode" } }),
    }),
    fetch: async () =>
      Response.json({
        code: 0,
        total_balance: 500,
        balance_summary: [],
        user_entitlement_pack_list: [],
      }),
  });
  assert.equal(creditResult.totalBalance, 500);
  assert.equal(
    reads[0],
    "/win/Roaming/Trae CN/User/globalStorage/storage.json",
  );
  assert.equal(
    reads[1],
    "/win/Local/Programs/Trae CN/resources/app/product.json",
  );

  const checkinReads: string[] = [];
  const checkinResult = await queryTraeCheckin(
    { action: "status", salt: "a".repeat(64) },
    {
      enabled: true,
      platform: "win32",
      env,
      readFile: async (p: string) => {
        checkinReads.push(p);
        return p.endsWith("storage.json") ? storageJson : productJson;
      },
      codec: async () => ({
        decode: async () =>
          JSON.stringify({
            token: "WIN_TOK",
            userId: "u-win",
            account: { scope: "marscode" },
          }),
      }),
      fetch: async () =>
        Response.json({
          code: 0,
          data: { enable: true, checked_in: false, credits: 10 },
        }),
    },
  );
  assert.equal(checkinResult.status, "available");
  assert.equal(
    checkinReads[0],
    "/win/Roaming/Trae CN/User/globalStorage/storage.json",
  );
  assert.equal(
    checkinReads[1],
    "/win/Local/Programs/Trae CN/resources/app/product.json",
  );
});

test("workbuddy-account-helper resolves Windows APPDATA sharedDataPath", async () => {
  const source = readFileSync(
    new URL(
      "../packages/backend-adapters/workbuddy-account-helper.cjs",
      import.meta.url,
    ),
    "utf8",
  );
  let capturedStorage: any;
  class Storage {
    scheduleCredentialMigration: any;
    migrateLegacySession: any;
    constructor() {
      capturedStorage = this;
    }
    async restore() {
      return { auth: { accessToken: "T" }, account: { uid: "U1" } };
    }
  }
  class Auth {
    http = { defaults: { maxRedirects: 10, timeout: 0 } };
    async getAccountUsage() {
      return { usageLeft: 10, usageTotal: 100, usageUsed: 90, refreshAt: 0 };
    }
  }
  const fakeRequire: any = (name: string) => {
    if (name === "node:fs")
      return {
        readFileSync: () =>
          JSON.stringify({
            productName: "WorkBuddy",
            genieVersion: "5.8.3",
            endpoint: "https://www.workbuddy.cn",
            authentication: { id: "workbuddy-desktop" },
          }),
      };
    if (name === "node:path") return { join: (...p: string[]) => p.join("/") };
    if (name === "node:os") return { homedir: () => "C:/Users/dev" };
    if (name.endsWith("file-authentication-storage.js")) return { t: Storage };
    if (name.endsWith("tar.js")) return { Et: Auth };
    if (name.endsWith("dev-env-override.js"))
      return { _i: "CodeBuddyExtension" };
    return {};
  };
  const mod = { exports: {} as any };
  const context = vm.createContext({
    require: fakeRequire,
    module: mod,
    process: {
      platform: "win32",
      argv: ["node", "helper", "/official"],
      env: {
        APPDATA: "C:/Users/dev/AppData/Roaming",
        WORKBUDDY_CONFIG_DIR: "/config",
        ACC_PRODUCT_CONFIG_PATH: "/config/product",
      },
    },
  });
  vm.runInContext(source, context);
  await mod.exports.accountUsage();
  assert.equal(
    capturedStorage.filePathService.sharedDataPath,
    "C:/Users/dev/AppData/Roaming/CodeBuddyExtension/Data/Public",
  );
});

test("Windows version probing resolves a quoted PATH with opencode.cmd", async () => {
  const { windowsVersionCommand } = await import("../packages/core/locator.ts");
  const found = windowsVersionCommand(
    "opencode",
    { Path: '"C:\\Program Files\\npm"' },
    (file) => file.endsWith("opencode.cmd"),
  );
  assert.equal(
    found.replaceAll("\\", "/"),
    "C:/Program Files/npm/opencode.cmd",
  );
});
