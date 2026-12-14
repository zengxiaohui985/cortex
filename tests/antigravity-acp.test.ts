import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import {
  AgyAcpSession,
  AntigravityAdapter,
  locateAgyBinary,
  normalizeAgyUsage,
  parseAgyModelsOutput,
  parseAgyUsageOutput,
} from "../packages/backend-adapters/antigravity.ts";

test("parseAgyModelsOutput handles both non-TTY TSV and TTY table formats", () => {
  const tsv = [
    "gemini-4-neon-medium\tGemini 4 Neon (Medium)",
    "gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)",
  ].join("\n");
  const tsvModels = parseAgyModelsOutput(tsv);
  assert.equal(tsvModels.length, 2);
  assert.equal(tsvModels[0].id, "gemini-4-neon-medium");
  assert.equal(tsvModels[0].name, "Gemini 4 Neon (Medium)");

  const raw = [
    "\r\x1b[2K⠋ Fetching available models...",
    "gemini-4-neon-medium           Gemini 4 Neon (Medium)",
    "gemini-4-hydrogen-high         Gemini 4 Hydrogen (High)",
    "claude-sonnet-5-5-medium       Claude Sonnet 5.5 (Medium)",
  ].join("\n");
  const models = parseAgyModelsOutput(raw);
  assert.equal(models.length, 3);
  assert.equal(models[0].id, "gemini-4-neon-medium");
  assert.equal(models[0].name, "Gemini 4 Neon (Medium)");
  assert.deepEqual(models[0].inputModalities, ["text", "image"]);
  assert.equal(models[2].id, "claude-sonnet-5-5-medium");
});

test("parseAgyUsageOutput parses both non-TTY TSV and TTY table quota lines", () => {
  const tsv = [
    "Gemini Models\tWeekly Limit Remaining\t65%\t2026-12-19T22:42:31Z",
    "Gemini Models\tFive Hour Limit Remaining\t89%\t2026-12-14T18:16:14Z",
    "Claude and GPT models\tWeekly Limit Remaining\t6%\t2026-12-18T05:41:21Z",
    "Claude and GPT models\tFive Hour Limit Remaining\t100%\t",
  ].join("\n");
  const tsvQuota = parseAgyUsageOutput(tsv);
  assert.equal(tsvQuota.groups.length, 2);
  assert.equal(tsvQuota.groups[0].name, "Gemini Models");
  assert.equal(tsvQuota.groups[0].windows[0].remainingPercent, 65);
  assert.equal(
    tsvQuota.groups[0].windows[0].resetsAt,
    "2026-12-19T22:42:31.000Z",
  );
  assert.equal(tsvQuota.groups[0].windows[1].windowMinutes, 300);
  assert.equal(tsvQuota.groups[0].windows[1].remainingPercent, 89);
  assert.equal(tsvQuota.groups[1].windows[1].remainingPercent, 100);
  assert.equal(tsvQuota.groups[1].windows[1].resetsAt, null);

  const raw = [
    "Quota:",
    "Gemini Models          Weekly Limit Remaining     69%   2026-12-20 06:42 CST",
    "Gemini Models          Five Hour Limit Remaining  83%   2026-12-14 19:23 CST",
    "Claude and GPT models  Weekly Limit Remaining     6%    2026-12-18 13:41 CST",
    "Claude and GPT models  Five Hour Limit Remaining  100%  ",
  ].join("\n");
  const quota = parseAgyUsageOutput(raw);
  assert.equal(quota.groups.length, 2);
  assert.equal(quota.groups[0].name, "Gemini Models");
  assert.equal(quota.groups[0].windows.length, 2);
  assert.equal(quota.groups[0].windows[0].windowMinutes, 10080);
  assert.equal(quota.groups[0].windows[0].remainingPercent, 69);
  assert.ok(quota.groups[0].windows[0].resetsAt?.startsWith("2026-12-19T22:42:00"));
  assert.equal(quota.groups[0].windows[1].windowMinutes, 300);
  assert.equal(quota.groups[0].windows[1].remainingPercent, 83);
  assert.equal(quota.groups[1].windows[1].remainingPercent, 100);
  assert.equal(quota.groups[1].windows[1].resetsAt, null);
});

test("normalizeAgyUsage combines uncached inputTokens with cachedReadTokens", () => {
  const usage = normalizeAgyUsage({
    inputTokens: 2208,
    outputTokens: 23,
    cachedReadTokens: 10169,
    cachedWriteTokens: 0,
    thoughtTokens: 19,
    totalTokens: 12400,
  });
  assert.ok(usage);
  assert.equal(usage.inputTokens, 12377);
  assert.equal(usage.cachedInputTokens, 10169);
  assert.equal(usage.outputTokens, 23);
  assert.equal(usage.reasoningOutputTokens, 19);
  assert.equal(usage.totalTokens, 12400);
  assert.equal(usage.source, "antigravity-client");
});

