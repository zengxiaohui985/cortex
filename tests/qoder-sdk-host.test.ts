import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { QoderSdkHost } from "../packages/backend-adapters/qoder-sdk-host.ts";
const fixtureSDK = `
export const qodercliAuth=()=>({mode:'fixture'});
export const startDaemon=async()=>({stop:async()=>{}});
export function query({prompt,options}) {
 return {
  initializationResult:async()=>({models:[{modelId:'fixture',isEnabled:true}]}),
  getUsageInfo:async()=>({creditBalance:12.5}),
  close:async()=>{},
  async *[Symbol.asyncIterator](){
   for await(const message of prompt){
    yield {type:'stream_event',event:{delta:{type:'text_delta',text:message.message.content[0].text}}};
    yield {type:'result',subtype:'success',usage:{input_tokens:100,output_tokens:3,cache_read_input_tokens:20}};
   }
  }
 };
}
`;
async function fixture(source = fixtureSDK) {
  const dir = await mkdtemp(join(tmpdir(), "cortex-sdk-host-test-"));
  const sdk = join(dir, "installed-sdk.mjs");
  await writeFile(sdk, source);
  let pid: number | undefined;
  const factory = ((file: any, args: any, options: any) => {
    const child = spawn(file, args, options);
    pid = child.pid;
    return child;
  }) as typeof spawn;
  const host = new QoderSdkHost(
    {
      electron: process.execPath,
      sdk,
      worker: join(dir, "official-worker.mjs"),
    },
    factory,
  );
  return {
    host,
    dir,
    pid: () => pid,
    async cleanup() {
      await host.stop();
      await rm(dir, { recursive: true, force: true });
    },
  };
}
test("Qoder helper loads an installed SDK directly, supports successive prompts and closes its own process", async () => {
  const f = await fixture(),
    events: any[] = [];
  try {
    const initialization = await f.host.request("initialize", {
      cwd: f.dir,
      model: "fixture",
      sessionId: "owned-session",
    });
    assert.equal(initialization.models[0].modelId, "fixture");
    for (const text of ["first 中文", "second 中文"]) {
      let done: () => void = () => {};
      const result = new Promise<void>((resolve) => {
        done = resolve;
      });
      f.host.onEvent = (e) => {
        events.push(e);
        if (e.type === "result") done();
      };
      await f.host.request("prompt", { content: [{ type: "text", text }] });
      await result;
    }
    assert.deepEqual(
      events
        .filter((e) => e.type === "stream_event")
        .map((e) => e.event.delta.text),
      ["first 中文", "second 中文"],
    );
    assert.equal(events.filter((e) => e.type === "result").length, 2);
    assert.deepEqual(await f.host.request("usage"), { creditBalance: 12.5 });
    await f.host.stop();
    assert.ok(f.pid());
    assert.throws(() => process.kill(f.pid()!, 0));
  } finally {
    await f.cleanup();
  }
});
test("Qoder helper exposes no arbitrary SDK or authentication RPC and sanitizes failures", async () => {
  const f = await fixture();
  try {
    await f.host.request("initialize", { cwd: f.dir, sessionId: "own" });
    await assert.rejects(
      () => f.host.request("readToken", { path: "PRIVATE" }),
      (e: any) =>
        e.code === "qoder_unavailable" && !e.message.includes("PRIVATE"),
    );
  } finally {
    await f.cleanup();
  }
  const denied = await fixture("throw new Error('auth PRIVATE_SECRET_TOKEN');");
  try {
    await assert.rejects(
      () => denied.host.request("initialize", { cwd: denied.dir }),
      (e: any) =>
        e.code === "qoder_login_required" && !e.message.includes("PRIVATE"),
    );
  } finally {
    await denied.cleanup();
  }
});
test("Qoder host rejects pending requests and settles cleanup after child exit", async () => {
  const f = await fixture(
    fixtureSDK.replace(
      "getUsageInfo:async()=>({creditBalance:12.5})",
      "getUsageInfo:async()=>new Promise(()=>{})",
    ),
  );
  try {
    await f.host.request("initialize", { cwd: f.dir, sessionId: "own" });
    const pending = f.host.request("usage");
    const rejected = assert.rejects(
      pending,
      (e: any) => e.code === "qoder_unavailable",
    );
    await f.host.stop();
    await rejected;
    assert.throws(() => process.kill(f.pid()!, 0));
  } finally {
    await f.cleanup();
  }
});
