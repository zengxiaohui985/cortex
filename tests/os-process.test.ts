import test from "node:test";
import assert from "node:assert/strict";
import {
  parseDarwinLsofPorts,
  parseDarwinPsOutput,
} from "../packages/backend-adapters/darwin-process.ts";
import {
  listProcessListeningPorts,
  listUserProcesses,
  readProcessEnvironment,
  supportsProcessDiscovery,
} from "../packages/backend-adapters/os-process.ts";
import { parseAntigravityProcesses } from "../packages/backend-adapters/antigravity.ts";

test("darwin-process parses ps and lsof output cleanly", () => {
  const procs = parseDarwinPsOutput(
    [
      "  123 /Applications/Antigravity.app/Contents/Resources/bin/language_server --csrf_token=tok-mac-1 --read_host_bridge_token_from_stdin",
      "  456 /usr/bin/zsh",
    ].join("\n"),
  );
  assert.equal(procs.length, 2);
  assert.equal(procs[0].pid, 123);
  assert.equal(procs[0].name, "language_server");
  assert.deepEqual(parseAntigravityProcesses(procs, "darwin"), [
    { pid: 123, csrf: "tok-mac-1", stdinAuth: true },
  ]);

  const ports = parseDarwinLsofPorts(
    ["p123", "n127.0.0.1:41001", "n[::1]:41002", "n192.168.1.5:8080", "n*:41001"].join("\n"),
  );
  assert.deepEqual(ports, [41001, 41002]);
});

test("os-process facade dispatches symmetrically to darwin and win32 drivers", async () => {
  assert.equal(supportsProcessDiscovery("darwin"), true);
  assert.equal(supportsProcessDiscovery("win32"), true);

  const darwinCalls: string[] = [];
  const darwinProcs = await listUserProcesses({
    platform: "darwin",
    execImpl: async (file: string) => {
      darwinCalls.push(file);
      return {
        stdout:
          "  99 /Applications/Antigravity.app/Contents/Resources/bin/language_server --csrf_token=mac-abc\n",
      };
    },
  });
  assert.deepEqual(darwinCalls, ["/bin/ps"]);
  assert.equal(darwinProcs[0].pid, 99);

  const darwinPorts = await listProcessListeningPorts(99, {
    platform: "darwin",
    execImpl: async (file: string) => {
      assert.equal(file, "/usr/sbin/lsof");
      return { stdout: "n127.0.0.1:45555\n" };
    },
  });
  assert.deepEqual(darwinPorts, [45555]);

  const darwinEnv = await readProcessEnvironment(99, {
    platform: "darwin",
    execImpl: async (file: string) => {
      assert.equal(file, "/bin/ps");
      return { stdout: "ANTIGRAVITY_SERVER_CSRF_TOKEN=env-tok-123456" };
    },
  });
  assert.match(darwinEnv ?? "", /ANTIGRAVITY_SERVER_CSRF_TOKEN=env-tok-123456/);

  const winCalls: string[] = [];
  const winProcs = await listUserProcesses({
    platform: "win32",
    win32NameLike: "%language_server%",
    execImpl: async (file: string) => {
      winCalls.push(file);
      return {
        stdout: JSON.stringify({
          ProcessId: 888,
          ParentProcessId: 10,
          Name: "language_server_windows_x64.exe",
          ExecutablePath: "C:\\Antigravity\\language_server_windows_x64.exe",
          CommandLine: "--csrf_token=win-xyz",
        }),
      };
    },
  });
  assert.deepEqual(winCalls, ["powershell.exe"]);
  assert.equal(winProcs[0].pid, 888);
  assert.deepEqual(parseAntigravityProcesses(winProcs, "win32"), [
    { pid: 888, csrf: "win-xyz", stdinAuth: false },
  ]);

  // Windows driver returns null for readProcessEnvironment (not supported)
  assert.equal(await readProcessEnvironment(888, { platform: "win32" }), null);
});
