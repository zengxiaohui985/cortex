import { mkdtemp, mkdir, writeFile, rm, realpath } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
const root = await realpath(await mkdtemp(join(tmpdir(), "gateway-local-opencode-")));
const reports: any[] = [];
try {
  for (const model of process.env.GATEWAY_CHECK_MODELS?.split(",") ?? [
    "local-gateway/deepseek-4.1-flash",
    "local-gateway/DeepSeek-V4-Pro",
  ]) {
    const cwd = join(root, model.split("/").at(-1)!);
    await mkdir(cwd);
    const file = join(cwd, "nonce.txt"),
      nonce = randomBytes(16).toString("hex");
    await writeFile(file, nonce, { mode: 0o600 });
    // Use only the read tool in a canonical temporary workspace. macOS /var
    // aliases otherwise trigger OpenCode external-directory permission checks.
    const overlay = { permission: { "*": "deny", read: "allow" } };
    const child = spawn(
      "opencode",
      [
        "run",
        "--format",
        "json",
        "--title",
        "Local gateway verification",
        "--model",
        model,
        "--dir",
        cwd,
        `Read ${file} using the read tool exactly once. Reply with only its exact content. Never guess its content.`,
      ],
      {
        cwd,
        env: {
          ...process.env,
          OPENCODE_CONFIG_CONTENT: JSON.stringify(overlay),
          OPENCODE_DISABLE_AUTOUPDATE: "true",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stdout = "",
      stderr = "";
    child.stdout.on("data", (b) => {
      stdout += b;
      if (stdout.length > 8 * 1024 * 1024) child.kill();
    });
    child.stderr.on("data", (b) => {
      stderr = (stderr + b).slice(-4000);
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), 150000);
    let exit: number | null;
    try {
      exit = await new Promise((resolve, reject) => {
        child.once("error", reject);
        child.once("exit", resolve);
      });
    } finally {
      clearTimeout(timer);
    }
    const events = stdout
      .split("\n")
      .filter(Boolean)
      .flatMap((line) => {
        try {
          return [JSON.parse(line)];
        } catch {
          return [];
        }
      });
    const toolEvents = events.filter(
      (e) => e.type === "tool_use" || e.part?.type === "tool",
    );
    const text = events
      .filter((e) => e.type === "text" || e.part?.type === "text")
      .map((e) => e.part?.text ?? e.text ?? "")
      .join("");
    const read = toolEvents.some(
      (e) =>
        (e.part?.tool ?? e.tool) === "read" &&
        e.part?.state?.status === "completed",
    );
    const errorEvents = events.filter((e) => e.type === "error");
    const report = {
      model,
      passed:
        exit === 0 && read && text.includes(nonce) && errorEvents.length === 0,
      exitCode: exit,
      readToolCompleted: read,
      actualFileResultUsed: text.includes(nonce),
      toolEvents: toolEvents.length,
      errorNames: errorEvents.map((e) => e.error?.name ?? "unknown"),
      stderrPresent: !!stderr,
    };
    reports.push(report);
    console.log(JSON.stringify(report));
  }
} finally {
  await rm(root, { recursive: true, force: true });
}
if (process.env.GATEWAY_CHECK_REPORT)
  await writeFile(
    process.env.GATEWAY_CHECK_REPORT,
    JSON.stringify(
      {
        scope:
          "installed local OpenCode with normal global config/plugins; real model inference and owned temporary read tool",
        reports,
        passed: reports.every((r) => r.passed),
      },
      null,
      2,
    ) + "\n",
  );
if (!reports.every((r) => r.passed)) process.exitCode = 1;
