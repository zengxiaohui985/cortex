import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { codeoPaths } from "../packages/core/phanthy-codeo.ts";

test("Codeo prefers user CLI and excludes alternate names and relative paths", () => {
  assert.deepEqual(
    codeoPaths(
      { HOME: "/home/dev", PATH: ".:/opt/bin:/opt/bin" },
      "darwin",
      (p) =>
        String(p).startsWith("/home/") || String(p).startsWith("/opt/bin/"),
    ),
    ["/home/dev/.bun/bin/phanthy-codeo", "/opt/bin/phanthy-codeo"],
  );
});
test("Windows finds npm cmd without a desktop app", () => {
  const target =
    "C:\\Users\\Example User\\AppData\\Roaming\\npm\\phanthy-codeo.cmd";
  assert.deepEqual(
    codeoPaths(
      {
        USERPROFILE: "C:\\Users\\Example User",
        APPDATA: "C:\\Users\\Example User\\AppData\\Roaming",
      },
      "win32",
      (p) => p === target,
    ),
    [target],
  );
});
test("Invalid manual paths do not select a different executable", () => {
  for (const invalid of [
    "phanthy-codeo",
    "/Applications/PhanthyWork.app",
    "/bin/phanthy-code",
    "/missing/phanthy-codeo",
  ]) {
    assert.deepEqual(
      codeoPaths(
        { CORTEX_PHANTHY_CODEO: invalid, PATH: "/opt/bin" },
        "darwin",
        (p) => !String(p).startsWith("/missing/"),
      ),
      [],
    );
  }
});
test("Local agent requires an attended terminal", () => {
  const result = spawnSync(
    process.execPath,
    ["scripts/phanthy-agent.mjs", "."],
    { encoding: "utf8", timeout: 5000 },
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /本机交互终端/);
});
