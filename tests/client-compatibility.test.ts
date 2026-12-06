import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { verifyTraeBinary } from "../packages/backend-adapters/trae-client.ts";
import { verifyMiniMaxPackage } from "../packages/backend-adapters/minimax-runtime.mjs";
const require = createRequire(import.meta.url);
const {
  verifyWorkBuddyApplication,
} = require("../packages/backend-adapters/workbuddy-bootstrap-helper.cjs");

test("TRAE accepts installed releases without a version allowlist and rejects unrelated executables", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cortex-version-test-"));
  try {
    const bin = join(dir, "traecli");
    for (const version of ["0.218.0", "0.219.0", "10.0.0-preview.1"]) {
      await writeFile(
        bin,
        `#!/bin/sh\nprintf '%s\\n' 'traecli ${version}' 'installation: public'\n`,
        { mode: 0o700 },
      );
      assert.equal(await verifyTraeBinary(bin), version);
    }
    await writeFile(
      bin,
      "#!/bin/sh\nprintf '%s\\n' 'unrelated 0.219.0' 'installation: public'\n",
      { mode: 0o700 },
    );
    await assert.rejects(
      verifyTraeBinary(bin),
      (e: any) => e.code === "trae_unavailable",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("MiniMax accepts changed release files, retains package identity and required interface layout checks", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cortex-minimax-version-"));
  const manifest = require("../packages/backend-adapters/minimax-manifest.json");
  try {
    for (const f of manifest.requiredFiles) {
      await mkdir(join(dir, f, ".."), { recursive: true });
      await writeFile(
        join(dir, f),
        "// fixture content differs from every historical release\n",
      );
    }
    const bin = join(dir, "cli.js");
    for (const version of ["0.8.2", "0.9.0", "10.0.0"]) {
      await writeFile(
        join(dir, "package.json"),
        JSON.stringify({ name: "@minimax-ai/code", version }),
      );
      assert.equal((await verifyMiniMaxPackage(bin)).version, version);
    }
    await writeFile(
      join(dir, "package.json"),
      JSON.stringify({ name: "unrelated", version: "10.0.0" }),
    );
    await assert.rejects(verifyMiniMaxPackage(bin), /identity/);
    await writeFile(
      join(dir, "package.json"),
      JSON.stringify({ name: "@minimax-ai/code", version: "10.0.0" }),
    );
    await rm(join(dir, manifest.requiredFiles.at(-1)));
    await assert.rejects(verifyMiniMaxPackage(bin));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("WorkBuddy checks official signing identity without release hashes and propagates invalid signatures", () => {
  let call: any[] = [];
  verifyWorkBuddyApplication(
    "/Applications/WorkBuddy.app/Contents",
    (...args: any[]) => {
      call = args;
    },
  );
  assert.equal(call[0], "/usr/bin/codesign");
  assert.ok(call[1].includes("--strict"));
  assert.ok(call[1].includes("--deep"));
  assert.ok(
    call[1].some(
      (s: string) =>
        s.startsWith("=anchor apple generic") &&
        s.includes('identifier "com.tencent.workbuddy.mac"'),
    ),
  );
  assert.ok(call[1].some((s: string) => s.includes("FN2V63AD2J")));
  assert.equal(call[1].at(-1), "/Applications/WorkBuddy.app");
  assert.throws(
    () =>
      verifyWorkBuddyApplication("/Applications/WorkBuddy.app/Contents", () => {
        throw Error("invalid signature");
      }),
    /invalid signature/,
  );
});
