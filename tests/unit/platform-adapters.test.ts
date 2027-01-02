import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import {
  darwinPlatformAdapter,
  getPlatformAdapter,
  isSupportedPlatform,
  win32PlatformAdapter,
} from "@cortex/platform";

function makeExists(paths: string[]): (p: string) => boolean {
  const exact = new Set(paths);
  return (p: string) => exact.has(p);
}

describe("platform adapters registry and dual-platform isolation", () => {
  it("resolves darwin and win32 via registry and rejects unsupported platforms", () => {
    assert.equal(isSupportedPlatform("darwin"), true);
    assert.equal(isSupportedPlatform("win32"), true);
    assert.equal(isSupportedPlatform("linux"), false);
    assert.equal(getPlatformAdapter("darwin"), darwinPlatformAdapter);
    assert.equal(getPlatformAdapter("win32"), win32PlatformAdapter);
    assert.throws(
      () => getPlatformAdapter("linux"),
      (err: unknown) =>
        Boolean(
          err &&
            typeof err === "object" &&
            "code" in err &&
            (err as { code: string }).code === "unsupported_platform",
        ),
    );
  });

  it("enforces workspace guard rules cleanly on both darwin and win32", () => {
    const dWs = darwinPlatformAdapter.workspace;
    assert.equal(dWs.isBlockedExact(dWs.normalizePath("/")), true);
    assert.equal(dWs.isBlockedExact(dWs.normalizePath("/Users/alice/project")), false);
    const dPrefixes = dWs.getBlockedPrefixes("/Users/alice");
    assert.ok(dPrefixes.includes("/etc"));
    assert.ok(dPrefixes.includes("/System"));
    assert.ok(dPrefixes.includes("/Users/alice/Library/Keychains"));

    const wWs = win32PlatformAdapter.workspace;
    assert.equal(wWs.normalizePath("C:\\Users\\Alice\\Repo\\"), "c:\\users\\alice\\repo");
    assert.equal(wWs.isBlockedExact(wWs.normalizePath("C:\\")), true);
    assert.equal(wWs.isBlockedExact(wWs.normalizePath("D:\\")), true);
    assert.equal(wWs.isBlockedExact(wWs.normalizePath("C:\\Users\\Alice\\Repo")), false);
    const wPrefixes = wWs.getBlockedPrefixes("C:\\Users\\Alice", {
      APPDATA: "C:\\Users\\Alice\\AppData\\Roaming",
    });
    assert.ok(wPrefixes.includes("C:\\Windows"));
    assert.ok(wPrefixes.includes("C:\\Program Files"));
    assert.ok(wPrefixes.includes("C:\\Users\\Alice\\AppData\\Roaming\\Microsoft\\Protect"));
  });

  it("resolves CLI command invocation properly for darwin and win32", () => {
    const dInv = darwinPlatformAdapter.cli.resolveCommandInvocation("/usr/local/bin/agy", ["acp"]);
    assert.deepEqual(dInv, {
      command: "/usr/local/bin/agy",
      args: ["acp"],
      windowsHide: false,
    });

    const wCmdInv = win32PlatformAdapter.cli.resolveCommandInvocation(
      "C:\\Users\\alice\\AppData\\Roaming\\npm\\codebuddy.cmd",
      ["--version"],
      { ComSpec: "C:\\Windows\\System32\\cmd.exe" },
    );
    assert.deepEqual(wCmdInv, {
      command: "C:\\Windows\\System32\\cmd.exe",
      args: ["/d", "/s", "/c", '"C:\\Users\\alice\\AppData\\Roaming\\npm\\codebuddy.cmd --version"'],
      windowsHide: true,
      windowsVerbatimArguments: true,
    });

    const wSpacedCmdInv = win32PlatformAdapter.cli.resolveCommandInvocation(
      "C:\\Program Files\\Tool\\codebuddy.cmd",
      ["--dir", "C:\\My Docs\\a&b", 'say "hi" %OS%'],
      { ComSpec: "C:\\Windows\\System32\\cmd.exe" },
    );
    assert.equal(wSpacedCmdInv.windowsVerbatimArguments, true);
    assert.equal(
      wSpacedCmdInv.args[3],
      '""C:\\Program Files\\Tool\\codebuddy.cmd" --dir "C:\\My Docs\\a&b" "say "\\^""hi"\\^"" "^%"OS"^%"',
    );

    const wExeInv = win32PlatformAdapter.cli.resolveCommandInvocation(
      "C:\\Users\\alice\\.local\\bin\\agy.exe",
      ["acp"],
    );
    assert.deepEqual(wExeInv, {
      command: "C:\\Users\\alice\\.local\\bin\\agy.exe",
      args: ["acp"],
      windowsHide: true,
    });
  });

  it("builds isolated HOME environments for both platforms", () => {
    assert.equal(darwinPlatformAdapter.process.guiSpawnOptions.detached, true);
    assert.equal(win32PlatformAdapter.process.guiSpawnOptions.detached, false);
    assert.ok(darwinPlatformAdapter.process.baseSystemEnvKeys.includes("HOME"));
    assert.ok(!darwinPlatformAdapter.process.baseSystemEnvKeys.includes("USERPROFILE"));
    assert.ok(win32PlatformAdapter.process.baseSystemEnvKeys.includes("USERPROFILE"));
    assert.ok(win32PlatformAdapter.process.baseSystemEnvKeys.includes("APPDATA"));
    assert.ok(
      darwinPlatformAdapter.apps.workbuddy
        .getProductJsonCandidates("/opt/homebrew/bin/codebuddy")
        .some((p) => p.endsWith("/product.json")),
    );
    assert.ok(
      win32PlatformAdapter.apps.workbuddy
        .getProductJsonCandidates("C:\\Users\\alice\\AppData\\Roaming\\npm\\codebuddy.cmd")
        .some((p) => p.endsWith("\\product.json")),
    );

    const dEnv = darwinPlatformAdapter.process.buildIsolatedHomeEnv(
      { FOO: "bar", HOME: "/Users/real" },
      "/tmp/isolated",
    );
    assert.equal(dEnv.HOME, "/tmp/isolated");
    assert.equal(dEnv.FOO, "bar");

    const wHome = "C:\\cortex\\data\\trae-bridge\\home";
    const wEnv = win32PlatformAdapter.process.buildIsolatedHomeEnv(
      { FOO: "bar", USERPROFILE: "C:\\Users\\real" },
      wHome,
    );
    assert.equal(wEnv.HOME, wHome);
    assert.equal(wEnv.USERPROFILE, wHome);
    assert.equal(wEnv.APPDATA, path.win32.join(wHome, "AppData", "Roaming"));
    assert.equal(wEnv.LOCALAPPDATA, path.win32.join(wHome, "AppData", "Local"));
    assert.equal(wEnv.FOO, "bar");
  });

  it("locates TRAE resources, data dir, and Electron binary on both platforms", () => {
    const dEnv = { HOME: "/Users/alice" };
    const dExists = makeExists([
      "/Applications/Trae CN.app/Contents/Resources/app/product.json",
      "/Users/alice/Library/Application Support/Trae CN/User/globalStorage/storage.json",
      "/Applications/Trae CN.app/Contents/MacOS/Electron",
    ]);
    assert.equal(
      darwinPlatformAdapter.apps.trae.findResourcesDir(dEnv, dExists),
      "/Applications/Trae CN.app/Contents/Resources",
    );
    assert.equal(
      darwinPlatformAdapter.apps.trae.findDataDir(dEnv, dExists),
      "/Users/alice/Library/Application Support/Trae CN",
    );
    assert.equal(
      darwinPlatformAdapter.apps.trae.findElectronBin(dEnv, dExists),
      "/Applications/Trae CN.app/Contents/MacOS/Electron",
    );

    const wEnv = {
      USERPROFILE: "C:\\Users\\alice",
      LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local",
      APPDATA: "C:\\Users\\alice\\AppData\\Roaming",
      ProgramFiles: "C:\\Program Files",
    };
    const wExists = makeExists([
      "C:\\Users\\alice\\AppData\\Local\\Programs\\Trae CN\\resources\\app\\product.json",
      "C:\\Users\\alice\\AppData\\Roaming\\Trae CN\\User\\globalStorage\\storage.json",
      "C:\\Users\\alice\\AppData\\Local\\Programs\\Trae CN\\Trae CN.exe",
    ]);
    assert.equal(
      win32PlatformAdapter.apps.trae.findResourcesDir(wEnv, wExists),
      "C:\\Users\\alice\\AppData\\Local\\Programs\\Trae CN\\resources",
    );
    assert.equal(
      win32PlatformAdapter.apps.trae.findDataDir(wEnv, wExists),
      "C:\\Users\\alice\\AppData\\Roaming\\Trae CN",
    );
    assert.equal(
      win32PlatformAdapter.apps.trae.findElectronBin(wEnv, wExists),
      "C:\\Users\\alice\\AppData\\Local\\Programs\\Trae CN\\Trae CN.exe",
    );

    const wCustomEnv = {
      ...wEnv,
      CORTEX_TRAE_APP: "D:\\Trae CN",
    };
    assert.equal(
      win32PlatformAdapter.apps.trae.findElectronBin(
        wCustomEnv,
        makeExists(["D:\\Trae CN\\resources\\app\\product.json", "D:\\Trae CN\\Trae.exe"]),
      ),
      "D:\\Trae CN\\Trae.exe",
    );

    for (const adapter of [darwinPlatformAdapter, win32PlatformAdapter]) {
      assert.equal(typeof adapter.process.spawnGuiApp, "function");
      assert.equal(typeof adapter.process.findProcessPidByArg, "function");
      assert.equal(typeof adapter.process.setProcessWindowVisibility, "function");
    }
  });

  it("locates PhanthyWork, LobsterAI, WorkBuddy, Antigravity, and Codex cleanly on both platforms", () => {
    const dEnv = { HOME: "/Users/alice", PATH: "/custom/bin:/usr/bin" };
    assert.equal(
      darwinPlatformAdapter.apps.phanthy.resolveCodeoInApp("/Applications/PhanthyWork.app"),
      "/Applications/PhanthyWork.app/Contents/MacOS/phanthy-codeo",
    );
    assert.equal(
      darwinPlatformAdapter.apps.phanthy.defaultMirrorDbPath(dEnv),
      "/Users/alice/.local/share/phanthy-codeo/opencode.db",
    );
    assert.equal(
      darwinPlatformAdapter.apps.lobsterai.getDataDir(dEnv),
      "/Users/alice/Library/Application Support/LobsterAI",
    );
    assert.ok(
      darwinPlatformAdapter.apps.workbuddy.getCliCandidates(undefined, dEnv).includes("/custom/bin/codebuddy"),
    );
    assert.equal(
      darwinPlatformAdapter.apps.antigravity.locateBinary(
        undefined,
        dEnv,
        makeExists(["/Users/alice/.local/bin/agy"]),
      ),
      "/Users/alice/.local/bin/agy",
    );
    assert.equal(
      darwinPlatformAdapter.apps.codex.locateBinary(undefined, dEnv, makeExists(["/custom/bin/codex"])),
      "/custom/bin/codex",
    );

    const wEnv = {
      USERPROFILE: "C:\\Users\\alice",
      LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local",
      APPDATA: "C:\\Users\\alice\\AppData\\Roaming",
      ProgramFiles: "C:\\Program Files",
      PATH: "C:\\Tools;C:\\Windows\\System32",
    };
    assert.equal(
      win32PlatformAdapter.apps.phanthy.resolveCodeoInApp("C:\\Apps\\PhanthyWork"),
      "C:\\Apps\\PhanthyWork\\phanthy-codeo.exe",
    );
    assert.equal(
      win32PlatformAdapter.apps.phanthy.defaultMirrorDbPath(
        wEnv,
        makeExists(["C:\\Users\\alice\\AppData\\Local\\phanthy-codeo\\opencode.db"]),
      ),
      "C:\\Users\\alice\\AppData\\Local\\phanthy-codeo\\opencode.db",
    );
    assert.equal(
      win32PlatformAdapter.apps.lobsterai.getDataDir(wEnv),
      "C:\\Users\\alice\\AppData\\Roaming\\LobsterAI",
    );
    assert.ok(
      win32PlatformAdapter.apps.workbuddy
        .getCliCandidates(undefined, wEnv)
        .includes("C:\\Users\\alice\\AppData\\Roaming\\npm\\codebuddy.cmd"),
    );
    assert.equal(
      win32PlatformAdapter.apps.antigravity.locateBinary(
        undefined,
        wEnv,
        makeExists(["C:\\Tools\\agy.cmd"]),
      ),
      "C:\\Tools\\agy.cmd",
    );
    assert.equal(
      win32PlatformAdapter.apps.codex.locateBinary(
        undefined,
        wEnv,
        makeExists(["C:\\Users\\alice\\AppData\\Roaming\\npm\\codex.cmd"]),
      ),
      "C:\\Users\\alice\\AppData\\Roaming\\npm\\codex.cmd",
    );
  });

  it("rejects invalid PIDs in setProcessWindowVisibility on both platforms", async () => {
    for (const adapter of [darwinPlatformAdapter, win32PlatformAdapter]) {
      assert.equal(await adapter.process.setProcessWindowVisibility(0, "hidden"), false);
      assert.equal(await adapter.process.setProcessWindowVisibility(-10, "visible"), false);
      assert.equal(await adapter.process.setProcessWindowVisibility(1.5, "hidden"), false);
    }
  });

  it("supports runSilentDesktopSession missing-path guard and CORTEX_PHANTHY_APP on both platforms", async () => {
    const dRes = await darwinPlatformAdapter.desktop.runSilentDesktopSession({
      appName: "PhanthyWork",
      candidatePaths: ["/nonexistent/path/PhanthyWork.app"],
    });
    assert.equal(dRes.status, "missing");

    const wRes = await win32PlatformAdapter.desktop.runSilentDesktopSession({
      appName: "PhanthyWork",
      candidatePaths: ["Z:\\nonexistent\\PhanthyWork.exe"],
    });
    assert.equal(wRes.status, "missing");

    assert.equal(
      darwinPlatformAdapter.apps.phanthy.getDesktopAppCandidates({
        CORTEX_PHANTHY_APP: "/Custom/PhanthyWork.app",
      })[0],
      "/Custom/PhanthyWork.app",
    );
    assert.equal(
      win32PlatformAdapter.apps.phanthy.getDesktopAppCandidates({
        CORTEX_PHANTHY_APP: "D:\\Apps\\PhanthyWork.exe",
      })[0],
      "D:\\Apps\\PhanthyWork.exe",
    );
  });
});
