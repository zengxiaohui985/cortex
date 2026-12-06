import { spawn } from "node:child_process";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { codeFingerprint } from "../packages/core/release.ts";
import { installedClientVersions } from "../packages/core/readiness.ts";
const root = fileURLToPath(new URL("../", import.meta.url));
const quick = process.argv.includes("--quick");
const reportPath = resolve(
  process.env.GATEWAY_VERIFY_REPORT ?? "data/release-verification.json",
);
const before = await codeFingerprint(root);
const versionsBefore = await installedClientVersions();
const cleanEnv = { ...process.env };
for (const key of [
  "OPENCODE_USAGE_FIXTURE_QUEUE_TIMEOUT",
  "OPENCODE_USAGE_FIXTURE_CONCURRENT",
  "OPENCODE_USAGE_FIXTURE_DISCONNECT",
  "OPENCODE_USAGE_FIXTURE_DISCONNECT_PARTIAL",
  "GATEWAY_LIVE_MODEL",
  "GATEWAY_SMOKE_REPORT",
  "OPENCODE_USAGE_FIXTURE_TOOL_ERROR",
  "OPENCODE_USAGE_FIXTURE_MEDIA_ERROR",
  "OPENCODE_USAGE_FIXTURE_TIMEOUT",
  "OPENCODE_USAGE_FIXTURE_TIMEOUT_PARTIAL",
  "OPENCODE_USAGE_FIXTURE_NO_LIMIT",
])
  delete cleanEnv[key];
const node = process.execPath;
const steps: {
  name: string;
  command: string;
  args: string[];
  env?: Record<string, string>;
}[] = [
  { name: "typecheck", command: "npm", args: ["run", "typecheck"] },
  { name: "protocol-regressions", command: "npm", args: ["test"] },
  {
    name: "phanthy-native-opencode-tool-roundtrip",
    command: node,
    args: ["scripts/check-opencode-phanthy.ts"],
  },
  {
    name: "workbuddy-opencode-tool-roundtrip",
    command: node,
    args: ["scripts/check-opencode-workbuddy.ts"],
  },
  {
    name: "trae-opencode-session-cache-and-tool-roundtrip",
    command: node,
    args: ["scripts/check-opencode-trae.ts"],
  },
  {
    name: "minimax-opencode-session-cache-and-tool-roundtrip",
    command: node,
    args: ["scripts/check-opencode-minimax.ts"],
  },
  {
    name: "qoder-opencode-session-cache-and-tool-roundtrip",
    command: node,
    args: ["scripts/check-opencode-qoder.ts"],
  },
  {
    name: "opencode-usage",
    command: node,
    args: ["scripts/check-opencode-usage.ts"],
  },
  {
    name: "v1-metadata-compatibility-and-independent-executors",
    command: node,
    args: ["scripts/check-opencode-executor-pool.ts"],
  },
  {
    name: "same-codex-backend-background-and-task",
    command: node,
    args: ["scripts/check-opencode-usage.ts"],
    env: { OPENCODE_USAGE_FIXTURE_CONCURRENT: "1" },
  },
  {
    name: "queue-timeout-before-dispatch-no-replay",
    command: node,
    args: ["scripts/check-opencode-usage.ts"],
    env: { OPENCODE_USAGE_FIXTURE_QUEUE_TIMEOUT: "1" },
  },
  {
    name: "timeout-before-output-no-replay",
    command: node,
    args: ["scripts/check-opencode-usage.ts"],
    env: { OPENCODE_USAGE_FIXTURE_TIMEOUT: "1" },
  },
  {
    name: "timeout-after-partial-no-replay",
    command: node,
    args: ["scripts/check-opencode-usage.ts"],
    env: {
      OPENCODE_USAGE_FIXTURE_TIMEOUT: "1",
      OPENCODE_USAGE_FIXTURE_TIMEOUT_PARTIAL: "1",
    },
  },
  {
    name: "disconnect-before-output-no-replay",
    command: node,
    args: ["scripts/check-opencode-usage.ts"],
    env: { OPENCODE_USAGE_FIXTURE_DISCONNECT: "1" },
  },
  {
    name: "disconnect-after-partial-no-replay",
    command: node,
    args: ["scripts/check-opencode-usage.ts"],
    env: {
      OPENCODE_USAGE_FIXTURE_DISCONNECT: "1",
      OPENCODE_USAGE_FIXTURE_DISCONNECT_PARTIAL: "1",
    },
  },
  {
    name: "twelve-tools-with-injected-failures",
    command: node,
    args: ["scripts/check-opencode-long-task.ts"],
  },
  ...(!quick
    ? [
        {
          name: "slow-100-second-tool-roundtrip-and-format-recovery",
          command: node,
          args: ["scripts/check-opencode-slow-turn.ts"],
        },
      ]
    : []),
];
const checks: { name: string; passed: boolean; durationMs: number }[] = [];
for (const step of steps) {
  const start = Date.now();
  console.log("Verifying: " + step.name);
  const child = spawn(step.command, step.args, {
    cwd: root,
    env: { ...cleanEnv, ...step.env },
    stdio: "inherit",
  });
  const exit = await new Promise<number | null>((done, reject) => {
    child.once("error", reject);
    child.once("exit", done);
  }).catch(() => -1);
  checks.push({
    name: step.name,
    passed: exit === 0,
    durationMs: Date.now() - start,
  });
  if (exit !== 0) break;
}
const after = await codeFingerprint(root);
const versionsAfter = await installedClientVersions();
const versionsUnchanged =
  JSON.stringify(versionsBefore) === JSON.stringify(versionsAfter);
const passed =
  versionsUnchanged &&
  checks.length === steps.length &&
  checks.every((c) => c.passed) &&
  before.fingerprint === after.fingerprint;
const report = {
  version: JSON.parse(await readFile(resolve(root, "package.json"), "utf8"))
    .version,
  verifiedAt: new Date().toISOString(),
  profile: quick ? "quick" : "full",
  passed,
  cloudInference: false,
  scope:
    "Installed OpenCode with isolated synthetic backends and owned temporary files",
  clientVersions: versionsAfter,
  clientVersionsUnchangedDuringVerification: versionsUnchanged,
  checks,
  ...after,
};
await mkdir(dirname(reportPath), { recursive: true });
await writeFile(reportPath, JSON.stringify(report, null, 2) + "\n", {
  mode: 0o600,
});
console.log(
  JSON.stringify({
    passed,
    profile: report.profile,
    report: reportPath,
    checks: checks.length,
    codeUnchangedDuringVerification: before.fingerprint === after.fingerprint,
    clientVersionsUnchanged: versionsUnchanged,
  }),
);
if (!passed) process.exitCode = 1;
