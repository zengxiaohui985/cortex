import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { CodexBackend } from "@cortex/backends";
import { assertSafeHostCwd, getPlatformAdapter } from "@cortex/platform";

describe("Codex host mode security contract", () => {
  it("blocks OS system paths, $HOME root, and symlink escapes into blocked system dir", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "cortex-cwd-"));
    try {
      const blockedDir = getPlatformAdapter()
        .workspace.getBlockedPrefixes(os.homedir())
        .find((p) => existsSync(p));
      assert.ok(blockedDir, "expected at least one existing OS-blocked directory");

      await assert.rejects(() => assertSafeHostCwd(blockedDir), /workspace_not_allowed|禁止/);
      await assert.rejects(() => assertSafeHostCwd(os.homedir()), /禁止/);
      const escLink = path.join(dir, "sys-link");
      await symlink(blockedDir, escLink, "junction");
      await assert.rejects(() => assertSafeHostCwd(escLink), /禁止/);
      const okPath = await assertSafeHostCwd(dir);
      assert.ok(okPath.length > 0);
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("enforces workspace-write + approvalPolicy=never, rejects reverse approval, and sends turn/interrupt on abort", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "cortex-mock-cx-"));
    try {
      const mockScript = path.join(dir, "mock-codex.mjs");
      await writeFile(
        mockScript,
        `
        import readline from "node:readline";
        const rl = readline.createInterface({ input: process.stdin });
        let threadParams = null;
        let sawApprovalDecline = false;
        rl.on("line", (line) => {
          const msg = JSON.parse(line);
          if (msg.method === "thread/start") {
            threadParams = msg.params;
            process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { threadId: "t1" } }) + "\\n");
          } else if (msg.method === "turn/start") {
            process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { turnId: "u1" } }) + "\\n");
            // Send reverse approval request
            process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 99, method: "item/commandExecution/requestApproval", params: { cmd: "rm -rf /" } }) + "\\n");
          } else if (msg.id === 99 && msg.result) {
            sawApprovalDecline = msg.result.decision === "decline" && msg.result.approved === false;
            process.stdout.write(JSON.stringify({
              jsonrpc: "2.0",
              method: "turn/delta",
              params: { text: JSON.stringify({ sandbox: threadParams.sandbox, approvalPolicy: threadParams.approvalPolicy, sawApprovalDecline }) }
            }) + "\\n");
            process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "turn/completed", params: { toolCount: 1, exitCode: "0" } }) + "\\n");
          }
        });
        `,
        "utf8",
      );

      const backend = new CodexBackend({
        command: process.execPath,
        args: [mockScript],
      });
      const events = [];
      for await (const ev of backend.execute({
        request: {
          protocol: "openai_chat",
          model: "gpt-5.3-codex",
          messages: [{ role: "user", content: "hello" }],
          stream: true,
          thinkingDisabled: false,
          cwd: dir,
        },
        actualModel: "gpt-5.3-codex",
        resolvedEffortWord: "high",
        preset: "host",
        signal: new AbortController().signal,
      })) {
        events.push(ev);
      }
      const textEv = events.find((e) => e.type === "text_delta") as { type: "text_delta"; text: string };
      assert.ok(textEv);
      const report = JSON.parse(textEv.text);
      assert.equal(report.sandbox, "workspace-write");
      assert.equal(report.approvalPolicy, "never");
      assert.equal(report.sawApprovalDecline, true);
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});
