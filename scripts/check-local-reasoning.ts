import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
const cwd = await realpath(
  await mkdtemp(join(tmpdir(), "gateway-reasoning-check-")),
);
const reports: any[] = [];
const cases = [
  {
    model: "local-gateway/deepseek-4.1-flash",
    prompt:
      "A token starts at 0. In exactly 18 moves, each move adds 2 or subtracts 1. Count the sequences ending at 9 that never go below 0. Return the integer and a brief result explanation. Do not use tools.",
  },
  {
    model: "local-gateway/DeepSeek-V4-Pro",
    prompt:
      "Five people Ada, Bob, Cai, Dan and Emma sit left to right. Ada is somewhere left of Bob. Cai is immediately right of Dan. Emma is not at either end. Bob is at an end. Dan is left of Emma. Give one seating order and a brief justification. Do not use tools.",
  },
];
try {
  for (const entry of cases.filter(
    (e) =>
      !process.env.GATEWAY_CHECK_MODEL ||
      e.model === process.env.GATEWAY_CHECK_MODEL,
  )) {
    const started = Date.now();
    let firstReasoningMs: number | undefined,
      firstTextMs: number | undefined,
      reasoningChars = 0,
      textChars = 0,
      buffer = "",
      errors = 0;
    let stderr = "";
    const child = spawn(
      "opencode",
      [
        "run",
        "--format",
        "json",
        "--thinking",
        "--title",
        "Gateway display reasoning verification",
        "--model",
        entry.model,
        "--dir",
        cwd,
        entry.prompt,
      ],
      {
        cwd,
        env: {
          ...process.env,
          OPENCODE_CONFIG_CONTENT: JSON.stringify({
            permission: { "*": "deny" },
          }),
          OPENCODE_DISABLE_AUTOUPDATE: "true",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    child.stdout.on("data", (bytes) => {
      buffer += bytes;
      let end: number;
      while ((end = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        try {
          const event = JSON.parse(line);
          const type = event.part?.type ?? event.type;
          const text = event.part?.text ?? event.text ?? "";
          if (type === "reasoning" && text) {
            firstReasoningMs ??= Date.now() - started;
            reasoningChars += text.length;
          }
          if (type === "text" && text) {
            firstTextMs ??= Date.now() - started;
            textChars += text.length;
          }
          if (event.type === "error") errors++;
        } catch {}
      }
      if (buffer.length > 8 * 1024 * 1024) child.kill("SIGKILL");
    });
    child.stderr.on("data", (b) => (stderr = (stderr + b).slice(-1000)));
    const timer = setTimeout(() => child.kill("SIGKILL"), 120000);
    let exit: number | null;
    try {
      exit = await new Promise((resolve, reject) => {
        child.once("error", reject);
        child.once("exit", resolve);
      });
    } finally {
      clearTimeout(timer);
    }
    const report = {
      model: entry.model,
      passed: exit === 0 && !errors && reasoningChars > 0 && textChars > 0,
      exit,
      firstReasoningMs,
      firstTextMs,
      totalMs: Date.now() - started,
      reasoningChars,
      textChars,
      errors,
      stderrPresent: !!stderr,
    };
    reports.push(report);
    console.log(JSON.stringify(report));
  }
} finally {
  await rm(cwd, { recursive: true, force: true });
}
if (process.env.GATEWAY_CHECK_REPORT)
  await writeFile(
    process.env.GATEWAY_CHECK_REPORT,
    JSON.stringify(
      {
        scope:
          "actual local OpenCode, normal global config/plugins, real model display summaries; metadata only",
        reports,
        passed: reports.every((r) => r.passed),
      },
      null,
      2,
    ) + "\n",
  );
if (!reports.every((r) => r.passed)) process.exitCode = 1;