test("locateAgyBinary resolves PATH, default install dirs, and CORTEX_ANTIGRAVITY_BIN override", () => {
  assert.equal(
    locateAgyBinary(
      { CORTEX_ANTIGRAVITY_BIN: "/custom/agy" },
      "darwin",
      () => false,
    ),
    "/custom/agy",
  );
  assert.equal(
    locateAgyBinary(
      { PATH: "/usr/bin:/Users/dev/.local/bin", HOME: "/Users/dev" },
      "darwin",
      (p) => p === "/Users/dev/.local/bin/agy",
    ),
    "/Users/dev/.local/bin/agy",
  );
  assert.equal(
    locateAgyBinary(
      {
        PATH: "C:\\Windows\\System32",
        USERPROFILE: "C:\\Users\\dev",
        LOCALAPPDATA: "C:\\Users\\dev\\AppData\\Local",
      },
      "win32",
      (p) => p === "C:\\Users\\dev\\.local\\bin\\agy.exe" || p === "C:\\Users\\dev/.local/bin/agy.exe",
    )?.endsWith("agy.exe"),
    true,
  );
});

function createFakeAcpSpawn(handler: (msg: any, send: (m: any) => void) => void) {
  return () => {
    const proc: any = new EventEmitter();
    proc.pid = 42424;
    proc.exitCode = null;
    proc.signalCode = null;
    proc.killed = false;
    proc.stdin = new PassThrough();
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.kill = () => {
      proc.killed = true;
      proc.exitCode = 0;
      queueMicrotask(() => proc.emit("close", 0, null));
      return true;
    };
    const send = (obj: any) => proc.stdout.write(JSON.stringify(obj) + "\n");
    let buf = "";
    proc.stdin.on("data", (d: Buffer) => {
      buf += d.toString("utf8");
      let idx: number;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        handler(JSON.parse(line), send);
      }
    });
    return proc;
  };
}

test("AgyAcpSession rejects native permission requests and completed native tool calls", async () => {
  const spawnPermission = createFakeAcpSpawn((msg, send) => {
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
    } else if (msg.method === "session/new") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          sessionId: "sid-perm-1",
          models: {
            currentModelId: "gemini-4-hydrogen-low",
            availableModels: [
              { modelId: "gemini-4-hydrogen-low", name: "Hydrogen Low" },
            ],
          },
        },
      });
    } else if (msg.method === "session/prompt") {
      send({
        jsonrpc: "2.0",
        id: 99,
        method: "session/request_permission",
        params: {
          sessionId: "sid-perm-1",
          options: [{ optionId: "reject", kind: "reject_once" }],
        },
      });
    } else if (msg.method === "session/close") {
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
    }
  });

  const s1 = await AgyAcpSession.open({
    binaryPath: "/fake/agy",
    modelId: "gemini-4-hydrogen-low",
    spawnFn: spawnPermission as any,
  });
  try {
    await assert.rejects(
      s1.prompt([{ type: "text", text: "hi" }]),
      (err: any) => err.code === "native_tool_attempt",
    );
  } finally {
    await s1.close();
  }

  const spawnToolCompleted = createFakeAcpSpawn((msg, send) => {
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
    } else if (msg.method === "session/new") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          sessionId: "sid-tool-2",
          models: {
            currentModelId: "gemini-4-hydrogen-low",
            availableModels: [
              { modelId: "gemini-4-hydrogen-low", name: "Hydrogen Low" },
            ],
          },
        },
      });
    } else if (msg.method === "session/prompt") {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sid-tool-2",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "call_1",
            name: "read_file",
            status: "completed",
          },
        },
      });
    } else if (msg.method === "session/close") {
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
    }
  });

  const s2 = await AgyAcpSession.open({
    binaryPath: "/fake/agy",
    modelId: "gemini-4-hydrogen-low",
    spawnFn: spawnToolCompleted as any,
  });
  try {
    await assert.rejects(
      s2.prompt([{ type: "text", text: "hi" }]),
      (err: any) => err.code === "native_tool_attempt",
    );
  } finally {
    await s2.close();
  }
});

test("AntigravityAdapter enforces maxActiveProcesses cap to prevent runaway spawns", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let started = 0;
  const adapter = new AntigravityAdapter(
    {
      models: async () => [
        {
          id: "gemini-4-hydrogen-low",
          name: "Hydrogen Low",
          inputModalities: ["text"],
          source: "client_catalog",
          verification: "declared",
        },
      ],
      openSession: async () => {
        started++;
        return {
          sessionId: `s-${started}`,
          availableModels: [],
          pid: started,
          isAlive: true,
          async prompt() {
            await gate;
            return {
              content: "OK",
              reasoning: "",
              stopReason: "end_turn",
              usage: null,
            };
          },
          async close() {},
        } as any;
      },
    },
    { maxActiveProcesses: 1, reuseSessions: false },
  );

  const p1 = adapter.complete("gemini-4-hydrogen-low", [
    { role: "user", content: "first" },
  ]);
  // Give p1 a tick to enter active execution
  await new Promise((r) => setTimeout(r, 15));
  await assert.rejects(
    adapter.complete("gemini-4-hydrogen-low", [
      { role: "user", content: "second" },
    ]),
    (err: any) => err.code === "rate_limited",
  );
  release();
  assert.equal((await p1).content, "OK");
  await adapter.dispose();
});
